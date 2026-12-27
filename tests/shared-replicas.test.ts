import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, get as httpGet } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DualModeRedisAdapter } from '../src/02-api-security-db/adapters/dual-mode-adapters.js';
import { createApp } from '../src/app-factory.js';
import type { ExperimentDefinition } from '../src/experiments/registry.js';
import { ExperimentRunner } from '../src/experiments/runner.js';
import { loadRuntimeConfig } from '../src/platform/config.js';
import { EventStreamHub, type EventBus, type SharedEvent } from '../src/platform/event-stream.js';
import { RedisEventBus } from '../src/storage/redis-events.js';
import { RedisResultCache, releaseId } from '../src/storage/redis-result-cache.js';
import { startTcpProxy } from './support/tcp-proxy.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** An event stream client that keeps what it received. */
async function listen(url: string, lastEventId?: string) {
  const events: Array<{ id: string; event: string; data: any }> = [];
  let buffer = '';
  const request = httpGet(url, { headers: lastEventId ? { 'last-event-id': lastEventId } : {} });
  request.on('error', () => {});
  const [response] = await once(request, 'response');
  response.on('error', () => {});
  response.setEncoding('utf8').on('data', (chunk: string) => {
    buffer += chunk;
    const frames = buffer.split('\n\n');
    buffer = frames.pop()!;
    for (const frame of frames) {
      const field = (name: string) => frame.split('\n').find(line => line.startsWith(`${name}:`))?.slice(name.length + 1).trim();
      if (field('event')) events.push({ id: field('id') ?? '', event: field('event')!, data: JSON.parse(field('data')!) });
    }
  });
  const close = () => request.destroy();
  cleanups.push(close);
  return { events, numbers: () => events.map(event => event.data.n), close };
}

