import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import express, { type Request, type Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { expect, it, vi } from 'vitest';
import { EventStreamHub, MAX_PENDING_BYTES } from '../src/platform/event-stream.js';
import { attachEventSocket } from '../src/platform/event-socket.js';

const options = { maxSubscribers: 4, heartbeatMs: 60000, replaySize: 2 };

it('clears obsolete cursors after eviction or restart before sending live data', async () => {
  const hub = new EventStreamHub(options);
  const app = express();
  app.get('/events', hub.handle);
  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    const evicted = hub.publish('job', 1);
    hub.publish('run', 2);
    hub.publish('run', 3);
    const prior = new EventStreamHub(options).publish('run', 1);
    for (const id of [evicted, prior, '1']) {
      const res = await fetch(`http://127.0.0.1:${address.port}/events`, { headers: { 'Last-Event-ID': id } });
      hub.publish('job', 4);
      hub.closeAll();
      const text = await res.text();
      expect(text).toMatch(/id:\nevent: reset\ndata: .*\n\nid: .+\nevent: job\ndata: 4/);
      expect(text).not.toContain('event: run');
    }
  } finally {
    hub.closeAll();
    server.closeAllConnections();
    server.close();
  }
});

it('disconnects only the stalled SSE reader, counting one drop', () => {
  const onDrop = vi.fn();
  const hub = new EventStreamHub({ ...options, onDrop, maxPendingBytes: 512 });
  const reader = (stalled: boolean) => {
    const frames: string[] = [];
    const res = Object.assign(new EventEmitter(), {
      writableLength: 0, status() {}, setHeader() {}, flushHeaders() {}, end() {},
      destroy: vi.fn(), write(frame: string) {
        frames.push(frame);
        if (stalled) this.writableLength += Buffer.byteLength(frame);
        return !stalled;
      },
    });
    hub.handle({ headers: {} } as Request, res as unknown as Response);
    return { frames, res };
  };
  const slow = reader(true);
  const fast = reader(false);
  for (let i = 0; i < 30; i++) hub.publish('run', i);
  expect(slow.res.destroy).toHaveBeenCalledOnce();
  expect(onDrop).toHaveBeenCalledOnce();
  expect(hub.subscriberCount()).toBe(1);
  expect(fast.frames.at(-1)).toContain('data: 29');
  hub.closeAll();
});

it('filters topics, acknowledges unsubscribe and preserves ping and legacy echo over a real socket', async () => {
  const hub = new EventStreamHub(options);
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  wss.on('connection', ws => attachEventSocket(ws, hub, () => true));
  await once(wss, 'listening');
  const address = wss.address();
  if (!address || typeof address === 'string') throw new Error('No address');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const receive = async () => JSON.parse(String((await once(socket, 'message'))[0]));
  const ask = (message: object) => {
    const answer = receive();
    socket.send(JSON.stringify(message));
    return answer;
  };
  try {
    await once(socket, 'open');
    expect(await ask({ v: 1, type: 'subscribe', topic: 'run' })).toMatchObject({ type: 'subscribed' });
    const event = receive();
    hub.publish('job', 'ignored');
    const id = hub.publish('run', { x: 3 });
    expect(await event).toEqual({ v: 1, type: 'event', topic: 'run', id, data: { x: 3 } });
    expect(await ask({ v: 1, type: 'unsubscribe', topic: 'run' })).toMatchObject({ type: 'unsubscribed' });
    hub.publish('run', 'ignored');
    expect(await ask({ v: 1, type: 'ping' })).toMatchObject({ type: 'pong' });
    expect(await ask({ v: 1, type: 'bad' })).toMatchObject({ code: 'unknown-type' });
    expect(await ask({ hello: true })).toMatchObject({ type: 'ACK', echo: { hello: true } });
  } finally {
    socket.terminate();
    wss.close();
  }
});

it('terminates a socket with a full outbound buffer and stops forwarding', () => {
  const hub = new EventStreamHub(options);
  const ws = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN, bufferedAmount: 0, send: vi.fn(), terminate: vi.fn(),
  });
  attachEventSocket(ws as unknown as WebSocket, hub, () => true);
  ws.emit('message', '{"v":1,"type":"subscribe","topic":"job"}');
  ws.bufferedAmount = MAX_PENDING_BYTES;
  hub.publish('job', 1);
  hub.publish('job', 2);
  expect(ws.terminate).toHaveBeenCalledOnce();
  expect(ws.send).toHaveBeenCalledOnce();
});
