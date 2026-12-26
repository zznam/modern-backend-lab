/**
 * Server-Sent Events: a one-way live feed over plain HTTP.
 *
 * Every event gets an increasing ID, and the latest events are kept in a ring buffer. A client
 * that reconnects with `Last-Event-ID` (browsers' EventSource does this automatically) receives
 * the events it missed, provided they are still in the buffer. Comment heartbeats keep idle
 * connections open through proxies. Subscribers are capped, and every stream is closed when the
 * server starts draining so that shutdown is not held up by long-lived connections.
 *
 * With an `EventBus`, replicas share their events. The bus assigns the IDs, which increase over
 * time, so a client can resume on any replica: it gets everything after its ID, whether this replica
 * has already seen that ID or not. While the bus is down, events reach local clients only.
 */
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { RingBuffer } from '../01-runtime-systems/data-structures/data-structures.js';
import { ClientSlots } from './client-slots.js';
import { sendProblem } from './problem-details.js';

export const TOPICS = ['run', 'job', 'progress'] as const;
export type Topic = typeof TOPICS[number];
interface StoredEvent { id: string; event: Topic; data: string }
export interface SharedEvent extends StoredEvent {
  /** Set by the publisher, to recognize its own events. */
  uid: string;
}
export interface EventBus {
  publish(event: Omit<SharedEvent, 'id'>): Promise<void>;
  /** Reports recent events once, then delivers each later one once and in order. Ends after `stop`. */
  follow(historySize: number, onHistory: (events: SharedEvent[]) => void, onEvent: (event: SharedEvent) => void): Promise<void>;
  stop(): void;
}
type Listener = (message: StoredEvent) => void;
export const MAX_PENDING_BYTES = 256 * 1024;

export interface EventStreamOptions {
  maxSubscribers: number;
  /** Streams that one client may hold, as named by `clientOf`. */
  maxPerClient?: number;
  clientOf?: (req: Request, res: Response) => string;
  heartbeatMs: number;
  replaySize?: number;
  maxPendingBytes?: number;
  onDrop?: () => void;
  bus?: EventBus;
  /** How long new streams wait after startup for the bus's history. */
  historyWaitMs?: number;
}

/** Orders the bus's IDs, `<milliseconds>-<sequence>`. */
const sharedId = /^(\d{1,15})-(\d{1,15})$/;
function isAfter(id: string, other: string): boolean {
  const [a, b] = [sharedId.exec(id), sharedId.exec(other)];
  if (!a || !b) return false;
  return a[1] === b[1] ? Number(a[2]) > Number(b[2]) : Number(a[1]) > Number(b[1]);
}

/** An empty id clears EventSource's cursor. The client must reload its snapshot. */
const RESET = 'id:\nevent: reset\ndata: {"reason":"history-unavailable"}\n\n';

export class EventStreamHub {
  private nextId = 1;
  private readonly epoch = randomUUID();
  private readonly listeners = new Set<Listener>();
  private readonly recent: RingBuffer<StoredEvent>;
  /** Each stream with the ID its client resumed from. Events up to that ID are not sent again. */
  private readonly subscribers = new Map<Response, string>();
  private timer: NodeJS.Timeout | undefined;
  /** Own events that the bus has not returned yet, and whether local clients already have them. */
  private readonly unconfirmed = new Map<string, { delivered: boolean }>();
  /** Streams held back until this replica has the shared history. Without it they could miss events. */
  private readonly waiting = new Map<Response, () => void>();
  private ready = true;
  private readonly perClient = new ClientSlots();

  constructor(private readonly options: EventStreamOptions) {
    const historySize = options.replaySize ?? 200;
    this.recent = new RingBuffer(historySize);
    if (!options.bus) return;
    this.ready = false;
    const giveUp = setTimeout(() => this.open(), options.historyWaitMs ?? 1000);
    giveUp.unref();
    const receive = ({ uid, ...message }: SharedEvent, live: boolean) => {
      const own = this.unconfirmed.get(uid);
      this.unconfirmed.delete(uid);
      if (!own?.delivered) this.deliver(message, live);
    };
    void options.bus.follow(historySize, events => {
      clearTimeout(giveUp);
      for (const event of events) receive(event, false);
      // Streams that did not wait for the history may have missed some of it.
      for (const res of this.subscribers.keys()) this.write(res, RESET);
      this.open();
    }, event => receive(event, true));
  }

