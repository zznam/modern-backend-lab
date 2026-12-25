/**
 * WebSocket connection limits, per-connection message rate limits and heartbeats.
 *
 * - A server at `maxConnections` refuses new sockets with close code 1013 (try again later).
 * - Each socket has its own token bucket; a client that keeps sending past it is closed with 1008
 *   (policy violation) instead of monopolising the event loop.
 * - Every `heartbeatMs` the server pings each socket. One that has not answered the previous ping
 *   is terminated, which frees connections left behind by clients that vanished without a FIN.
 *   The timer runs only while sockets are open, so an idle server holds no interval.
 */
import type { WebSocket, WebSocketServer } from 'ws';
import { ClientSlots } from './client-slots.js';
import { Bucket } from './rate-limit.js';

export interface WebSocketGuardOptions {
  maxConnections: number;
  heartbeatMs: number;
  messagesPerSecond: number;
  messageBurst: number;
  onEvent?: (event: 'refused' | 'rate_limited' | 'heartbeat_timeout' | 'opened' | 'closed') => void;
}

export interface GuardedSocket {
  /** False when the message must be dropped; the socket is already being closed. */
  admitMessage(): boolean;
}

export function createWebSocketGuard(wss: WebSocketServer, options: WebSocketGuardOptions) {
  const alive = new WeakMap<WebSocket, boolean>();
  const perClient = new ClientSlots();
  let open = 0;
  let timer: NodeJS.Timeout | undefined;

  const sweep = () => {
    for (const ws of wss.clients) {
      if (alive.get(ws) === false) {
        options.onEvent?.('heartbeat_timeout');
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  };
  const ensureTimer = () => {
    if (!timer && open > 0) {
      timer = setInterval(sweep, options.heartbeatMs);
      timer.unref();
    }
  };
  const stopTimerIfIdle = () => {
    if (timer && open === 0) { clearInterval(timer); timer = undefined; }
  };

  return {
    /** Returns null when the connection was refused and already closed. */
    accept(ws: WebSocket, client = 'unknown'): GuardedSocket | null {
      if (open >= options.maxConnections) {
        options.onEvent?.('refused');
        ws.close(1013, 'Connection limit reached');
        return null;
      }
      open++;
      // The limit per client is checked before the upgrade; here the socket is only counted.
      ws.once('close', perClient.take(client, Infinity)!);
      options.onEvent?.('opened');
      alive.set(ws, true);
      ws.on('pong', () => alive.set(ws, true));
      ws.once('close', () => { open--; options.onEvent?.('closed'); stopTimerIfIdle(); });
      ensureTimer();
      const bucket = new Bucket(options.messageBurst, options.messagesPerSecond);
      return {
        admitMessage() {
          if (bucket.take().allowed) return true;
          options.onEvent?.('rate_limited');
          ws.close(1008, 'Message rate limit exceeded');
          return false;
        },
      };
    },
    openConnections: () => open,
    openFor: (client: string) => perClient.count(client),
    stop() { if (timer) clearInterval(timer); timer = undefined; },
  };
}