async function serve(hub: EventStreamHub) {
  const server = createServer((req, res) => hub.handle(Object.assign(req, {}) as any, Object.assign(res, { status(code: number) { res.statusCode = code; return res; } }) as any)).listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(() => { hub.closeAll(); server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

describe('an event hub that follows a bus', () => {
  const shared = (id: string, n: number, uid = ''): SharedEvent => ({ id, event: 'run', data: JSON.stringify({ n }), uid });
  const start = ({ publish = async () => {}, history = [], historyWaitMs }: { publish?: EventBus['publish']; history?: SharedEvent[] | null; historyWaitMs?: number } = {}) => {
    let load!: (events: SharedEvent[]) => void;
    let receive!: (event: SharedEvent) => void;
    const hub = new EventStreamHub({ maxSubscribers: 5, heartbeatMs: 60_000, replaySize: 3, historyWaitMs, bus: { publish, follow: async (_size, onHistory, onEvent) => { load = onHistory; receive = onEvent; }, stop() {} } });
    if (history) load(history);
    return { hub, load, receive: (id: string, n: number, uid = '') => receive(shared(id, n, uid)) };
  };

  it('holds new streams until it has the history', async () => {
    const { hub, load, receive } = start({ history: null, historyWaitMs: 60_000 });
    const url = await serve(hub);
    const opening = [listen(url), listen(url, '100-1')];
    const opened = vi.fn();
    void Promise.all(opening).then(opened);
    await sleep(100);
    expect(opened).not.toHaveBeenCalled();
    load([shared('100-1', 1), shared('100-2', 2)]);
    const [fresh, resumed] = await Promise.all(opening);
    receive('100-3', 3);
    await expect.poll(() => [fresh.numbers(), resumed.numbers()]).toEqual([[3], [2, 3]]);
  });

  it('opens streams without the history after a while, and has them reload when it arrives', async () => {
    const { hub, load, receive } = start({ history: null, historyWaitMs: 50 });
    const client = await listen(await serve(hub));
    load([shared('100-1', 1)]);
    receive('100-2', 2);
    await expect.poll(() => client.events.map(event => event.event)).toEqual(['reset', 'run']);
  });

  it('ends held streams on drain in a way that makes clients reconnect', async () => {
    const { hub } = start({ history: null, historyWaitMs: 60_000 });
    const response = fetch(await serve(hub));
    await sleep(100);
    hub.closeAll();
    expect((await response).status).toBe(200);
    expect((await response).headers.get('content-type')).toContain('text/event-stream');
    expect(await (await response).text()).toBe('');
  });

  it('resumes from an ID it has not seen yet, without repeating it when it arrives', async () => {
    const { hub, receive } = start({ history: [shared('100-0', 1)] });
    const url = await serve(hub);
    receive('100-9', 2);
    const client = await listen(url, '100-10');
    receive('100-10', 3);
    receive('100-11', 4);
    receive('101-0', 5);
    await expect.poll(client.numbers).toEqual([4, 5]);
  });

  it('asks a client to reload when events after its ID may be gone', async () => {
    const { hub, receive } = start();
    const url = await serve(hub);
    for (const [index, id] of ['1-0', '2-0', '3-0', '4-0', '5-0'].entries()) receive(id, index);
    expect((await listen(url, '1-0')).events).toEqual([]);
    const [old, exact] = [await listen(url, '2-0'), await listen(url, '3-0')];
    await expect.poll(() => old.events.map(event => event.event)).toEqual(['reset']);
    await expect.poll(exact.numbers).toEqual([3, 4]);
  });

  it('delivers an event itself when the bus fails, and only once if the bus had stored it after all', async () => {
    let uid = '';
    const { hub, receive } = start({ publish: async event => { uid = event.uid; throw new Error('connection lost'); } });
    const client = await listen(await serve(hub));
    hub.publish('run', { n: 1 });
    await expect.poll(client.numbers).toEqual([1]);
    receive('7-0', 1, uid);
    receive('8-0', 2);
    await expect.poll(client.numbers).toEqual([1, 2]);
  });
});

describe('results shared between replicas', () => {
  const definition = (run: () => unknown): ExperimentDefinition => ({ id: 'square', deterministic: true, controls: ['n'], run: async () => run() }) as unknown as ExperimentDefinition;
  const runner = (sharedCache: RedisResultCache, onFinish = vi.fn()) => new ExperimentRunner({ maxConcurrent: 1, timeoutMs: 2000, cacheEntries: 10, historySize: 10, sharedCache, onFinish });
  const memory = () => {
    const values = new Map<string, unknown>();
    return { values, get: vi.fn(async (key: string) => values.get(key) ?? null), set: vi.fn(async (key: string, value: unknown) => { values.set(key, JSON.parse(JSON.stringify(value))); }) };
  };

  it('answers from the shared cache without computing, then from its own', async () => {
    const redis = memory();
    const [first, second] = [vi.fn(() => ({ value: 9 })), vi.fn(() => ({ value: 9 }))];
    const onFinish = vi.fn();
    const computed = await runner(new RedisResultCache(redis, 'r1')).run(definition(first), { n: 3 }, { correlationId: 'a' });
    const other = runner(new RedisResultCache(redis, 'r1'), onFinish);
    const shared = await other.run(definition(second), { n: 3 }, { correlationId: 'b' });
    expect(computed).toMatchObject({ kind: 'ok', cache: 'MISS' });
    expect(shared).toEqual({ ...computed, cache: 'HIT' });
    expect(await other.run(definition(second), { n: 3 }, { correlationId: 'c' })).toEqual(shared);
    expect(second).not.toHaveBeenCalled();
    expect(redis.get).toHaveBeenCalledTimes(2);
    // No compute time is recorded for a result that was not computed here.
    expect(onFinish.mock.calls.map(call => call[1])).toEqual([null, null]);
  });

  it('never uses a result from another release, for other settings, or of another shape', async () => {
    const redis = memory();
    await runner(new RedisResultCache(redis, 'r1')).run(definition(() => 'old'), { n: 3 }, { correlationId: 'a' });
    const fresh = vi.fn(() => 'new');
    const next = runner(new RedisResultCache(redis, 'r2'));
    expect(await next.run(definition(fresh), { n: 3 }, { correlationId: 'b' })).toMatchObject({ cache: 'MISS', body: { data: 'new' } });
    expect(await next.run(definition(fresh), { n: 4 }, { correlationId: 'b' })).toMatchObject({ cache: 'MISS' });
    for (const key of redis.values.keys()) redis.values.set(key, { body: 'damaged' });
    expect(await runner(new RedisResultCache(redis, 'r2')).run(definition(fresh), { n: 3 }, { correlationId: 'c' })).toMatchObject({ cache: 'MISS', body: { data: 'new' } });
  });

  it('computes when Redis hangs or fails, and does not wait for it every time', async () => {
    const get = vi.fn(() => new Promise<never>(() => {}));
    const cache = new RedisResultCache({ get, set: vi.fn(async () => { throw new Error('down'); }) }, 'r1', 50);
    const target = runner(cache);
    for (let n = 0; n < 5; n++) expect(await target.run(definition(() => n), { n }, { correlationId: 'a' })).toMatchObject({ kind: 'ok', cache: 'MISS', body: { data: n } });
    expect(get).toHaveBeenCalledOnce();
  });

  it('names a release by its commit, or by its code', () => {
    expect(releaseId('1.2.3', { VERCEL_GIT_COMMIT_SHA: 'abc' })).toBe('1.2.3-abc');
    const root = mkdtempSync(path.join(os.tmpdir(), 'release-'));
    cleanups.push(() => rmSync(root, { recursive: true }));
    const id = () => releaseId('1.2.3', {}, root);
    writeFileSync(path.join(root, 'a.js'), 'one');
    const before = id();
    expect(id()).toBe(before);
    writeFileSync(path.join(root, 'notes.txt'), 'ignored');
    expect(id()).toBe(before);
    writeFileSync(path.join(root, 'a.js'), 'two');
    expect(id()).not.toBe(before);
  });
});

describe.skipIf(!process.env.TEST_REDIS_URL)('two app instances on one Redis', () => {
  async function startPair() {
    const keyPrefix = `replicas:${randomUUID()}:`;
    const proxy = await startTcpProxy(process.env.TEST_REDIS_URL!, 6379);
    cleanups.push(() => proxy.close());
    const start = async (url: string) => {
      const redis = new DualModeRedisAdapter(url, { keyPrefix });
      const app = createApp(loadRuntimeConfig({ NODE_ENV: 'test' }), { redis });
      const server = createServer(app).listen(0, '127.0.0.1');
      await once(server, 'listening');
      cleanups.push(async () => {
        await app.shutdownCoordinator.triggerShutdown('MANUAL');
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await redis.close();
      });
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      return { app, redis, events: `${base}/api/experiments/events`, publish: (n: number) => app.eventHub.publish('run', { n }), run: async (experimentId: string, params: object) => {
        const response = await fetch(`${base}/api/experiments/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ experimentId, params }) });
        return { status: response.status, cache: response.headers.get('x-cache'), etag: response.headers.get('etag'), body: await response.json() };
      } };
    };
    return { keyPrefix, proxy, a: await start(proxy.url), b: await start(process.env.TEST_REDIS_URL!) };
  }

  it('gives a client that moves to the other instance every missed event, once and in order', async () => {
    const { a, b } = await startPair();
    const first = await listen(a.events);
    for (let n = 1; n <= 5; n++) (n % 2 ? a : b).publish(n);
    await expect.poll(() => first.events.length).toBe(5);
    first.close();
    for (let n = 6; n <= 30; n++) (n % 3 ? a : b).publish(n);
    const second = await listen(b.events, first.events.at(-1)!.id);
    for (let n = 31; n <= 40; n++) a.publish(n);
    await expect.poll(() => second.events.length).toBe(35);
    await sleep(100);
    const seen = [...first.events, ...second.events];
    expect(seen.map(event => event.data.n).sort((x, y) => x - y)).toEqual(Array.from({ length: 40 }, (_, index) => index + 1));
    // Both instances agree on the order.
    const replay = await listen(a.events, first.events[0].id);
    await expect.poll(() => replay.events.map(event => event.id)).toEqual(seen.slice(1).map(event => event.id));
  });

  it('serves the history to a client that reaches a new instance', async () => {
    const { a, b } = await startPair();
    const client = await listen(a.events);
    for (let n = 1; n <= 3; n++) a.publish(n);
    await expect.poll(client.numbers).toEqual([1, 2, 3]);
    const late = new EventStreamHub({ maxSubscribers: 5, heartbeatMs: 60_000, bus: new RedisEventBus(b.redis) });
    const url = await serve(late);
    await expect.poll(async () => { const { events, close } = await listen(url, client.events[0].id); await sleep(50); close(); return events.map(event => event.data.n); }).toEqual([2, 3]);
  });

  it('keeps events flowing locally during an outage, and catches up afterwards', async () => {
    const { proxy, a, b } = await startPair();
    const [onA, onB] = [await listen(a.events), await listen(b.events)];
    a.publish(1);
    await expect.poll(() => [onA.numbers(), onB.numbers()]).toEqual([[1], [1]]);
    proxy.set('refuse');
    await expect.poll(async () => (await a.redis.healthCheck()).status).toBe('DISCONNECTED');
    a.publish(2);
    b.publish(3);
    await expect.poll(() => [onA.numbers(), onB.numbers()]).toEqual([[1, 2], [1, 3]]);
    proxy.set('forward');
    await expect.poll(onA.numbers, { timeout: 10_000 }).toEqual([1, 2, 3]);
    await expect.poll(async () => (await a.redis.healthCheck()).status, { timeout: 5000 }).toBe('CONNECTED');
    a.publish(4);
    await expect.poll(() => [onA.numbers(), onB.numbers()]).toEqual([[1, 2, 3, 4], [1, 3, 4]]);
  }, 30_000);

  // On a busy machine Redis can miss the cache's 200 ms limit. The cache then skips it for a while, by design.
  it('answers on the second instance without running the model, and survives losing Redis', { retry: 2 }, async () => {
    const { keyPrefix, proxy, a, b } = await startPair();
    const params = { lossRound: 7 };
    const computed = await b.run('tcp-congestion', params);
    expect([computed.status, computed.cache]).toEqual([200, 'MISS']);
    // The response does not wait for Redis. Asking too early would make the second instance compute it.
    await expect.poll(async () => (await b.redis.live(client => client.keys(`${keyPrefix}result:*`))).length).toBe(1);
    const shared = await a.run('tcp-congestion', params);
    expect(shared).toEqual({ ...computed, cache: 'HIT' });
    proxy.set('refuse');
    expect(await a.run('tcp-congestion', { lossRound: 9 })).toMatchObject({ status: 200, cache: 'MISS' });
  });
});
