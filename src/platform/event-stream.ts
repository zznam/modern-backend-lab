/**
 * Server-Sent Events: a one-way live feed over plain HTTP.
 *
 * Every event gets an increasing ID, and the latest events are kept in a ring buffer. A client
 * that reconnects with `Last-Event-ID` (browsers' EventSource does this automatically) receives
 * the events it missed, provided they are still in the buffer. Comment heartbeats keep idle
 * connections open through proxies. Subscribers are capped, and every stream is closed when the
 * server starts draining so that shutdown is not held up by long-lived connections.
 */
import type { Request, Response } from 'express';
import { RingBuffer } from '../01-runtime-systems/data-structures/data-structures.js';
import { sendProblem } from './problem-details.js';

interface StoredEvent { id: number; event: string; data: string }

export interface EventStreamOptions {
  maxSubscribers: number;
  heartbeatMs: number;
  replaySize?: number;
}

export class EventStreamHub {
  private nextId = 1;
  private readonly recent: RingBuffer<StoredEvent>;
  private readonly subscribers = new Set<Response>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly options: EventStreamOptions) {
    this.recent = new RingBuffer(options.replaySize ?? 200);
  }

  subscriberCount(): number {
    return this.subscribers.size;
  }

  publish(event: string, payload: unknown): number {
    const stored = { id: this.nextId++, event, data: JSON.stringify(payload) };
    this.recent.enqueue(stored);
    for (const res of this.subscribers) res.write(format(stored));
    return stored.id;
  }

  /** Express handler for the stream endpoint. */
  handle = (req: Request, res: Response): void => {
    if (this.subscribers.size >= this.options.maxSubscribers) {
      res.setHeader('Retry-After', '5');
      sendProblem(req, res, 429, 'concurrency-limit', `The event stream already has ${this.options.maxSubscribers} subscribers. Try again shortly.`);
      return;
    }
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'keep-alive');
    // Ask nginx-style proxies not to buffer the stream.
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    res.write(`retry: 3000\n\n`);

    const lastEventId = Number(req.headers['last-event-id']);
    if (Number.isSafeInteger(lastEventId) && lastEventId > 0) {
      for (const stored of this.recent.toArray()) if (stored.id > lastEventId) res.write(format(stored));
    }

    this.subscribers.add(res);
    this.ensureHeartbeat();
    res.once('close', () => {
      this.subscribers.delete(res);
      if (this.subscribers.size === 0 && this.timer) { clearInterval(this.timer); this.timer = undefined; }
    });
  };

  /** Ends every open stream; clients reconnect elsewhere with their last event ID. */
  closeAll(): void {
    for (const res of this.subscribers) res.end();
    this.subscribers.clear();
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
  }

  private ensureHeartbeat(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      for (const res of this.subscribers) res.write(': heartbeat\n\n');
    }, this.options.heartbeatMs);
    this.timer.unref();
  }
}

function format(stored: StoredEvent): string {
  return `id: ${stored.id}\nevent: ${stored.event}\ndata: ${stored.data}\n\n`;
}
