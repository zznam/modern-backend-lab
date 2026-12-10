import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';

// The server reads its configuration when it is imported, so the collector URL is set first.
let collector: Server;
const batches: any[] = [];
let base: string;
let shutdown: typeof import('../src/04-devops-reliability/resilience/graceful-shutdown.js');

beforeAll(async () => {
  collector = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => { batches.push({ path: req.url, type: req.headers['content-type'], body: JSON.parse(body) }); res.end('{}'); });
  });
  collector.listen(0, '127.0.0.1');
  await once(collector, 'listening');
  const address = collector.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', `http://127.0.0.1:${address.port}`);
  vi.stubEnv('OTEL_SERVICE_NAME', 'lab-under-test');
  const { server, startServer } = await import('../src/server.js');
  shutdown = await import('../src/04-devops-reliability/resilience/graceful-shutdown.js');
  await startServer(0);
  const listening = server.address();
  if (!listening || typeof listening === 'string') throw new Error('no address');
  base = `http://127.0.0.1:${listening.port}`;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise(resolve => collector.close(resolve));
});

it('exports server and experiment spans that continue the caller trace', async () => {
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const response = await fetch(base + '/api/experiments/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json', traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
    body: JSON.stringify({ experimentId: 'tcp-congestion', params: { lossRound: 4 } }),
  });
  expect(response.status).toBe(200);
  await fetch(base + '/api/v1/orders/ord_000001');
  // Shutdown flushes the queue before the process would exit.
  expect((await shutdown.globalShutdownCoordinator.triggerShutdown('MANUAL')).executedHooks).toContain('Trace export flush');

  expect(batches.length).toBeGreaterThan(0);
  expect(batches.every(batch => batch.path === '/v1/traces' && batch.type === 'application/json')).toBe(true);
  const resource = batches[0].body.resourceSpans[0].resource.attributes;
  expect(resource).toContainEqual({ key: 'service.name', value: { stringValue: 'lab-under-test' } });
  const spans = batches.flatMap(batch => batch.body.resourceSpans[0].scopeSpans[0].spans);
  const server = spans.find(span => span.name === 'POST /api/experiments/run');
  const experiment = spans.find(span => span.name === 'experiment tcp-congestion');
  expect(server).toMatchObject({ traceId, parentSpanId: '00f067aa0ba902b7', kind: 2 });
  expect(server.attributes).toContainEqual({ key: 'http.response.status_code', value: { intValue: '200' } });
  expect(server.attributes).toContainEqual({ key: 'http.route', value: { stringValue: '/api/experiments/run' } });
  expect(response.headers.get('traceparent')).toBe(`00-${traceId}-${server.spanId}-01`);
  expect(experiment).toMatchObject({ traceId, parentSpanId: server.spanId, kind: 1, status: { code: 1 } });
  expect(experiment.attributes).toContainEqual({ key: 'experiment.cache', value: { stringValue: 'MISS' } });
  expect(spans.find(span => span.name === 'GET /api/v1/orders/:id')).toBeDefined();
  expect(BigInt(server.endTimeUnixNano)).toBeGreaterThan(BigInt(server.startTimeUnixNano));
});
