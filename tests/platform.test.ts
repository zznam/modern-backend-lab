import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import express, { type RequestHandler } from 'express';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { ConfigError, loadRuntimeConfig } from '../src/platform/config.js';
import { Bucket, createRateLimiter } from '../src/platform/rate-limit.js';
import { createLoadShedder } from '../src/platform/load-shedder.js';
import { SECURITY_HEADERS, securityHeaders } from '../src/platform/security-headers.js';
import { sendProblem } from '../src/platform/problem-details.js';
import { traceContext } from '../src/platform/trace-context.js';
import { createWebSocketGuard } from '../src/platform/websocket-guard.js';
import { ExperimentRunner, controlValues, etagFor } from '../src/experiments/runner.js';
import type { ExperimentDefinition } from '../src/experiments/registry.js';
import { RingBuffer } from '../src/01-runtime-systems/data-structures/data-structures.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
});

async function serve(...handlers: RequestHandler[]): Promise<string> {
  const app = express();
  for (const handler of handlers) app.use(handler);
  app.use((_req, res) => { res.json({ ok: true }); });
  const server = createServer(app);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  return `http://127.0.0.1:${address.port}`;
}

describe('runtime configuration', () => {
  it('uses safe defaults and turns admission control off only for tests', () => {
    const dev = loadRuntimeConfig({});
    expect(dev).toMatchObject({ port: 4000, host: '127.0.0.1', env: 'development', hsts: false, trustProxyHops: 0 });
    expect(dev.rateLimit.enabled).toBe(true);
    expect(dev.loadShedding.enabled).toBe(true);
    expect(Object.isFrozen(dev)).toBe(true);
    const test = loadRuntimeConfig({ NODE_ENV: 'test' });
    expect(test.rateLimit.enabled).toBe(false);
    expect(test.loadShedding.enabled).toBe(false);
    expect(loadRuntimeConfig({ NODE_ENV: 'production' }).hsts).toBe(true);
    expect(loadRuntimeConfig({ VERCEL: '1' }).trustProxyHops).toBe(1);
    expect(loadRuntimeConfig({ VERCEL: '1', TRUST_PROXY_HOPS: '0' }).trustProxyHops).toBe(0);
    // Vercel suspends the process between requests, which reads as event-loop delay: shedding there
    // answered every API request on an idle site with 503.
    expect(loadRuntimeConfig({ VERCEL: '1', NODE_ENV: 'production' }).loadShedding.enabled).toBe(false);
    expect(loadRuntimeConfig({ VERCEL: '1', LOAD_SHEDDING_ENABLED: 'true' }).loadShedding.enabled).toBe(true);
    expect(loadRuntimeConfig({ NODE_ENV: 'production' }).loadShedding.enabled).toBe(true);
  });

  it('parses overrides, including booleans written in several ways', () => {
    const config = loadRuntimeConfig({ PORT: '8080', RATE_LIMIT_ENABLED: 'off', LOAD_SHEDDING_ENABLED: 'YES', RATE_LIMIT_BURST: '5', TRUST_PROXY_HOPS: '1' });
    expect(config.port).toBe(8080);
    expect(config.rateLimit).toMatchObject({ enabled: false, burst: 5 });
    expect(config.loadShedding.enabled).toBe(true);
    expect(config.trustProxyHops).toBe(1);
  });

  it('reports every invalid value in one error', () => {
    let error: unknown;
    try {
      loadRuntimeConfig({ PORT: '70000', RATE_LIMIT_BURST: 'lots', HSTS_ENABLED: 'maybe', HOST: 'bad host!' });
    } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(ConfigError);
    const { problems } = error as ConfigError;
    expect(problems).toHaveLength(4);
    expect(problems.join('\n')).toMatch(/PORT[\s\S]*RATE_LIMIT_BURST[\s\S]*HSTS_ENABLED|HOST/);
  });

  it('rejects timeouts that Node or the experiment deadline cannot honor', () => {
    expect(() => loadRuntimeConfig({ HTTP_HEADERS_TIMEOUT_MS: '90000', HTTP_REQUEST_TIMEOUT_MS: '60000' })).toThrow(/HEADERS_TIMEOUT/);
    expect(() => loadRuntimeConfig({ EXPERIMENT_TIMEOUT_MS: '70000' })).toThrow(/EXPERIMENT_TIMEOUT_MS/);
  });
});

