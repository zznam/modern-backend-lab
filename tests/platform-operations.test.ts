import { afterEach, describe, expect, it, vi } from 'vitest';
import express, { type RequestHandler } from 'express';
import { createServer, request as httpRequest, type Server, type IncomingHttpHeaders } from 'node:http';
import { once } from 'node:events';
import { Writable } from 'node:stream';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import pino from 'pino';
import { compression, isCompressibleType, negotiateEncoding } from '../src/platform/compression.js';
import { OtlpTraceExporter, SpanKind, SpanStatus, type SpanRecord } from '../src/platform/otlp-exporter.js';
import { SloTracker } from '../src/platform/slo-tracker.js';
import { EventStreamHub } from '../src/platform/event-stream.js';
import { createRateLimiter, type SharedBucketStore } from '../src/platform/rate-limit.js';
import { RedisBucketStore } from '../src/platform/redis-bucket-store.js';
import { loadRuntimeConfig } from '../src/platform/config.js';
import { REDACTED_LOG_PATHS } from '../src/04-devops-reliability/observability/logger.js';
import { GracefulShutdownCoordinator } from '../src/04-devops-reliability/resilience/graceful-shutdown.js';
import { ExperimentRunner } from '../src/experiments/runner.js';
import { ExperimentJobQueue, IdempotencyConflictError, canonicalJson } from '../src/experiments/jobs.js';
import type { ExperimentDefinition } from '../src/experiments/registry.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
});

async function listen(app: express.Express | ((req: any, res: any) => void)): Promise<string> {
  const server = createServer(app as any);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  return `http://127.0.0.1:${address.port}`;
}

/** Raw HTTP GET, without fetch's automatic decompression. */
function rawGet(url: string, headers: Record<string, string> = {}, method = 'GET'): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { headers, method }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('response compression', () => {
  it('negotiates Brotli or gzip from Accept-Encoding quality values', () => {
    expect(negotiateEncoding('gzip, deflate, br')).toBe('br');
    expect(negotiateEncoding('gzip;q=1, br;q=0.5')).toBe('gzip');
    expect(negotiateEncoding('br;q=0, gzip')).toBe('gzip');
    expect(negotiateEncoding('*')).toBe('br');
    expect(negotiateEncoding('identity')).toBeNull();
    expect(negotiateEncoding('gzip;q=0, br;q=0')).toBeNull();
    expect(negotiateEncoding(undefined)).toBeNull();
  });

  it('treats coding names that collide with object properties as unknown codings', () => {
    expect(negotiateEncoding('__proto__, constructor, toString')).toBeNull();
    expect(negotiateEncoding('__proto__;q=1, hasOwnProperty, gzip;q=0.4')).toBe('gzip');
    expect(negotiateEncoding('valueOf, *;q=0.3, br;q=0')).toBe('gzip');
    expect(Object.prototype).not.toHaveProperty('br');
  });

  it('compresses text types but never event streams or images', () => {
    for (const type of ['application/json; charset=utf-8', 'text/html', 'text/javascript', 'application/problem+json', 'image/svg+xml', 'text/plain; version=0.0.4'])
      expect(isCompressibleType(type), type).toBe(true);
    for (const type of ['text/event-stream', 'image/png', 'application/octet-stream', 'application/zip', ''])
      expect(isCompressibleType(type), type).toBe(false);
  });

  async function app(): Promise<string> {
    const big = { items: Array.from({ length: 400 }, (_, i) => ({ id: i, name: `item number ${i}` })) };
    const server = express();
    server.use(compression({ thresholdBytes: 1024 }));
    server.get('/big', (_req, res) => { res.setHeader('ETag', '"strong-1"'); res.json(big); });
    server.get('/small', (_req, res) => res.json({ ok: true }));
    server.get('/no-transform', (_req, res) => { res.setHeader('Cache-Control', 'no-transform'); res.json(big); });
    server.get('/stream', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '999999' });
      for (let i = 0; i < 2000; i++) res.write(`line ${i}\n`);
      res.end('done\n');
    });
    server.get('/events', (_req, res) => { res.setHeader('Content-Type', 'text/event-stream'); res.end('data: '.padEnd(5000, 'x')); });
    return listen(server);
  }

  it('compresses large JSON with Brotli or gzip, round-trips the body and weakens a strong ETag', async () => {
    const base = await app();
    const plain = await rawGet(base + '/big');
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.headers.vary).toContain('Accept-Encoding');
    const br = await rawGet(base + '/big', { 'accept-encoding': 'br, gzip' });
    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers['content-length']).toBeUndefined();
    expect(br.headers.etag).toBe('W/"strong-1"');
    expect(br.body.length).toBeLessThan(plain.body.length / 4);
    expect(brotliDecompressSync(br.body).equals(plain.body)).toBe(true);
    const gz = await rawGet(base + '/big', { 'accept-encoding': 'gzip' });
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(gz.body).equals(plain.body)).toBe(true);
  });

  it('streams writes through the compressor and drops a stale Content-Length from writeHead', async () => {
    const base = await app();
    const response = await rawGet(base + '/stream', { 'accept-encoding': 'gzip' });
    expect(response.headers['content-encoding']).toBe('gzip');
    expect(response.headers['content-length']).toBeUndefined();
    const text = gunzipSync(response.body).toString();
    expect(text.startsWith('line 0\nline 1\n')).toBe(true);
    expect(text.endsWith('line 1999\ndone\n')).toBe(true);
  });

  it.each([
    ['/small', 'GET', 'below the threshold'],
    ['/no-transform', 'GET', 'no-transform'],
    ['/events', 'GET', 'event stream'],
    ['/big', 'HEAD', 'HEAD request'],
  ])('leaves %s alone (%s, %s)', async (path, method) => {
    const response = await rawGet((await app()) + path, { 'accept-encoding': 'gzip, br' }, method);
    expect(response.status).toBe(200);
    expect(response.headers['content-encoding']).toBeUndefined();
  });
});

