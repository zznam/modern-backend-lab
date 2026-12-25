import type pg from 'pg';
import type { DualModePostgresAdapter, DualModeRedisAdapter } from '../02-api-security-db/adapters/dual-mode-adapters.js';
import { baseLogger } from '../04-devops-reliability/observability/logger.js';

/** A message to publish. `entity` is what it is about: messages of one entity keep their order. */
export interface NewMessage { topic: string; entity: string; type: string; payload: unknown }
export interface Message extends Omit<NewMessage, 'topic'> {
  /** Stays the same when the message is delivered again. */
  id: string;
}

/** Records a message in the caller's transaction, so it exists exactly when the change it reports does. */
export async function addToOutbox(client: pg.PoolClient, { topic, entity, type, payload }: NewMessage): Promise<void> {
  await client.query('INSERT INTO outbox (topic, entity, type, payload) VALUES ($1, $2, $3, $4)', [topic, entity, type, JSON.stringify(payload)]);
}

/**
 * Applies a message's effect unless this consumer already has. The record that it was handled commits
 * together with the effect, so a second delivery changes nothing. Returns whether the effect was applied.
 */
export function consumeOnce(db: DualModePostgresAdapter, consumer: string, messageId: string, effect: (client: pg.PoolClient) => Promise<unknown>): Promise<boolean> {
  return db.transaction(async client => {
    const first = await client.query('INSERT INTO consumed_messages (consumer, message_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [consumer, messageId]);
    if (!first.rowCount) return false;
    await effect(client);
    return true;
  });
}

export const streamKey = (topic: string) => `outbox:${topic}`;

export function parseMessage(fields: string[]): Message | null {
  const values = Object.fromEntries(Array.from({ length: fields.length / 2 }, (_, index) => [fields[2 * index], fields[2 * index + 1]]));
  try { return { id: values.id, entity: values.entity, type: values.type, payload: JSON.parse(values.payload) }; }
  catch { return null; }
}

/** Repeats `round` in the background until stopped, and reports the first failure of each outage. */
export class BackgroundLoop {
  private stopped = false;
  private wake: (() => void) | null = null;
  private running: Promise<void> | null = null;

  /** `round` returns how long to wait before the next one. */
  constructor(private readonly name: string, private readonly round: () => Promise<number>, private readonly retryMs = 1000) {}

  start(): void { this.running ??= this.run(); }

  /** Resolves when the current round has finished. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.wake?.();
    await this.running;
  }

  private async run(): Promise<void> {
    let failing = false;
    while (!this.stopped) {
      let pauseMs = this.retryMs;
      try {
        pauseMs = await this.round();
        if (failing) baseLogger.info(`${this.name} recovered`);
        failing = false;
      } catch (err) {
        if (!failing && !this.stopped) baseLogger.warn({ err }, `${this.name} failed; retrying`);
        failing = true;
      }
      if (!this.stopped && pauseMs > 0) await new Promise<void>(resolve => {
        this.wake = resolve;
        setTimeout(resolve, pauseMs).unref();
      });
    }
  }
}

export interface RelayOptions {
  batchSize?: number;
  /** How long to wait after a round that emptied the outbox. */
  idleMs?: number;
  maxStreamLength?: number;
  /** Runs after publishing and before marking. Tests and the lab throw here to simulate a crash. */
  afterPublish?: () => void | Promise<void>;
  onPublished?: (count: number) => void;
}

/**
 * Moves one topic's messages from the outbox table to its Redis stream. Several relays can run at
 * once: each skips the rows that another holds. A relay that dies after publishing leaves its rows
 * unmarked, so they are published again. Delivery is therefore at least once.
 */
export class OutboxRelay {
  private readonly loop: BackgroundLoop;

  constructor(private readonly db: DualModePostgresAdapter, private readonly redis: DualModeRedisAdapter, private readonly topic: string, private readonly options: RelayOptions = {}) {
    this.loop = new BackgroundLoop('Outbox relay', async () => {
      const published = await this.relayOnce();
      if (published) return 0;
      await this.removeOld();
      return options.idleMs ?? 500;
    });
  }

  start(): void { this.loop.start(); }
  stop(): Promise<void> { return this.loop.stop(); }

  async relayOnce(): Promise<number> {
    const { batchSize = 50, maxStreamLength = 10_000, afterPublish, onPublished } = this.options;
    const count = await this.db.transaction(async client => {
      // A message waits until the earlier ones of its entity are published, even by another relay.
      const { rows } = await client.query(
        `SELECT id, entity, type, payload FROM outbox AS message
         WHERE published_at IS NULL AND topic = $1 AND NOT EXISTS (
           SELECT 1 FROM outbox AS earlier
           WHERE earlier.published_at IS NULL AND earlier.topic = message.topic AND earlier.entity = message.entity AND earlier.id < message.id)
         ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED`, [this.topic, batchSize]);
      if (!rows.length) return 0;
      try {
        await this.redis.live(redis => Promise.all(rows.map(row => redis.xadd(streamKey(this.topic), 'MAXLEN', '~', maxStreamLength, '*',
          'id', row.id, 'entity', row.entity, 'type', row.type, 'payload', JSON.stringify(row.payload)))));
      } catch (error) {
        // Not passed on as it is: a network error code would look like an outage of the database.
        throw new Error(`Redis did not accept the messages: ${(error as Error).message}`);
      }
      await afterPublish?.();
      await client.query('UPDATE outbox SET published_at = clock_timestamp() WHERE id = ANY($1)', [rows.map(row => row.id)]);
      return rows.length;
    });
    if (count) onPublished?.(count);
    return count;
  }

  /** Messages not yet published, and the age of the oldest. */
  async lag(): Promise<{ pending: number; oldestSeconds: number }> {
    const { rows } = await this.db.query(
      'SELECT count(*) AS pending, COALESCE(EXTRACT(EPOCH FROM clock_timestamp() - min(created_at)), 0) AS oldest FROM outbox WHERE published_at IS NULL AND topic = $1', [this.topic]);
    return { pending: Number(rows[0].pending), oldestSeconds: Number(rows[0].oldest) };
  }

  private async removeOld(): Promise<void> {
    await this.db.query(`DELETE FROM outbox WHERE id IN (
      SELECT id FROM outbox WHERE topic = $1 AND published_at < now() - interval '1 hour' ORDER BY published_at LIMIT 500 FOR UPDATE SKIP LOCKED)`, [this.topic]);
  }
}