describe('token bucket rate limiting', () => {
  it('allows a burst, then refills at the configured rate', () => {
    let now = 0;
    const bucket = new Bucket(3, 2, () => now);
    expect([bucket.take(), bucket.take(), bucket.take()].every(r => r.allowed)).toBe(true);
    const refused = bucket.take();
    expect(refused).toMatchObject({ allowed: false, remaining: 0, retryAfterSeconds: 1 });
    now = 500;
    expect(bucket.take().allowed).toBe(true);
    expect(bucket.take().allowed).toBe(false);
  });

  it('answers 429 with Retry-After and IETF RateLimit headers per client', async () => {
    let now = 0;
    const limiter = createRateLimiter({ burst: 2, refillPerSecond: 1, maxClients: 10, clock: () => now, keyFor: req => String(req.headers['x-client']) });
    const base = await serve(limiter);
    const get = (client: string) => fetch(base, { headers: { 'x-client': client } });
    const first = await get('a');
    expect(first.headers.get('ratelimit-policy')).toBe('"burst";q=2;w=2');
    expect(first.headers.get('ratelimit')).toBe('"burst";r=1;t=1');
    expect((await get('a')).status).toBe(200);
    const limited = await get('a');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('1');
    expect(await limited.json()).toEqual({ error: expect.stringContaining('Rate limit exceeded') });
    expect((await get('b')).status).toBe(200);
    now = 1000;
    expect((await get('a')).status).toBe(200);
  });

  it('forgets the least recently seen client when the table is full', async () => {
    const limiter = createRateLimiter({ burst: 1, refillPerSecond: 1, maxClients: 2, clock: () => 0, keyFor: req => String(req.headers['x-client']) });
    const base = await serve(limiter);
    for (const client of ['a', 'b', 'c', 'd']) await fetch(base, { headers: { 'x-client': client } });
    expect(limiter.trackedClients()).toBe(2);
    // "a" was evicted, so it starts again with a full bucket.
    expect((await fetch(base, { headers: { 'x-client': 'a' } })).status).toBe(200);
  });

  it('does not count skipped requests', async () => {
    const limiter = createRateLimiter({ burst: 1, refillPerSecond: 1, maxClients: 10, clock: () => 0, skip: req => req.path === '/free' });
    const base = await serve(limiter);
    for (let i = 0; i < 3; i++) expect((await fetch(base + '/free')).status).toBe(200);
    expect((await fetch(base)).status).toBe(200);
    expect((await fetch(base)).status).toBe(429);
  });
});

describe('load shedding', () => {
  it('sheds with 503 while event-loop delay exceeds the threshold, except for exempt paths', async () => {
    let lag = 10;
    const shed: number[] = [];
    const shedder = createLoadShedder({ enabled: true, maxLagMs: 100, sampler: { lagMs: () => lag }, exempt: req => req.path === '/health', onShed: (_req, ms) => shed.push(ms) });
    const base = await serve(shedder);
    expect((await fetch(base)).status).toBe(200);
    lag = 450.4;
    expect(shedder.overloaded()).toBe(true);
    const refused = await fetch(base, { headers: { accept: 'application/problem+json' } });
    expect(refused.status).toBe(503);
    expect(refused.headers.get('retry-after')).toBe('1');
    expect(await refused.json()).toMatchObject({ type: '/problems/overloaded', status: 503, detail: expect.stringContaining('450 ms') });
    expect((await fetch(base + '/health')).status).toBe(200);
    expect(shed).toEqual([450]);
    lag = 20;
    expect((await fetch(base)).status).toBe(200);
  });

  it('never sheds when disabled', async () => {
    const shedder = createLoadShedder({ enabled: false, maxLagMs: 10, sampler: { lagMs: () => 10000 } });
    expect(shedder.overloaded()).toBe(false);
    expect((await fetch(await serve(shedder))).status).toBe(200);
  });
});

