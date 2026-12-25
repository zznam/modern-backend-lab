import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { server, startServer } from '../src/server.js';
import { globalShutdownCoordinator } from '../src/04-devops-reliability/resilience/graceful-shutdown.js';
import { EXPERIMENT_PARAM_BOUNDS } from '../src/http-validation.js';
import { curriculum, topicIds } from './support/curriculum.js';
import { runReplicationLab } from '../src/05-advanced-systems/replication-quorums.js';

let base: string;
beforeAll(async () => {
  await startServer(0);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing HTTP address');
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => {
  expect((await globalShutdownCoordinator.triggerShutdown('MANUAL')).success).toBe(true);
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

type Catalog = {
  tracks: Record<string, string>;
  limits: { maxConcurrent: number; timeoutMs: number };
  experiments: { id: string; track: number; title: string; deterministic: boolean; controls: { name: string; min: number; max: number }[]; resultUrl: string | null }[];
};

describe('server hardening', () => {
  it('sends security headers on pages and API responses, without HSTS outside production', async () => {
    for (const path of ['/', '/api/v1/health', '/api/experiments']) {
      const response = await fetch(base + path);
      expect(response.headers.get('content-security-policy'), path).toContain("default-src 'self'");
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('strict-transport-security')).toBeNull();
    }
  });

  it('bounds slow clients with HTTP server timeouts', () => {
    expect(server.headersTimeout).toBe(20000);
    expect(server.requestTimeout).toBe(60000);
    expect(server.keepAliveTimeout).toBe(5000);
  });

  it('joins logs and traces: the correlation ID defaults to the continued trace ID', async () => {
    const response = await fetch(base + '/api/v1/health', { headers: { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' } });
    expect(response.headers.get('traceparent')).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
    expect(response.headers.get('x-correlation-id')).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(response.headers.get('server-timing')).toMatch(/app;dur=/);
    const explicit = await fetch(base + '/api/v1/health', { headers: { 'x-correlation-id': 'mine-1' } });
    expect(explicit.headers.get('x-correlation-id')).toBe('mine-1');
  });

  it('shows the real trace of the request in the observability lab', async () => {
    const response = await post('/api/experiments/run', { experimentId: 'observability' });
    const { data } = await response.json() as { data: { requestTrace: { traceId: string; exported: boolean }; simulatedTrace: { traceId: string } } };
    expect(response.headers.get('traceparent')!.split('-')[1]).toBe(data.requestTrace.traceId);
    expect(data.requestTrace.exported).toBe(false);
    expect(data.simulatedTrace.traceId).not.toBe(data.requestTrace.traceId);
  });

  it('returns RFC 9457 Problem Details to clients that ask for them', async () => {
    const accept = { accept: 'application/problem+json' };
    const missing = await fetch(base + '/no/such/route?q=1', { headers: accept });
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type')).toContain('application/problem+json');
    const body = await missing.json() as Record<string, unknown>;
    expect(body).toMatchObject({ type: '/problems/not-found', title: 'Not Found', status: 404, detail: 'Not found', instance: '/no/such/route' });
    expect(body.correlationId).toBe(missing.headers.get('x-correlation-id'));
    const invalid = await post('/api/experiments/run', { experimentId: 'lsm-compaction', params: { memtableLimit: 99 } }, accept);
    expect(await invalid.json()).toMatchObject({ type: '/problems/invalid-input', status: 400, detail: expect.stringContaining('memtableLimit') });
    const tooLarge = await post('/api/experiments/run', { padding: 'x'.repeat(70000) }, accept);
    expect(await tooLarge.json()).toMatchObject({ type: '/problems/payload-too-large', status: 413 });
  });

  it('reports load, experiment and WebSocket state in readiness and metrics', async () => {
    const ready = await fetch(base + '/api/v1/ready');
    expect(ready.status).toBe(200);
    expect((await ready.json() as { load: unknown }).load).toEqual({
      eventLoopLagMs: expect.any(Number), maxEventLoopLagMs: 250, sheddingEnabled: false, activeExperiments: 0, queuedJobs: 0, openWebSockets: 0, eventSubscribers: 0,
    });
    await post('/api/experiments/run', { experimentId: 'tcp-congestion', params: { lossRound: 3 } });
    const metrics = await (await fetch(base + '/metrics')).text();
    expect(metrics).toContain('experiment_runs_total{experiment="tcp-congestion",outcome="ok"');
    expect(metrics).toContain('ws_connections_active');
    expect(metrics).toContain('event_loop_lag_ms');
  });
});

describe('experiment catalog and OpenAPI document', () => {
  it('lists every experiment the dashboard offers, with bounds that match the validator', async () => {
    const response = await fetch(base + '/api/experiments');
    expect(response.status).toBe(200);
    const catalog = await response.json() as Catalog;
    const ids = catalog.experiments.map(e => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    // A difference names the lab that is missing from the dashboard or from the registry.
    expect([...ids].sort()).toEqual([...topicIds].sort());
    expect(catalog.limits).toEqual({ maxConcurrent: 2, timeoutMs: 30000 });
    expect(catalog.experiments.filter(e => e.deterministic).map(e => e.id).sort()).toEqual(Object.keys(curriculum.advanced).sort());
    for (const experiment of catalog.experiments) {
      expect(catalog.tracks[experiment.track]).toBeTruthy();
      expect(experiment.resultUrl).toBe(experiment.deterministic ? `/api/experiments/${experiment.id}/result` : null);
      for (const control of experiment.controls) {
        expect([control.min, control.max]).toEqual(EXPERIMENT_PARAM_BOUNDS[control.name]);
      }
    }
  });

  it('publishes an OpenAPI 3.1 document generated from the registry', async () => {
    const [doc, catalog] = await Promise.all([
      fetch(base + '/api/openapi.json').then(r => r.json()) as Promise<any>,
      fetch(base + '/api/experiments').then(r => r.json()) as Promise<Catalog>,
    ]);
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.info.version).toBe(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    expect(doc.components.schemas.ExperimentRequest.properties.experimentId.enum).toEqual(catalog.experiments.map(e => e.id));
    expect(Object.keys(doc.components.schemas.ExperimentRequest.properties.params.properties).sort()).toEqual(Object.keys(EXPERIMENT_PARAM_BOUNDS).sort());
    for (const path of ['/api/v1/orders/{id}', '/api/v1/slo', '/api/experiments', '/api/experiments/history', '/api/experiments/{id}/result', '/api/experiments/jobs', '/api/experiments/jobs/{id}', '/api/experiments/events', '/api/workbench', '/api/workbench/{id}/compare', '/api/playground/{id}/replay']) {
      expect(doc.paths, path).toHaveProperty([path]);
    }
  });
});

describe('experiment execution', () => {
  it('caches deterministic results by their controls and bypasses the cache for live labs', async () => {
    const params = { readQuorum: 2, writeQuorum: 2, failedReplicas: 0 };
    const first = await post('/api/experiments/run', { experimentId: 'replication-quorums', params });
    const second = await post('/api/experiments/run', { experimentId: 'replication-quorums', params: { failedReplicas: 0, writeQuorum: 2, readQuorum: 2 } });
    expect(first.headers.get('x-cache')).toBe('MISS');
    expect(second.headers.get('x-cache')).toBe('HIT');
    expect(second.headers.get('etag')).toBe(first.headers.get('etag'));
    const [a, b] = await Promise.all([first.json(), second.json()]) as { data: unknown }[];
    expect(b).toEqual(a);
    expect(a.data).toEqual(runReplicationLab(2, 2, 0));
    const live = await post('/api/experiments/run', { experimentId: 'eventual-consistency' });
    expect(live.headers.get('x-cache')).toBe('BYPASS');
    // Only Express's generic weak ETag, never the strong result ETag reserved for deterministic labs.
    expect(live.headers.get('etag') ?? '').not.toMatch(/^"/);
  });

  it('serves deterministic results over GET with immutable caching and 304 revalidation', async () => {
    const url = base + '/api/experiments/replication-quorums/result?readQuorum=1&writeQuorum=3&failedReplicas=1';
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=86400, immutable');
    const etag = response.headers.get('etag');
    // fetch asks for compressed bodies, and a compressed representation carries the weakened ETag.
    expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    expect((await response.json() as { data: unknown }).data).toEqual(runReplicationLab(1, 3, 1));
    // Node's fetch adds Cache-Control: no-cache to conditional requests unless one is given; browsers send max-age=0.
    const revalidated = await fetch(url, { headers: { 'if-none-match': etag!, 'cache-control': 'max-age=0' } });
    expect(revalidated.status).toBe(304);
    // Omitted controls use the experiment's defaults, exactly as the POST endpoint does.
    expect((await fetch(base + '/api/experiments/fencing-tokens/result')).status).toBe(200);
  });

  it.each([
    ['/api/experiments/replication-quorums/result?readQuorum=9', 400],
    ['/api/experiments/replication-quorums/result?readQuorum=1.5', 400],
    ['/api/experiments/replication-quorums/result?poolSize=4', 400],
    ['/api/experiments/replication-quorums/result?readQuorum=1&readQuorum=2', 400],
    ['/api/experiments/consensus-quorum/result?clusterSize=4', 400],
    ['/api/experiments/no-such-lab/result', 404],
  ])('rejects %s with %i', async (path, status) => {
    expect((await fetch(base + path)).status).toBe(status);
  });

  it('accepts an even number of nodes for the Raft simulation', async () => {
    expect((await fetch(base + '/api/experiments/raft-simulation/result?clusterSize=4')).status).toBe(200);
  });

  it('keeps experiments with side effects off GET', async () => {
    const response = await fetch(base + '/api/experiments/acid-transactions/result');
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });

  it('records runs in a newest-first history with their correlation IDs', async () => {
    await post('/api/experiments/run', { experimentId: 'two-phase-commit', params: { crashPoint: 1 } }, { 'x-correlation-id': 'history-check-1' });
    const response = await fetch(base + '/api/experiments/history?limit=1');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const { runs } = await response.json() as { runs: Record<string, unknown>[] };
    expect(runs).toEqual([expect.objectContaining({ experimentId: 'two-phase-commit', outcome: 'ok', correlationId: 'history-check-1', params: { crashPoint: 1 } })]);
    expect((await fetch(base + '/api/experiments/history?limit=0')).status).toBe(400);
    expect((await fetch(base + '/api/experiments/history?limit=999')).status).toBe(400);
  });
});

it('checks precision on the original price token before floating-point rounding', async () => {
  const create = (price: string) => fetch(base + '/api/v1/orders', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: `{"customerName":"A",${price}}`,
  });
  for (const price of ['"amount":9999999999999.991', '"amount":1.0000000000000001', '"amountMinor":999999999999999.01']) {
    expect((await create(price)).status).toBe(422);
  }
  for (const price of ['"amount":9999999999999.9900', '"amount":29e-2', '"amountMinor":10.00']) {
    expect((await create(price)).status).toBe(201);
  }
});

it('accepts minor units and rejects prices with excess precision before reserving a key', async () => {
  const headers = { 'Idempotency-Key': 'price-retry' };
  expect((await post('/api/v1/orders', { customerName: 'Sam', amount: 0.001 }, headers)).status).toBe(422);
  const created = await post('/api/v1/orders', { customerName: 'Sam', amountMinor: 1, currency: 'KWD' }, headers);
  expect(created.status).toBe(201);
  expect(await created.json()).toMatchObject({ amount: 0.001, currency: 'KWD', amountMinor: 1 });
});

describe('strict API fields', () => {
  it.each([
    ['/api/v1/orders?limt=3', undefined, 'limt', 'limit'],
    ['/api/experiments/history?count=2', undefined, 'count', 'limit'],
    ['/api/v1/orders', { customerName: 'Alex', amount: 5, curreny: 'EUR' }, 'curreny', 'currency'],
    ['/api/experiments/run', { experimentId: 'backpressure', params: { queueCapcity: 2 } }, 'queueCapcity', 'queueCapacity'],
    ['/api/experiments/jobs', { experimentId: 'backpressure', params: { pauseMs: -1 } }, 'pauseMs', 'consumerRate'],
    ['/api/experiments/run', { experimentId: 'backpressure', params: { pauseMs: -1 } }, 'pauseMs', 'consumerRate'],
    ['/api/experiments/run', { experimentId: 'event-loop', params: { extra: 0 } }, 'extra', 'none'],
    ['/api/experiments/run', { experimentId: 'event-loop', param: {} }, 'param', 'params'],
  ] as const)('names unknown fields for %s', async (path, body, field, accepted) => {
    const headers = { accept: 'application/problem+json' };
    const response = body ? await post(path, body, headers) : await fetch(base + path, { headers });
    expect(response.status).toBe(400);
    const problem = await response.json() as { detail: string };
    expect(problem.detail).toContain('"' + field + '"');
    expect(problem.detail).toContain(accepted);
  });

  it('rejects unexpected update fields before changing status', async () => {
    const response = await fetch(base + '/api/v1/orders/ord_000004', {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'PROCESSING', amount: 1 }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringMatching(/amount.*status/) });
  });

  it('preserves named non-numeric controls and rejects extra nested fields', async () => {
    const env = { currentHourUtc: 14, isCorporateVpn: true, clientIp: '10.0.1.20' };
    const experimentId = 'abac-authorization';
    expect((await post('/api/experiments/run', { experimentId, params: { env } })).status).toBe(200);
    const extra = await post('/api/experiments/run', { experimentId, params: { env: { ...env, hour: 2 } } });
    expect(extra.status).toBe(400);
    expect(await extra.json()).toMatchObject({ error: expect.stringContaining('"hour"') });
  });
});

describe('order lookup', () => {
  it('makes concurrent changes conditional on the same strong ETag and preserves the creation receipt', async () => {
    const headers = { 'Idempotency-Key': 'conditional-update' };
    const payload = { customerName: 'Kai' + '\u0001'.repeat(197), amount: 9 };
    const created = await post('/api/v1/orders', payload, headers);
    const receipt = await created.json() as { id: string };
    const url = base + '/api/v1/orders/' + receipt.id;
    const tag = (await fetch(url)).headers.get('etag')!;
    expect(tag).toMatch(/^"/);
    expect(tag).toBe(created.headers.get('etag'));
    const patch = (status: string, etag?: string) => fetch(url, {
      method: 'PATCH', body: JSON.stringify({ status }),
      headers: { 'content-type': 'application/json', accept: 'application/problem+json', ...(etag && { 'if-match': etag }) },
    });
    expect((await patch('PROCESSING')).status).toBe(428);
    expect((await patch('COMPLETED', tag)).status).toBe(409);
    expect((await patch('PROCESSING', 'W/' + tag)).status).toBe(412);
    const responses = await Promise.all([patch('PROCESSING', tag), patch('PROCESSING', tag)]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 412]);
    const latest = await fetch(url, { headers: { 'if-none-match': tag } });
    expect(latest.status).toBe(200);
    const current = latest.headers.get('etag')!;
    expect(current).toBe(responses.find(r => r.ok)!.headers.get('etag'));
    expect(current).not.toBe(tag);
    expect(current).toMatch(/^"/);
    expect(latest.headers.get('content-encoding')).toBeNull();
    expect((await patch('COMPLETED', current)).status).toBe(200);
    expect(await (await post('/api/v1/orders', payload, headers)).json()).toEqual(receipt);
    expect(await (await fetch(url)).json()).toMatchObject({ status: 'COMPLETED' });
  });

  it('reads one order and revalidates it with ETags', async () => {
    const response = await fetch(base + '/api/v1/orders/ord_000042');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 'ord_000042', orderNumber: 42 });
    expect(response.headers.get('cache-control')).toBe('private, no-cache, no-transform');
    const etag = response.headers.get('etag')!;
    expect((await fetch(base + '/api/v1/orders/ord_000042', { headers: { 'if-none-match': etag, 'cache-control': 'max-age=0' } })).status).toBe(304);
    expect((await fetch(base + '/api/v1/orders/ord_999999')).status).toBe(404);
    expect((await fetch(base + '/api/v1/orders/42')).status).toBe(400);
  });
});

describe('WebSocket limits', () => {
  it('closes a client that floods messages, then keeps serving others', async () => {
    const ws = new WebSocket(`${base.replace('http:', 'ws:')}/ws`);
    const welcome = once(ws, 'message');
    await once(ws, 'open');
    await welcome;
    const closed = new Promise<number>(resolve => ws.once('close', code => resolve(code)));
    for (let i = 0; i < 200; i++) ws.send('{}');
    expect(await closed).toBe(1008);
    const next = new WebSocket(`${base.replace('http:', 'ws:')}/ws`);
    const greeting = once(next, 'message');
    await once(next, 'open');
    expect(JSON.parse(String((await greeting)[0])).type).toBe('WELCOME');
    const done = once(next, 'close'); next.close(); await done;
  });
});

describe('operations features over HTTP', () => {
  it('compresses the artifact catalog and static bundles', async () => {
    const { request } = await import('node:http');
    const raw = (path: string) => new Promise<{ headers: Record<string, unknown>; bytes: number }>((resolve, reject) => {
      request(base + path, { headers: { 'accept-encoding': 'br, gzip' } }, res => {
        let bytes = 0;
        res.on('data', chunk => { bytes += chunk.length; });
        res.on('end', () => resolve({ headers: res.headers, bytes }));
      }).on('error', reject).end();
    });
    const catalog = await raw('/api/artifact-tools');
    expect(catalog.headers['content-encoding']).toBe('br');
    expect(catalog.bytes).toBeLessThan(60000);
    expect((await raw('/app.js')).headers['content-encoding']).toBe('br');
    const metrics = await raw('/metrics');
    expect(metrics.headers['content-encoding']).toBe('br');
  });

  it('lists filtered job summaries and rejects invalid pages', async () => {
    const path = '/api/experiments/jobs';
    const accepted = await post(path, { experimentId: 'snapshot-isolation' });
    expect(accepted.status).toBe(202);
    const response = await fetch(base + path + '?limit=1&experimentId=snapshot-isolation');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const { jobs } = await response.json() as { jobs: Array<{ id: string }> };
    expect(jobs).toHaveLength(1);
    expect(accepted.headers.get('location')).toBe(path + '/' + jobs[0].id);
    expect(jobs[0]).not.toHaveProperty('result');
    for (const query of ['limit=101', 'status=unknown', 'experimentId=missing', 'cursor=-1', 'extra=1']) {
      expect((await fetch(base + path + '?' + query)).status).toBe(400);
    }
  });

  it('queues a job, returns 202 with a Location, and serves the result there', async () => {
    const accepted = await post('/api/experiments/jobs', { experimentId: 'hedged-requests', params: { hedgeDelayMs: 40 } });
    expect(accepted.status).toBe(202);
    const location = accepted.headers.get('location')!;
    expect(location).toMatch(/^\/api\/experiments\/jobs\/[0-9a-f-]{36}$/);
    const { job } = await accepted.json() as { job: { status: string } };
    expect(['queued', 'running', 'succeeded']).toContain(job.status);
    let finished: any;
    for (let i = 0; i < 50 && !finished; i++) {
      const poll = await (await fetch(base + location)).json() as { job: any };
      if (poll.job.status === 'succeeded') finished = poll.job;
      else await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(finished).toMatchObject({ experimentId: 'hedged-requests', params: { hedgeDelayMs: 40 }, result: { experimentId: 'hedged-requests', data: expect.any(Object) } });
    expect((await fetch(base + '/api/experiments/jobs/00000000-0000-0000-0000-000000000000')).status).toBe(404);
    expect((await fetch(base + '/api/experiments/jobs/not-a-uuid')).status).toBe(404);
    expect((await post('/api/experiments/jobs', { experimentId: 'nope' })).status).toBe(404);
    expect((await post('/api/experiments/jobs', { experimentId: 'tcp-congestion', params: { lossRound: 99 } })).status).toBe(400);
  });

  it('replays job submissions by Idempotency-Key', async () => {
    const headers = { 'idempotency-key': 'job-key-1' };
    const first = await post('/api/experiments/jobs', { experimentId: 'cache-eviction', params: { cacheSize: 50 } }, headers);
    const second = await post('/api/experiments/jobs', { experimentId: 'cache-eviction', params: { cacheSize: 50 } }, headers);
    expect(second.headers.get('x-idempotent-replay')).toBe('true');
    expect(second.headers.get('location')).toBe(first.headers.get('location'));
    expect((await post('/api/experiments/jobs', { experimentId: 'cache-eviction', params: { cacheSize: 51 } }, headers)).status).toBe(422);
  });

  it('streams runs and job changes as Server-Sent Events', async () => {
    // The server flushes headers when subscribing. Posting before then can lose both events.
    const response = await fetch(base + '/api/experiments/events', { signal: AbortSignal.timeout(10000) });
    const reader = response.body!.getReader();
    let text = '';
    try {
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      expect(response.headers.has('content-encoding')).toBe(false);
      await post('/api/experiments/jobs', { experimentId: 'snapshot-isolation', params: { onCallDoctors: 4 } });
      const decoder = new TextDecoder();
      while (!text.includes('event: run\ndata: {"experimentId":"snapshot-isolation"') ||
             !/event: job\ndata: [^\n]*"experimentId":"snapshot-isolation"/.test(text) || !text.endsWith('\n\n')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    expect(text).toMatch(/event: job\ndata: \{[^\n]*"experimentId":"snapshot-isolation"[^\n]*"url":"\/api\/experiments\/jobs\//);
    expect(text).toMatch(/event: run\ndata: \{[^\n]*"experimentId":"snapshot-isolation"/);
  });

  it('tracks the availability SLO from live API traffic', async () => {
    await fetch(base + '/api/experiments');
    const response = await fetch(base + '/api/v1/slo');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const slo = await response.json() as any;
    expect(slo.objective).toBe(0.999);
    expect(slo.windows.map((w: any) => w.window)).toEqual(['5m', '30m', '1h', '6h']);
    expect(slo.windows[0].requests).toBeGreaterThan(0);
    expect(slo.alerts).toEqual({ fastBurn: false, slowBurn: false });
    expect(slo.tracing).toEqual({ endpoint: null });
    expect(await (await fetch(base + '/metrics')).text()).toContain('slo_burn_rate{window="5m"}');
  });
});
