import { WebSocket } from 'ws';
import { slowSubscribersDropped } from '../04-devops-reliability/observability/metrics.js';
import { MAX_PENDING_BYTES, type EventStreamHub, type Topic } from './event-stream.js';

/** One connection owns its subscriptions. Untyped messages retain the original echo protocol. */
export function attachEventSocket(ws: WebSocket, hub: EventStreamHub, admit: () => boolean): void {
  const topics = new Set<Topic>();
  function send(payload: unknown): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const frame = JSON.stringify(payload);
    if (ws.bufferedAmount + Buffer.byteLength(frame) > MAX_PENDING_BYTES) {
      slowSubscribersDropped.inc({ transport: 'ws' });
      unsubscribe();
      ws.terminate();
      return;
    }
    ws.send(frame);
  }
  const unsubscribe = hub.subscribe(({ event, id, data }) => {
    if (topics.has(event)) send({ v: 1, type: 'event', topic: event, id, data: JSON.parse(data) });
  });
  ws.once('close', unsubscribe);
  ws.on('message', raw => {
    if (!admit()) return;
    let message;
    try { message = JSON.parse(String(raw as Buffer)); }
    catch { return send({ type: 'RAW_ECHO', data: String(raw as Buffer) }); }
    if (!message || typeof message !== 'object' || !Object.hasOwn(message, 'type')) {
      return send({ type: 'ACK', echo: message, timestamp: Date.now() });
    }
    const { v, type, topic } = message;
    if (v !== 1) return send({ v: 1, type: 'error', code: 'unsupported-version' });
    if (type === 'ping') return send({ v: 1, type: 'pong' });
    if (type !== 'subscribe' && type !== 'unsubscribe') return send({ v: 1, type: 'error', code: 'unknown-type' });
    if (topic !== 'job' && topic !== 'run' && topic !== 'progress') return send({ v: 1, type: 'error', code: 'unknown-topic' });
    if (type === 'subscribe') topics.add(topic);
    else topics.delete(topic);
    send({ v: 1, type: type === 'subscribe' ? 'subscribed' : 'unsubscribed', topic });
  });
}