describe('response headers', () => {
  it('sends a restrictive CSP and related headers, and HSTS only when enabled', async () => {
    const plain = await fetch(await serve(securityHeaders({ hsts: false })));
    const csp = plain.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(plain.headers.get('x-content-type-options')).toBe('nosniff');
    expect(plain.headers.get('x-frame-options')).toBe('DENY');
    expect(plain.headers.get('strict-transport-security')).toBeNull();
    const strict = await fetch(await serve(securityHeaders({ hsts: true })));
    expect(strict.headers.get('strict-transport-security')).toContain('max-age=31536000');
  });

  it('repeats the same headers for files that the Vercel CDN serves', () => {
    const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')) as { headers: { source: string; headers: { key: string; value: string }[] }[] };
    const everywhere = config.headers.find(rule => rule.source === '/(.*)')!;
    expect(Object.fromEntries(everywhere.headers.map(({ key, value }) => [key, value]))).toEqual(SECURITY_HEADERS);
  });

  it('continues an incoming W3C trace and reports Server-Timing', async () => {
    const base = await serve(traceContext());
    const parent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    const response = await fetch(base, { headers: { traceparent: parent } });
    const [version, traceId, spanId, flags] = (response.headers.get('traceparent') ?? '').split('-');
    expect([version, traceId, flags]).toEqual(['00', '0af7651916cd43dd8448eb211c80319c', '01']);
    expect(spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(spanId).not.toBe('b7ad6b7169203331');
    expect(response.headers.get('server-timing')).toMatch(/^app;dur=\d+\.\d{2}$/);
    const fresh = await fetch(base, { headers: { traceparent: 'garbage' } });
    expect(fresh.headers.get('traceparent')?.split('-')[1]).not.toBe('0af7651916cd43dd8448eb211c80319c');
  });

  it('negotiates Problem Details while keeping the legacy error body by default', async () => {
    const base = await serve((req, res) => sendProblem(req, res, 422, 'unprocessable', 'amount must be positive', { field: 'amount' }));
    const legacy = await fetch(base + '/orders?x=1');
    expect(legacy.headers.get('content-type')).toContain('application/json');
    expect(await legacy.json()).toEqual({ error: 'amount must be positive', field: 'amount' });
    const problem = await fetch(base + '/orders?x=1', { headers: { accept: 'application/problem+json, application/json' } });
    expect(problem.status).toBe(422);
    expect(problem.headers.get('content-type')).toContain('application/problem+json');
    expect(await problem.json()).toEqual({ type: '/problems/unprocessable', title: 'Unprocessable Content', status: 422, detail: 'amount must be positive', instance: '/orders', field: 'amount' });
  });
});

describe('experiment runner', () => {
  const definition = (overrides: Partial<ExperimentDefinition>): ExperimentDefinition => ({
    id: 'demo', track: 5, title: 'Demo', controls: ['a', 'b'], deterministic: true, run: p => ({ sum: p.a + p.b }), ...overrides,
  });
  const context = { correlationId: 'corr-1' };

  it('keys the cache on declared controls only, in a stable order', () => {
    expect(controlValues(definition({}), { b: 2, a: 1, other: 9 })).toEqual({ a: 1, b: 2 });
    expect(Object.keys(controlValues(definition({}), { b: 2, a: 1 }))).toEqual(['a', 'b']);
    expect(etagFor('demo', { x: 1 })).toBe(etagFor('demo', { x: 1 }));
    expect(etagFor('demo', { x: 1 })).not.toBe(etagFor('demo', { x: 2 }));
  });

  it('caches deterministic results and serves hits without a slot', async () => {
    let calls = 0;
    const runner = new ExperimentRunner({ maxConcurrent: 1, timeoutMs: 1000, cacheEntries: 10, historySize: 10 });
    const pure = definition({ run: p => { calls++; return { sum: p.a + p.b }; } });
    const miss = await runner.run(pure, { a: 1, b: 2 }, context);
    expect(miss).toMatchObject({ kind: 'ok', cache: 'MISS', body: { experimentId: 'demo', data: { sum: 3 } } });
    let release!: () => void;
    const blocker = definition({ id: 'slow', deterministic: false, run: () => new Promise<void>(resolve => { release = resolve; }) });
    const slow = runner.run(blocker, {}, context);
    const hit = await runner.run(pure, { b: 2, a: 1 }, context);
    expect(hit).toMatchObject({ kind: 'ok', cache: 'HIT' });
    expect(hit.kind === 'ok' && miss.kind === 'ok' && hit.etag === miss.etag).toBe(true);
    expect(calls).toBe(1);
    expect(await runner.run(pure, { a: 5, b: 5 }, context)).toEqual({ kind: 'busy' });
    release();
    expect(await slow).toMatchObject({ kind: 'ok', cache: 'BYPASS' });
  });

  it.each(['return', 'throw', 'serialize'])('rejects a synchronous deadline overrun during %s without caching it', async stage => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
    try {
      const runner = new ExperimentRunner({ maxConcurrent: 1, timeoutMs: 20, cacheEntries: 10, historySize: 10 });
      const late = definition({ run: () => {
        if (stage === 'serialize') return { toJSON: () => { clock.mockReturnValue(121); return 1; } };
        clock.mockReturnValue(120);
        if (stage === 'throw') throw new Error('late failure');
        return 1;
      } });
      expect(await runner.run(late, {}, context)).toEqual({ kind: 'timeout', timeoutMs: 20 });
      expect(runner.cachedResults()).toBe(0);
      expect(runner.recent(2)).toMatchObject([{ outcome: 'timeout', cache: null }]);
      expect(await runner.run(definition({ run: () => 2 }), {}, context)).toMatchObject({ kind: 'ok', cache: 'MISS' });
    } finally {
      clock.mockRestore();
    }
  });

  it('treats a literal timeout string as valid data', async () => {
    const runner = new ExperimentRunner({ maxConcurrent: 1, timeoutMs: 1000, cacheEntries: 10, historySize: 10 });
    const run = definition({ run: () => 'timeout' });
    expect(await runner.run(run, {}, context)).toMatchObject({ kind: 'ok', body: { data: 'timeout' } });
  });

  it('times out slow runs but keeps their slot until the work finishes', async () => {
    const runner = new ExperimentRunner({ maxConcurrent: 1, timeoutMs: 20, cacheEntries: 10, historySize: 10 });
    let release!: () => void;
    const work = new Promise<void>(resolve => { release = resolve; });
    const slow = definition({ deterministic: false, run: () => work });
    expect(await runner.run(slow, {}, context)).toEqual({ kind: 'timeout', timeoutMs: 20 });
    expect(runner.activeRuns()).toBe(1);
    expect(await runner.run(definition({ id: 'other' }), { a: 1, b: 1 }, context)).toEqual({ kind: 'busy' });
    release();
    await work;
    await new Promise(resolve => setImmediate(resolve));
    expect(runner.activeRuns()).toBe(0);
  });

  it('reports failures and records a bounded, newest-first history', async () => {
    const seen: string[] = [];
    const runner = new ExperimentRunner({ maxConcurrent: 2, timeoutMs: 1000, cacheEntries: 10, historySize: 2, onFinish: entry => seen.push(entry.outcome) });
    const failing = definition({ id: 'boom', deterministic: false, run: () => { throw new Error('boom'); } });
    expect(await runner.run(failing, {}, context)).toMatchObject({ kind: 'error' });
    await runner.run(definition({}), { a: 1, b: 1 }, context);
    await runner.run(definition({}), { a: 1, b: 1 }, { correlationId: 'corr-2' });
    expect(seen).toEqual(['error', 'ok', 'ok']);
    const recent = runner.recent(10);
    expect(recent.map(entry => [entry.experimentId, entry.cache, entry.correlationId])).toEqual([['demo', 'HIT', 'corr-2'], ['demo', 'MISS', 'corr-1']]);
    expect(recent[0].params).toEqual({ a: 1, b: 1 });
    expect(runner.activeRuns()).toBe(0);
  });

  it('lists ring buffer items from oldest to newest', () => {
    const ring = new RingBuffer<number>(3);
    [1, 2, 3, 4].forEach(value => ring.enqueue(value));
    expect(ring.toArray()).toEqual([2, 3, 4]);
    ring.dequeue();
    expect(ring.toArray()).toEqual([3, 4]);
  });
});

