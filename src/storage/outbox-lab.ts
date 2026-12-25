import { randomUUID } from 'node:crypto';
import type { DualModePostgresAdapter, DualModeRedisAdapter } from '../02-api-security-db/adapters/dual-mode-adapters.js';
import { addToOutbox, consumeOnce, OutboxRelay, parseMessage, streamKey } from './outbox.js';

/** Crashes a real relay between publishing and marking, on a topic of its own that it removes afterwards. */
export async function runLiveOutbox(db: DualModePostgresAdapter, redis: DualModeRedisAdapter) {
  const topic = `lab:${randomUUID()}`;
  const message = (entity: string) => ({ topic, entity, type: 'lab.order-created', payload: { orderId: entity } });
  try {
    await db.transaction(client => addToOutbox(client, message('committed')));
    await db.transaction(async client => {
      await addToOutbox(client, message('rolled-back'));
      throw new Error('simulated failure');
    }).catch(error => { if ((error as Error).message !== 'simulated failure') throw error; });

    const crashing = new OutboxRelay(db, redis, topic, { afterPublish: () => { throw new Error('simulated crash'); } });
    await crashing.relayOnce().catch(error => { if ((error as Error).message !== 'simulated crash') throw error; });
    // Removes the stream even if this process stops before the cleanup below.
    await redis.live(client => client.expire(streamKey(topic), 60));
    const { pending: pendingAfterCrash } = await new OutboxRelay(db, redis, topic).lag();
    const publishedOnRetry = await new OutboxRelay(db, redis, topic).relayOnce();

    const entries = await redis.live(client => client.xrange(streamKey(topic), '-', '+'));
    const deliveries = entries.flatMap(([streamId, fields]) => {
      const parsed = parseMessage(fields);
      return parsed ? [{ streamId, messageId: parsed.id, entity: parsed.entity }] : [];
    });
    let effectsApplied = 0;
    for (const { messageId } of deliveries) if (await consumeOnce(db, topic, messageId, async () => {})) effectsApplied++;
    return { mode: 'LIVE_DATABASE', pendingAfterCrash, publishedOnRetry, deliveries, effectsApplied };
  } finally {
    await Promise.allSettled([
      db.query('DELETE FROM outbox WHERE topic = $1', [topic]),
      db.query('DELETE FROM consumed_messages WHERE consumer = $1', [topic]),
      redis.live(client => client.del(streamKey(topic))),
    ]);
  }
}
