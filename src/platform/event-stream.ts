/**
 * Server-Sent Events: a one-way live feed over plain HTTP.
 *
 * Every event gets an increasing ID, and the latest events are kept in a ring buffer. A client
 * that reconnects with `Last-Event-ID` (browsers' EventSource does this automatically) receives
 * the events it missed, provided they are still in the buffer. Comment heartbeats keep idle
 * connections open through proxies. Subscribers are capped, and every stream is closed when the
 * server starts draining so that shutdown is not held up by long-lived connections.
 */
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { RingBuffer } from '../01-runtime-systems/data-structures/data-structures.js';
import { sendProblem } from './problem-details.js';

export type Topic = 'run' | 'job' | 'progress';
interface StoredEvent { id: string; event: Topic; data: string }
type Listener = (message: StoredEvent) => void;
export const MAX_PENDING_BYTES = 256 * 1024;

export interface EventStreamOptions {
  maxSubscribers: number;
  heartbeatMs: number;
  replaySize?: number;
  maxPendingBytes?: number;
  onDrop?: () => void;
}

export class EventStreamHub {
  private nextId = 1;
  private readonly epoch = randomUUID();
  private readonly listeners = new Set<Listener>();
  private readonly recent: RingBuffer<StoredEvent>;
  private readonly subscribers = new Set<Response>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly options: EventStreamOptions) {
    this.recent = new RingBuffer(options.replaySize ?? 200);
  }

  subscriberCount(): number {
    return this.subscribers.size;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  publish(event: Topic, payload: unknown): string {
    const stored = { id: this.epoch + ":" + this.nextId++, event, data: JSON.stringify(payload) };
    this.recent.enqueue(stored);
    const frame = format(stored);
    for (const res of this.subscribers) this.write(res, frame);
    for (const listener of this.listeners) listener(stored);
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
    this.subscribers.add(res);
    res.once('close', () => this.remove(res));
    if (!this.write(res, 'retry: 3000\n\n')) return;

    const cursor = req.headers['last-event-id'];
    if (cursor) {
      const history = this.recent.toArray();
      const index = history.findIndex(item => item.id === cursor);
      if (index === -1) {
        // An empty id clears EventSource's cursor. The client must reload its snapshot.
        if (!this.write(res, 'id:\nevent: reset\ndata: {"reason":"history-unavailable"}\n\n')) return;
      } else {
        for (const stored of history.slice(index + 1)) if (!this.write(res, format(stored))) return;
      }
    }
    this.ensureHeartbeat();
  };

  private remove(res: Response): void {
    this.subscribers.delete(res);
    if (!this.subscribers.size && this.timer) { clearInterval(this.timer); this.timer = undefined; }
  }

  private write(res: Response, frame: string): boolean {
    const limit = this.options.maxPendingBytes ?? MAX_PENDING_BYTES;
    if (res.destroyed) { this.remove(res); return false; }
    if (res.writableLength + Buffer.byteLength(frame) <= limit) {
      // A false write means backpressure. Continue only within our bounded queue.
      const accepted = res.write(frame);
      if (accepted || res.writableLength <= limit) return true;
    }
    this.remove(res);
    this.options.onDrop?.();
    res.destroy();
    return false;
  }

  /** Ends every open stream; clients reconnect elsewhere with their last event ID. */
  closeAll(): void {
    for (const res of this.subscribers) res.end();
    this.subscribers.clear();
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
  }

  private ensureHeartbeat(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      for (const res of this.subscribers) this.write(res, ': heartbeat\n\n');
    }, this.options.heartbeatMs);
    this.timer.unref();
  }
}

function format(stored: StoredEvent): string {
  return `id: ${stored.id}\nevent: ${stored.event}\ndata: ${stored.data}\n\n`;
}
