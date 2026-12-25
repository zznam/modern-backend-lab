import type { Redis } from 'ioredis';
import type { DualModeRedisAdapter } from '../02-api-security-db/adapters/dual-mode-adapters.js';
import { TOPICS, type EventBus, type SharedEvent } from '../platform/event-stream.js';

const KEY = 'events';
const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms).unref(); });

/** One capped Redis stream that every replica appends to and follows. */
export class RedisEventBus implements EventBus {
  private stopped = false;
  private connection: Redis | null = null;

  constructor(private readonly redis: DualModeRedisAdapter, private readonly options = { maxLength: 1000, blockMs: 5000, retryMs: 500 }) {}

  async publish({ event, data, uid }: Omit<SharedEvent, 'id'>): Promise<void> {
    await this.redis.live(client => client.xadd(KEY, 'MAXLEN', '~', this.options.maxLength, '*', 'event', event, 'data', data, 'uid', uid));
  }

  async follow(historySize: number, onHistory: (events: SharedEvent[]) => void, onEvent: (event: SharedEvent) => void): Promise<void> {
    // The last ID seen survives a lost connection, so events published meanwhile are read afterwards.
    let last: string | null = null;
    while (!this.stopped) {
      try {
        if (!this.connection || this.connection.status === 'end') this.connection = await this.redis.openBlockingConnection();
        if (last === null) {
          const history = (await this.connection.xrevrange(KEY, '+', '-', 'COUNT', historySize)).reverse();
          last = history.at(-1)?.[0] ?? '0-0';
          onHistory(history.flatMap(parse));
        }
        const streams: Array<[string, Array<[string, string[]]>]> | null = await this.connection.xread('COUNT', 100, 'BLOCK', this.options.blockMs, 'STREAMS', KEY, last);
        for (const entry of streams?.[0]?.[1] ?? []) {
          last = entry[0];
          parse(entry).forEach(onEvent);
        }
      } catch {
        if (!this.stopped) await pause(this.options.retryMs);
      }
    }
    this.connection?.disconnect();
  }

  stop(): void {
    this.stopped = true;
    this.connection?.disconnect();
  }
}

/** The event in a stream entry, or nothing if another release wrote a topic this one does not know. */
function parse([id, fields]: [string, string[]]): SharedEvent[] {
  const values = new Map<string, string>();
  for (let index = 0; index < fields.length; index += 2) values.set(fields[index], fields[index + 1]);
  const event = TOPICS.find(topic => topic === values.get('event'));
  const data = values.get('data');
  return event && data !== undefined ? [{ id, event, data, uid: values.get('uid') ?? '' }] : [];
}