describe('OTLP trace exporter', () => {
  const span = (n: number): SpanRecord => ({
    traceId: 'a'.repeat(32), spanId: n.toString(16).padStart(16, '0'), parentSpanId: n === 1 ? null : '0'.repeat(15) + '1',
    name: `GET /orders/${n}`, kind: SpanKind.SERVER, startTimeUnixNano: 1_700_000_000_000_000_000n, endTimeUnixNano: 1_700_000_000_005_000_000n,
    attributes: { 'http.response.status_code': 200, 'http.route': '/orders', retried: false, ratio: 0.5, missing: undefined }, status: SpanStatus.UNSET,
  });

  it('batches spans into OTLP/HTTP JSON documents', async () => {
    const bodies: any[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return new Response('{}'); }) as unknown as typeof fetch;
    const exporter = new OtlpTraceExporter({ endpoint: 'http://collector/v1/traces', serviceName: 'svc', serviceVersion: '1.2.3', maxQueue: 10, batchSize: 2, flushIntervalMs: 60000, fetchImpl });
    exporter.record(span(1));
    exporter.record(span(2));
    exporter.record(span(3));
    await exporter.shutdown();
    expect(bodies).toHaveLength(2);
    const resource = bodies[0].resourceSpans[0];
    expect(resource.resource.attributes).toContainEqual({ key: 'service.name', value: { stringValue: 'svc' } });
    const [first, second] = resource.scopeSpans[0].spans;
    expect(first).toEqual({
      traceId: 'a'.repeat(32), spanId: '0000000000000001', name: 'GET /orders/1', kind: 2,
      startTimeUnixNano: '1700000000000000000', endTimeUnixNano: '1700000000005000000',
      attributes: [
        { key: 'http.response.status_code', value: { intValue: '200' } },
        { key: 'http.route', value: { stringValue: '/orders' } },
        { key: 'retried', value: { boolValue: false } },
        { key: 'ratio', value: { doubleValue: 0.5 } },
      ],
      status: { code: 0 },
    });
    expect(second.parentSpanId).toBe('0000000000000001');
    expect(exporter.getStats()).toEqual({ queued: 0, exported: 3, dropped: 0, failed: 0 });
  });

  it('drops spans when the queue is full and counts collector failures without retrying', async () => {
    let calls = 0;
    const results: string[] = [];
    const fetchImpl = (async () => { calls++; return new Response('nope', { status: 503 }); }) as unknown as typeof fetch;
    const exporter = new OtlpTraceExporter({ endpoint: 'http://collector/v1/traces', serviceName: 'svc', maxQueue: 2, batchSize: 5, flushIntervalMs: 60000, fetchImpl, onResult: r => results.push(r) });
    exporter.record(span(1));
    exporter.record(span(2));
    exporter.record(span(3));
    await exporter.shutdown();
    exporter.record(span(4));
    expect(calls).toBe(1);
    expect(exporter.getStats()).toEqual({ queued: 0, exported: 0, dropped: 2, failed: 2 });
    expect(results).toEqual(['dropped', 'failed', 'dropped']);
  });
});