describe('WebSocket guard', () => {
  async function wsServer(options: Parameters<typeof createWebSocketGuard>[1]) {
    const server = createServer();
    servers.push(server);
    const wss = new WebSocketServer({ server });
    const guard = createWebSocketGuard(wss, options);
    wss.on('connection', ws => {
      const guarded = guard.accept(ws);
      if (!guarded) return;
      ws.on('message', data => { if (guarded.admitMessage()) ws.send(String(data)); });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    return { url: `ws://127.0.0.1:${address.port}`, guard, wss };
  }
  const closeCode = (ws: WebSocket) => new Promise<number>(resolve => ws.once('close', code => resolve(code)));

  it('refuses connections beyond the limit with 1013', async () => {
    const events: string[] = [];
    const { url, guard } = await wsServer({ maxConnections: 1, heartbeatMs: 60000, messagesPerSecond: 10, messageBurst: 10, onEvent: e => events.push(e) });
    const first = new WebSocket(url);
    await once(first, 'open');
    const second = new WebSocket(url);
    expect(await closeCode(second)).toBe(1013);
    expect(guard.openConnections()).toBe(1);
    const closed = closeCode(first); first.close(); await closed;
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(guard.openConnections()).toBe(0);
    expect(events).toEqual(['opened', 'refused', 'closed']);
    guard.stop();
  });

  it('closes a client that exceeds its message rate with 1008', async () => {
    const { url, guard } = await wsServer({ maxConnections: 10, heartbeatMs: 60000, messagesPerSecond: 1, messageBurst: 3, onEvent: () => {} });
    const ws = new WebSocket(url);
    await once(ws, 'open');
    const echoes: string[] = [];
    ws.on('message', data => echoes.push(String(data)));
    const closed = closeCode(ws);
    for (let i = 0; i < 10; i++) ws.send(`m${i}`);
    expect(await closed).toBe(1008);
    expect(echoes).toEqual(['m0', 'm1', 'm2']);
    guard.stop();
  });

  it('terminates a client that stops answering heartbeats', async () => {
    const events: string[] = [];
    const { url, guard } = await wsServer({ maxConnections: 10, heartbeatMs: 500, messagesPerSecond: 10, messageBurst: 10, onEvent: e => events.push(e) });
    const responsive = new WebSocket(url);
    const silent = new WebSocket(url, { autoPong: false });
    await Promise.all([once(responsive, 'open'), once(silent, 'open')]);
    expect(await closeCode(silent)).toBe(1006);
    expect(responsive.readyState).toBe(WebSocket.OPEN);
    expect(events).toContain('heartbeat_timeout');
    const closed = closeCode(responsive); responsive.close(); await closed;
    guard.stop();
  });
});
