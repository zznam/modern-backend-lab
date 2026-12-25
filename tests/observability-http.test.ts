import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import pino from 'pino';
import { CachingEngineLab } from '../src/03-architecture-distributed/caching-strategies/caching-engine.js';
import { baseLogger, ContextLogger, traceStorage } from '../src/04-devops-reliability/observability/logger.js';
import { httpRequestDurationSeconds } from '../src/04-devops-reliability/observability/metrics.js';
import { globalShutdownCoordinator } from '../src/04-devops-reliability/resilience/graceful-shutdown.js';
import { server, startServer } from '../src/server.js';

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

/** Collects the log lines written while `work` runs. */
async function logged(work: () => unknown): Promise<Record<string, unknown>[]> {
  const stream = (baseLogger as unknown as Record<symbol, { write: (line: string) => unknown }>)[pino.symbols.streamSym];
  const write = vi.spyOn(stream, 'write').mockImplementation(() => true);
  try {
    await work();
    return write.mock.calls.map(([line]) => JSON.parse(line));
  } finally {
    write.mockRestore();
  }
}

it('puts the trace ID on the log lines of a failing experiment when the caller names its own correlation ID', async () => {
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const failure = vi.spyOn(CachingEngineLab.prototype, 'simulateStampedeWithoutMutex').mockRejectedValue(new Error('Planned failure'));
  try {
    let traceparent: string | null = null;
    const lines = await logged(async () => {
      const response = await fetch(`${base}/api/experiments/run`, {
        method: 'POST', body: JSON.stringify({ experimentId: 'cache-stampede' }),
        headers: { 'content-type': 'application/json', 'x-correlation-id': 'order-42', traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
      });
      expect(response.status).toBe(500);
      traceparent = response.headers.get('traceparent');
      await response.arrayBuffer();
    });
    const failed = lines.filter(line => line.level === 'error');
    expect(failed.length).toBeGreaterThan(0);
    // The span ID on the log line is the server span announced to the caller.
    for (const line of failed) expect(line).toMatchObject({ correlationId: 'order-42', traceId, spanId: traceparent!.split('-')[2] });
  } finally {
    failure.mockRestore();
  }
});

it('adds request IDs to direct logger calls and nothing outside a request', async () => {
  const [inside, direct, outside] = await logged(() => {
    traceStorage.run({ correlationId: 'c', traceId: 't', spanId: 's' }, () => {
      ContextLogger.info('through the wrapper');
      baseLogger.info({ traceId: 'explicit' }, 'direct');
    });
    ContextLogger.info('startup');
  });
  expect(inside).toMatchObject({ correlationId: 'c', traceId: 't', spanId: 's' });
  expect(direct).toMatchObject({ correlationId: 'c', traceId: 'explicit' });
  expect(outside).not.toHaveProperty('traceId');
});

it('leaves event streams out of the latency histogram', async () => {
  const samples = async (route: string) => (await httpRequestDurationSeconds.get()).values
    .find(value => value.metricName?.endsWith('_count') && value.labels.route === route)?.value ?? 0;
  const controller = new AbortController();
  const stream = await fetch(`${base}/api/experiments/events`, { signal: controller.signal });
  expect(stream.headers.get('content-type')).toContain('text/event-stream');
  controller.abort();
  const metrics = async () => (await fetch(`${base}/metrics`)).text();
  await expect.poll(metrics).toMatch(/http_requests_total\{[^}]*route="\/api\/experiments\/events"/);
  expect(await samples('/api/experiments/events')).toBe(0);
  await (await fetch(`${base}/api/experiments`)).arrayBuffer();
  await expect.poll(() => samples('/api/experiments')).toBe(1);
});

it('places a 12-second request between 10 and 15 seconds, and reports no pool without a database', async () => {
  httpRequestDurationSeconds.observe({ labels: { method: 'GET', route: '/slow-test' }, value: 12 });
  const text = await (await fetch(`${base}/metrics`)).text();
  const bucket = (le: number) => Number(text.match(new RegExp(`duration_seconds_bucket\\{le="${le}",method="GET",route="/slow-test"\\} (\\d+)`))?.[1]);
  expect([bucket(10), bucket(15), bucket(30)]).toEqual([0, 1, 1]);
  if (!process.env.DATABASE_URL) expect(text).not.toMatch(/^db_pool_connections\{/m);
});

it('negotiates trace exemplars without altering simultaneous or subsequent Prometheus scrapes', async () => {
  const traceId = 'abc123abc123abc123abc123abc123ab';
  const res = await fetch(base + '/api/v1/health', {
    headers: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
  });
  await res.arrayBuffer();
  const scrape = async (accept: string) => {
    const response = await fetch(base + '/metrics', { headers: { accept } });
    expect(response.headers.get('vary')).toMatch(/accept/i);
    return { type: response.headers.get('content-type'), text: await response.text() };
  };
  const [open, plain] = await Promise.all([scrape('application/openmetrics-text'), scrape('*/*')]);
  expect(open.type).toMatch(/^application\/openmetrics-text/);
  expect(open.text).toContain(` # {trace_id="${traceId}"}`);
  expect(open.text).toMatch(/# EOF\n$/);
  expect(open.text).not.toContain('_total_total');
  for (const result of [plain, await scrape('text/plain, application/openmetrics-text;q=0')]) {
    expect(result.type).toMatch(/^text\/plain/);
    expect(result.text).toContain('# TYPE http_requests_total counter');
    expect(result.text).not.toContain('trace_id=');
    expect(result.text).not.toContain('# EOF');
  }
});

it('excludes experiment execution from the latency objective but counts it for availability', async () => {
  const snapshot = async () => (await (await fetch(base + '/api/v1/slo')).json()) as {
    observedSince: string;
    windows: { requests: number }[];
    latency: { targetMs: number; windows: { requests: number }[] };
  };
  const before = await snapshot();
  const run = await fetch(base + '/api/experiments/run', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ experimentId: 'snapshot-isolation' }),
  });
  expect(run.status).toBe(200);
  await run.arrayBuffer();
  const after = await snapshot();
  expect(after.observedSince).toBe(before.observedSince);
  expect(after.latency.targetMs).toBe(300);
  // Only the first SLO read contributes to latency. Availability includes both calls.
  expect(after.latency.windows[3].requests - before.latency.windows[3].requests).toBe(1);
  expect(after.windows[3].requests - before.windows[3].requests).toBe(2);
});
