import type { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import type { DualModePostgresAdapter, DualModeRedisAdapter } from '../02-api-security-db/adapters/dual-mode-adapters.js';
import type { OrderItem } from '../02-api-security-db/rest-standards/rest-controller.js';
import { BackgroundLoop, consumeOnce, parseMessage, streamKey, type Message, type NewMessage } from './outbox.js';

export const ORDER_TOPIC = 'orders';
const CONSUMER = 'order-totals';

/** Leaves out the customer's name: consumers that need it can read the order. */
export function orderMessage(type: 'order.created' | 'order.status-changed', { id, status, amountMinor, currency, createdAt }: OrderItem): NewMessage {
  return { topic: ORDER_TOPIC, entity: id, type, payload: { orderId: id, status, amountMinor, currency, createdAt } };
}

export interface ConsumerOptions {
  blockMs?: number;
  /** A message that another consumer has held for this long without finishing is taken over. */
  takeOverMs?: number;
}

/**
 * An example consumer: it keeps a running total of created orders per currency. A total counted twice
 * would stay wrong, so every delivery goes through `consumeOnce`. All replicas share one consumer
 * group, and a message is acknowledged only after its effect is committed.
 */
export class OrderTotalsConsumer {
  private readonly loop: BackgroundLoop;
  private readonly name = randomUUID();
  private readonly key = streamKey(ORDER_TOPIC);
  private connection: Redis | null = null;
  private lastTakeOver = 0;

  constructor(private readonly db: DualModePostgresAdapter, private readonly redis: DualModeRedisAdapter, private readonly options: ConsumerOptions = {}) {
    this.loop = new BackgroundLoop('Order totals consumer', async () => { await this.readOnce(); return 0; });
  }

  start(): void { this.loop.start(); }

  async stop(): Promise<void> {
    const stopped = this.loop.stop();
    this.connection?.disconnect();
    await stopped;
  }

  /** Returns whether the message changed the totals. */
  handle(message: Message): Promise<boolean> {
    return consumeOnce(this.db, CONSUMER, message.id, async client => {
      if (message.type !== 'order.created') return;
      const { currency, amountMinor } = message.payload as { currency: string; amountMinor: number };
      await client.query(`INSERT INTO order_totals AS total (currency, orders, amount_minor) VALUES ($1, 1, $2)
        ON CONFLICT (currency) DO UPDATE SET orders = total.orders + 1, amount_minor = total.amount_minor + excluded.amount_minor`, [currency, amountMinor]);
    });
  }

  private async readOnce(): Promise<void> {
    const { blockMs = 5000, takeOverMs = 30_000 } = this.options;
    if (!this.connection || this.connection.status === 'end') this.connection = await this.redis.openBlockingConnection();
    const connection = this.connection;
    // Repeated every round, because a restarted server may have lost the group with its data.
    await connection.xgroup('CREATE', this.key, CONSUMER, '0', 'MKSTREAM').catch((error: Error) => { if (!error.message.startsWith('BUSYGROUP')) throw error; });
    if (Date.now() - this.lastTakeOver >= takeOverMs) {
      const [, abandoned] = await connection.xautoclaim(this.key, CONSUMER, this.name, takeOverMs, '0', 'COUNT', 100) as [string, Array<[string, string[]]>];
      this.lastTakeOver = Date.now();
      await this.finish(connection, abandoned);
      // The stream is trimmed long before this, so these cannot be delivered again.
      await this.db.query(`DELETE FROM consumed_messages WHERE ctid = ANY(ARRAY(
        SELECT ctid FROM consumed_messages WHERE consumer = $1 AND consumed_at < now() - interval '7 days' LIMIT 1000))`, [CONSUMER]);
    }
    const streams = await connection.xreadgroup('GROUP', CONSUMER, this.name, 'COUNT', 50, 'BLOCK', Math.min(blockMs, takeOverMs), 'STREAMS', this.key, '>') as Array<[string, Array<[string, string[]]>]> | null;
    await this.finish(connection, streams?.[0]?.[1] ?? []);
  }

  private async finish(connection: Redis, entries: Array<[string, string[]]>): Promise<void> {
    for (const [entryId, fields] of entries) {
      const message = parseMessage(fields);
      if (message) await this.handle(message);
      await connection.xack(this.key, CONSUMER, entryId);
    }
  }
}