describe('SLO tracker', () => {
  it('reports availability and burn rate per window, counting only 5xx as errors', () => {
    let now = 10 * 60 * 60_000;
    const tracker = new SloTracker(0.999, () => now);
    expect(tracker.snapshot().windows[0]).toEqual({ window: '5m', requests: 0, errors: 0, availability: null, burnRate: 0 });
    for (let i = 0; i < 990; i++) tracker.record(200);
    for (let i = 0; i < 5; i++) tracker.record(429);
    for (let i = 0; i < 5; i++) tracker.record(503);
    const snapshot = tracker.snapshot();
    expect(snapshot.windows.map(w => [w.window, w.requests, w.errors, w.availability, w.burnRate])).toEqual([
      ['5m', 1000, 5, 0.995, 5], ['30m', 1000, 5, 0.995, 5], ['1h', 1000, 5, 0.995, 5], ['6h', 1000, 5, 0.995, 5],
    ]);
    expect(snapshot.alerts).toEqual({ fastBurn: false, slowBurn: false });
    expect(snapshot.errorBudgetRemaining).toBe(0);
  });

  it('pages on a fast burn only while the short window still burns, and forgets old minutes', () => {
    let now = 100 * 60 * 60_000;
    const tracker = new SloTracker(0.999, () => now);
    for (let i = 0; i < 100; i++) tracker.record(500);
    for (let i = 0; i < 900; i++) tracker.record(200);
    expect(tracker.snapshot().alerts).toEqual({ fastBurn: true, slowBurn: true });
    now += 10 * 60_000;
    for (let i = 0; i < 100; i++) tracker.record(200);
    const later = tracker.snapshot();
    expect(later.windows[0]).toMatchObject({ window: '5m', requests: 100, errors: 0 });
    expect(later.windows[2].burnRate).toBeGreaterThan(14.4);
    expect(later.alerts.fastBurn).toBe(false);
    now += 7 * 60 * 60_000;
    expect(tracker.snapshot().windows[3]).toMatchObject({ requests: 0, errors: 0 });
  });
});