  subscriberCount(): number {
    return this.subscribers.size;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Returns the event's ID, or an empty string if the bus has yet to assign one. */
  publish(event: Topic, payload: unknown): string {
    const data = JSON.stringify(payload);
    if (!this.options.bus) return this.deliverLocally(event, data);
    const uid = randomUUID();
    const own = { delivered: false };
    this.unconfirmed.set(uid, own);
    if (this.unconfirmed.size > 1000) this.unconfirmed.delete(this.unconfirmed.keys().next().value!);
    this.options.bus.publish({ event, data, uid }).catch(() => {
      // The bus may have stored it before the failure. If it comes back after all, it is skipped.
      if (!this.unconfirmed.has(uid)) return;
      own.delivered = true;
      this.deliverLocally(event, data);
    });
    return '';
  }

  private deliverLocally(event: Topic, data: string): string {
    const id = this.epoch + ":" + this.nextId++;
    this.deliver({ id, event, data }, true);
    return id;
  }

  private deliver(stored: StoredEvent, live: boolean): void {
    this.recent.enqueue(stored);
    if (!live) return;
    const frame = format(stored);
    for (const [res, resumedFrom] of this.subscribers) {
      if (!resumedFrom || !sharedId.test(stored.id) || isAfter(stored.id, resumedFrom)) this.write(res, frame);
    }
    for (const listener of this.listeners) listener(stored);
  }

  /** Express handler for the stream endpoint. */
  handle = (req: Request, res: Response): void => {
    if (this.subscribers.size + this.waiting.size >= this.options.maxSubscribers) {
      res.setHeader('Retry-After', '5');
      sendProblem(req, res, 429, 'concurrency-limit', `The event stream already has ${this.options.maxSubscribers} subscribers. Try again shortly.`);
      return;
    }
    const client = this.options.clientOf?.(req, res);
    if (client !== undefined) {
      const limit = this.options.maxPerClient ?? Infinity;
      const release = this.perClient.take(client, limit);
      if (!release) {
        res.locals.audit?.('connection_refused', 'client_limit');
        res.setHeader('Retry-After', '5');
        sendProblem(req, res, 429, 'concurrency-limit', `You already have ${limit} event streams open. Close one first.`);
        return;
      }
      res.once('close', release);
    }
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'keep-alive');
    // Ask nginx-style proxies not to buffer the stream.
    res.setHeader('X-Accel-Buffering', 'no');
    if (this.ready) return this.start(req, res);
    this.waiting.set(res, () => this.start(req, res));
    res.once('close', () => this.waiting.delete(res));
  };

  private open(): void {
    this.ready = true;
    const starts = [...this.waiting.values()];
    this.waiting.clear();
    for (const start of starts) start();
  }

  private start(req: Request, res: Response): void {
    res.flushHeaders();
    this.subscribers.set(res, '');
    res.once('close', () => this.remove(res));
    if (!this.write(res, 'retry: 3000\n\n')) return;

    const cursor = req.headers['last-event-id'];
    if (cursor) {
      const history = this.recent.toArray();
      const index = history.findIndex(item => item.id === cursor);
      // The client may be ahead of this replica: its event exists but has yet to arrive here.
      const known = index === -1 && history.some(item => isAfter(String(cursor), item.id));
      if (known) {
        this.subscribers.set(res, String(cursor));
        for (const stored of history) if (isAfter(stored.id, String(cursor)) && !this.write(res, format(stored))) return;
      } else if (index === -1) {
        if (!this.write(res, RESET)) return;
      } else {
        for (const stored of history.slice(index + 1)) if (!this.write(res, format(stored))) return;
      }
    }
    this.ensureHeartbeat();
  }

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
    for (const res of this.subscribers.keys()) res.end();
    this.subscribers.clear();
    for (const res of [...this.waiting.keys()]) res.end();
    this.waiting.clear();
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
  }

  private ensureHeartbeat(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      for (const res of this.subscribers.keys()) this.write(res, ': heartbeat\n\n');
    }, this.options.heartbeatMs);
    this.timer.unref();
  }
}

function format(stored: StoredEvent): string {
  return `id: ${stored.id}\nevent: ${stored.event}\ndata: ${stored.data}\n\n`;
}