describe('event stream hub', () => {
  async function readEvents(url: string, headers: Record<string, string>, count: number): Promise<{ text: string; close: () => void }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(url, { headers }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          text += chunk;
          if ((text.match(/^event: /gm) ?? []).length >= count) resolve({ text, close: () => req.destroy() });
        });
        res.on('end', () => resolve({ text, close: () => {} }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('streams events, replays missed ones after Last-Event-ID and ends streams on drain', async () => {
    const hub = new EventStreamHub({ maxSubscribers: 5, heartbeatMs: 60000 });
    const server = express();
    server.get('/events', hub.handle);
    const base = await listen(server);
    const first = hub.publish('run', { n: 1 });
    const second = hub.publish('run', { n: 2 });
    const resumed = await readEvents(base + '/events', { 'last-event-id': first }, 1);
    expect(resumed.text).toContain('retry: 3000');
    expect(resumed.text).toContain('id: ' + second + '\nevent: run\ndata: {"n":2}\n\n');
    expect(resumed.text).not.toContain('"n":1');
    resumed.close();
    // Wait for the subscription itself: an event published before the client connects is not
    // delivered to it, and a fixed delay loses that race on a busy machine.
    const subscribers = (count: number) => vi.waitFor(() => expect(hub.subscriberCount()).toBe(count), { timeout: 5000, interval: 5 });
    await subscribers(0);

    const live = readEvents(base + '/events', {}, 1);
    await subscribers(1);
    const third = hub.publish('job', { n: 3 });
    const received = await live;
    expect(received.text).toContain('id: ' + third + '\nevent: job\ndata: {"n":3}');
    received.close();
    await subscribers(0);

    const ending = readEvents(base + '/events', {}, 99);
    await subscribers(1);
    hub.closeAll();
    await ending;
    expect(hub.subscriberCount()).toBe(0);
  });

  it('refuses subscribers beyond the cap', async () => {
    const hub = new EventStreamHub({ maxSubscribers: 1, heartbeatMs: 60000 });
    const server = express();
    server.get('/events', hub.handle);
    const base = await listen(server);
    const first = httpRequest(base + '/events');
    first.end();
    await once(first, 'response');
    const second = await fetch(base + '/events');
    expect(second.status).toBe(429);
    expect(second.headers.get('retry-after')).toBe('5');
    first.destroy();
  });

  it('lets the shutdown coordinator end long-lived streams before draining', async () => {
    const coordinator = new GracefulShutdownCoordinator();
    const calls: string[] = [];
    coordinator.onDrainStart(() => calls.push('drain'));
    coordinator.onDrainStart(() => { throw new Error('ignored'); });
    coordinator.registerHook('hook', async () => { calls.push('hook'); });
    const result = await coordinator.triggerShutdown('MANUAL', 10);
    expect(calls).toEqual(['drain', 'hook']);
    expect(result.logs.some(line => line.includes('Drain listener error'))).toBe(true);
  });
});

describe('shared rate-limit store', () => {
  it('uses the shared store, and falls back to local buckets behind a circuit breaker when it fails', async () => {
    let healthy = true;
    let storeCalls = 0;
    let fallbacks = 0;
    const store: SharedBucketStore = {
      async take() {
        storeCalls++;
        if (!healthy) throw new Error('redis down');
        return { allowed: false, remaining: 0, retryAfterSeconds: 7, resetSeconds: 9 };
      },
    };
    const limiter = createRateLimiter({ burst: 2, refillPerSecond: 1, maxClients: 10, clock: () => 0, store, storeRetryMs: 60000, onStoreFallback: () => fallbacks++ });
    const server = express();
    server.use(limiter as RequestHandler);
    server.use((_req, res) => { res.json({ ok: true }); });
    const base = await listen(server);
    const limited = await fetch(base);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('7');
    healthy = false;
    expect((await fetch(base)).status).toBe(200);
    expect((await fetch(base)).status).toBe(200);
    expect((await fetch(base)).status).toBe(429);
    // After the first failure the breaker is open, so the store is not called again.
    expect(storeCalls).toBe(2);
    expect(fallbacks).toBe(3);
  });

  it('turns the Lua reply into rate-limit fields', async () => {
    const calls: unknown[][] = [];
    const store = new RedisBucketStore({ evalScript: async (...args: unknown[]) => { calls.push(args); return [0, '0.25']; } } as any);
    expect(await store.take('10.0.0.1', 5, 2)).toEqual({ allowed: false, remaining: 0, retryAfterSeconds: 1, resetSeconds: 3 });
    expect(calls[0][1]).toEqual(['ratelimit:10.0.0.1']);
    expect(calls[0][2]).toEqual([5, 2, 1]);
    const broken = new RedisBucketStore({ evalScript: async () => 'OK' } as any);
    await expect(broken.take('k', 1, 1)).rejects.toThrow('Unexpected');
  });
});

describe('experiment jobs', () => {
  const definition = (overrides: Partial<ExperimentDefinition> = {}): ExperimentDefinition => ({
    id: 'demo', track: 4, title: 'Demo', controls: ['n'], deterministic: false, run: p => ({ n: p.n }), ...overrides,
  });

  function setup(options: Partial<ConstructorParameters<typeof ExperimentJobQueue>[1]> = {}) {
    const runner = new ExperimentRunner({ maxConcurrent: 1, timeoutMs: 1000, cacheEntries: 10, historySize: 10 });
    let now = 0;
    const changes: string[] = [];
    const queue = new ExperimentJobQueue(runner, { maxQueued: 2, maxStored: 10, ttlMs: 1000, clock: () => now, onChange: job => changes.push(`${job.status}`), ...options });
    return { runner, queue, changes, advance: (ms: number) => { now += ms; } };
  }
  const settle = () => new Promise(resolve => setTimeout(resolve, 10));

  it('lists 250 jobs once across completions, tied clocks and a newer submission', async () => {
    const { queue } = setup({ maxQueued: 300, maxStored: 310, maxPerClient: 300 });
    const work = definition();
    const ids = Array.from({ length: 250 }, (_, n) => queue.submit(work, { n }, 'id')!.job.id);
    const seen: string[] = [];
    let cursor: number | undefined;
    do {
      const page = queue.list({ cursor, limit: 49 });
      for (const row of page.jobs) {
        expect(row).not.toHaveProperty('result');
        seen.push(row.id);
      }
      if (cursor === undefined) {
        await vi.waitFor(() => expect(queue.get(ids[249])?.status).toBe('succeeded'));
        queue.submit(definition({ id: 'extra' }), {}, 'new');
      }
      cursor = page.nextCursor ? Number(page.nextCursor) : undefined;
    } while (cursor);
    expect(seen).toEqual(ids.reverse());
    expect(queue.list({ limit: 1, status: 'succeeded', experimentId: 'demo' }).jobs[0].id).toBe(ids[0]);
  });

  it('caps waiting jobs, permits replay and gives a second client the next slot', async () => {
    const { queue } = setup({ maxQueued: 10, maxStored: 20 });
    const order: number[] = [];
    const work = definition({ run: p => { order.push(p.n); return p.n; } });
    const submit = (n: number, client: string) => queue.submit(work, { n }, 'id', String(n), client)!;
    for (let n = 1; n <= 6; n++) submit(n, 'first');
    expect(() => submit(7, 'first')).toThrow(/Per-client.*5/);
    expect(submit(6, 'first').created).toBe(false);
    expect(submit(8, 'second').job.position).toBe(1);
    expect(submit(9, 'third').job.position).toBe(2);
    await vi.waitFor(() => expect(order).toEqual([1, 8, 9, 2, 3, 4, 5, 6]));
  });

  it('queues work behind busy slots in FIFO order and reports positions', async () => {
    const { queue } = setup();
    const gates: Array<() => void> = [];
    const slow = definition({ run: p => new Promise(resolve => gates.push(() => resolve({ n: p.n }))) });
    const a = queue.submit(slow, { n: 1 }, 'c1')!.job;
    const b = queue.submit(slow, { n: 2 }, 'c2')!.job;
    const c = queue.submit(slow, { n: 3 }, 'c3')!.job;
    expect([a.status, b.status, c.status]).toEqual(['running', 'queued', 'queued']);
    expect([queue.get(b.id)!.position, queue.get(c.id)!.position]).toEqual([1, 2]);
    expect(queue.submit(slow, { n: 4 }, 'c4')).toBeNull();
    gates.shift()!();
    await settle();
    expect(queue.get(a.id)).toMatchObject({ status: 'succeeded', result: { data: { n: 1 } }, position: null });
    expect(queue.get(b.id)).toMatchObject({ status: 'running', position: null });
    expect(queue.get(c.id)!.position).toBe(1);
    gates.shift()!(); await settle();
    gates.shift()!(); await settle();
    expect(queue.get(c.id)).toMatchObject({ status: 'succeeded', params: { n: 3 } });
  });

  it('replays an Idempotency-Key and rejects its reuse for a different request', async () => {
    const { queue } = setup();
    const first = queue.submit(definition(), { n: 1, nested: { b: 1, a: 2 } }, 'c1', 'key-1')!;
    const again = queue.submit(definition(), { nested: { a: 2, b: 1 }, n: 1 }, 'c2', 'key-1')!;
    expect(first.created).toBe(true);
    expect(again).toMatchObject({ created: false, job: { id: first.job.id } });
    expect(() => queue.submit(definition(), { n: 2 }, 'c3', 'key-1')).toThrow(IdempotencyConflictError);
    expect(canonicalJson({ b: [1, { d: 1, c: 2 }], a: null })).toBe('{"a":null,"b":[1,{"c":2,"d":1}]}');
  });

  it('records failures and timeouts, and expires finished jobs after their TTL', async () => {
    const { queue, advance } = setup({ maxQueued: 5 });
    const failed = queue.submit(definition({ run: () => { throw new Error('secret detail'); } }), {}, 'c1')!.job;
    await settle();
    expect(queue.get(failed.id)).toMatchObject({ status: 'failed', error: expect.not.stringContaining('secret') });
    advance(999);
    expect(queue.get(failed.id)).toBeDefined();
    advance(1);
    expect(queue.get(failed.id)).toBeUndefined();
  });

  it('evicts the oldest finished jobs to stay within the store limit', async () => {
    const { queue } = setup({ maxStored: 4, maxQueued: 1 });
    const ids: string[] = [];
    for (let n = 0; n < 6; n++) { ids.push(queue.submit(definition(), { n }, 'c')!.job.id); await settle(); }
    expect(ids.map(id => queue.get(id)?.status ?? 'evicted')).toEqual(['evicted', 'evicted', 'succeeded', 'succeeded', 'succeeded', 'succeeded']);
  });
});

describe('logging and configuration', () => {
  it('redacts credentials anywhere in a logged object', () => {
    const lines: string[] = [];
    const logger = pino({ redact: { paths: REDACTED_LOG_PATHS, censor: '[REDACTED]' } }, new Writable({ write(chunk, _enc, done) { lines.push(String(chunk)); done(); } }));
    logger.info({ password: 'p', user: { token: 'tok', name: 'ann' }, headers: { authorization: 'Bearer x', cookie: 'sid=1', accept: 'json' } }, 'login');
    const line = JSON.parse(lines[0]);
    expect(line).toMatchObject({ password: '[REDACTED]', user: { token: '[REDACTED]', name: 'ann' }, headers: { authorization: '[REDACTED]', cookie: '[REDACTED]', accept: 'json' } });
  });

  it('configures trace export, the shared rate-limit store and job limits from the environment', () => {
    expect(loadRuntimeConfig({}).tracing.endpoint).toBeNull();
    expect(loadRuntimeConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel:4318/' }).tracing.endpoint).toBe('http://otel:4318/v1/traces');
    expect(loadRuntimeConfig({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://a/x', JAEGER_ENDPOINT: 'http://b/y' }).tracing.endpoint).toBe('http://a/x');
    expect(loadRuntimeConfig({ JAEGER_ENDPOINT: 'http://jaeger:4318/v1/traces' }).tracing.endpoint).toBe('http://jaeger:4318/v1/traces');
    expect(() => loadRuntimeConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'ftp://x' })).toThrow(/OTEL_EXPORTER_OTLP_ENDPOINT/);
    expect(loadRuntimeConfig({}).rateLimit.store).toBe('memory');
    expect(loadRuntimeConfig({ REDIS_URL: 'redis://r:6379' }).rateLimit.store).toBe('redis');
    expect(loadRuntimeConfig({ REDIS_URL: 'redis://r:6379', RATE_LIMIT_STORE: 'memory' }).rateLimit.store).toBe('memory');
    expect(() => loadRuntimeConfig({ RATE_LIMIT_STORE: 'redis' })).toThrow(/requires REDIS_URL/);
    expect(() => loadRuntimeConfig({ EXPERIMENT_JOBS_MAX_STORED: '10', EXPERIMENT_JOBS_MAX_QUEUED: '10' })).toThrow(/MAX_STORED/);
    expect(loadRuntimeConfig({ NODE_ENV: 'test' }).accessLog.enabled).toBe(false);
    expect(loadRuntimeConfig({}).accessLog.enabled).toBe(true);
  });

  it('refuses placeholder or short JWT secrets in production only', () => {
    for (const secret of ['REPLACE_ME', 'k8s-production-super-secret-key-32-chars-long', 'short'])
      expect(() => loadRuntimeConfig({ NODE_ENV: 'production', JWT_SECRET: secret }), secret).toThrow(/JWT_SECRET/);
    expect(loadRuntimeConfig({ NODE_ENV: 'production', JWT_SECRET: 'a3f'.repeat(22) }).env).toBe('production');
    expect(loadRuntimeConfig({ NODE_ENV: 'production' }).env).toBe('production');
    expect(loadRuntimeConfig({ JWT_SECRET: 'REPLACE_ME' }).env).toBe('development');
  });
});

it('tracks latency independently of successful responses and reports when this process started observing', () => {
  let now = Date.UTC(2026, 0, 1);
  const tracker = new SloTracker(0.999, () => now);
  for (let i = 0; i < 100; i++) tracker.record(200, i < 5 ? 300 : 299);
  tracker.record(200); // Experiment with no latency sample
  const snapshot = tracker.snapshot();
  expect(snapshot.observedSince).toBe('2026-01-01T00:00:00.000Z');
  expect(snapshot.windows[0]).toMatchObject({ requests: 101, availability: 1 });
  expect(snapshot.alerts.fastBurn).toBe(false);
  expect(snapshot.latency.alerts).toEqual({ fastBurn: true, slowBurn: true });
  for (const window of snapshot.latency.windows) {
    expect(window).toMatchObject({ requests: 100, slow: 5, fractionUnderTarget: 0.95, burnRate: 50 });
  }
  now += 6 * 60000;
  tracker.record(503, 100);
  expect(tracker.snapshot().latency.alerts.fastBurn).toBe(false);
  expect(tracker.snapshot().observedSince).toBe(snapshot.observedSince);
  expect(new SloTracker(0.999, () => now, 400).record(200, 300)).toBe('fast');
});
