/** Calls every operation in the OpenAPI document, and checks the answer against what it promises. */
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app-factory.js';
import { loadRuntimeConfig } from '../src/platform/config.js';

interface Media { schema: object }
interface Response { content?: Record<string, Media>; headers?: Record<string, { required?: boolean }> }
interface Document { paths: Record<string, Record<string, { responses: Record<string, Response> }>> }

const HISTORY = 7;
const app = createApp(loadRuntimeConfig({ NODE_ENV: 'test', RATE_LIMIT_ENABLED: 'false', EXPERIMENT_HISTORY_SIZE: String(HISTORY) }));
let server: Server;
let base: string;
let doc: Document;
let ajv: Ajv2020;

beforeAll(async () => {
  server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  doc = await (await fetch(base + '/api/openapi.json')).json() as Document;
  ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats.default(ajv);
  ajv.addSchema(doc, 'api');
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await app.shutdownCoordinator.triggerShutdown('MANUAL');
});

const pointer = (...parts: string[]) => parts.map(part => '/' + encodeURIComponent(part.replaceAll('~', '~0').replaceAll('/', '~1'))).join('');

/** Everything about this response that the document does not promise. */
async function differences(operation: string, response: globalThis.Response): Promise<string[]> {
  const [method, path] = operation.split(' ');
  const status = String(response.status);
  const promised = doc.paths[path]?.[method]?.responses[status];
  if (!promised) return [`${operation} answers ${status}, which is not described`];
  const found = Object.entries(promised.headers ?? {}).filter(([name, header]) => header.required && !response.headers.has(name)).map(([name]) => `${operation} ${status} has no ${name} header`);
  const type = response.headers.get('content-type')?.split(';')[0];
  if (!promised.content) return type ? [...found, `${operation} ${status} has a body, which is not described`] : found;
  if (!type || !promised.content[type]) return [...found, `${operation} ${status} has the type ${type}, which is not described`];
  const body: unknown = type.endsWith('json') ? await response.json() : type === 'text/event-stream' ? '' : await response.text();
  const validate = ajv.compile({ $ref: `api#${pointer('paths', path, method, 'responses', status, 'content', type, 'schema')}` });
  if (!validate(body)) found.push(...validate.errors!.slice(0, 5).map(error => `${operation} ${status} ${error.instancePath || '(body)'} ${error.message} ${JSON.stringify(error.params)}`));
  return found;
}

const json = { 'Content-Type': 'application/json' };
const problem = { ...json, Accept: 'application/problem+json' };
const send = (path: string, body: unknown, headers: Record<string, string> = json, method = 'POST') => fetch(base + path, { method, headers, body: JSON.stringify(body) });
const get = (path: string, headers: Record<string, string> = {}) => fetch(base + path, { headers });
// Without this, fetch adds `Cache-Control: no-cache` to a conditional request, and no server may answer 304.
const conditional = { 'Cache-Control': 'max-age=0' };
const order = { customerName: 'Ada', amountMinor: 1250, currency: 'EUR' };
const run = { experimentId: 'tcp-congestion' };
const created = async () => (await (await send('/api/v1/orders', order)).json() as { id: string }).id;
const job = async () => (await (await send('/api/experiments/jobs', run)).json() as { job: { id: string } }).job.id;
const step = { id: 'bandwidth-delay-product' };
type Case = readonly [status: number, request: () => Promise<globalThis.Response>];

/** One request for each outcome that a client can cause. A new operation needs an entry here. */
const CASES: Record<string, Case[]> = {
  'get /api/v1/health': [[200, () => get('/api/v1/health')]],
  'get /api/v1/ready': [[200, () => get('/api/v1/ready')]],
  'get /api/v1/slo': [[200, () => get('/api/v1/slo')]],
  'get /metrics': [[200, () => get('/metrics')]],
  'get /.well-known/security.txt': [[200, () => get('/.well-known/security.txt')]],
  'post /api/csp-reports': [
    [204, () => send('/api/csp-reports', { 'csp-report': { 'effective-directive': 'img-src' } }, { 'Content-Type': 'application/csp-report' })],
    [400, () => send('/api/csp-reports', {}, { 'Content-Type': 'application/csp-report' })],
  ],
  'get /api/openapi.json': [[200, () => get('/api/openapi.json')]],
  'get /api/telemetry/trace': [[200, () => get('/api/telemetry/trace')]],
  'get /problems': [[200, () => get('/problems')], [200, () => get('/problems', { Accept: 'text/html' })]],
  'get /problems/{type}': [[200, () => get('/problems/not-found')], [200, () => get('/problems/not-found', { Accept: 'text/html' })], [404, () => get('/problems/nothing')]],
  'get /api/v1/orders': [
    [200, () => get('/api/v1/orders?limit=3&offset=2&status=PENDING')], [200, () => get('/api/v1/orders?limit=3&cursor=')],
    [400, () => get('/api/v1/orders?limit=0')], [400, () => get('/api/v1/orders?limit=0', problem)],
  ],
  'post /api/v1/orders': [
    [201, () => send('/api/v1/orders', order, { ...json, 'Idempotency-Key': 'contract' })], [201, () => send('/api/v1/orders', order, { ...json, 'Idempotency-Key': 'contract' })],
    [422, () => send('/api/v1/orders', { ...order, amountMinor: 1 }, { ...json, 'Idempotency-Key': 'contract' })],
    [400, () => send('/api/v1/orders', { ...order, extra: 1 })],
  ],
  'get /api/v1/orders/{id}': [
    [200, () => get('/api/v1/orders/ord_000001')], [404, () => get('/api/v1/orders/ord_999999')], [400, () => get('/api/v1/orders/x')],
    [304, async () => get('/api/v1/orders/ord_000001', { ...conditional, 'If-None-Match': (await get('/api/v1/orders/ord_000001')).headers.get('etag')! })],
  ],
  'patch /api/v1/orders/{id}': [
    [200, async () => { const id = await created(); return send(`/api/v1/orders/${id}`, { status: 'PROCESSING' }, { ...json, 'If-Match': (await get(`/api/v1/orders/${id}`)).headers.get('etag')! }, 'PATCH'); }],
    [412, async () => send(`/api/v1/orders/${await created()}`, { status: 'PROCESSING' }, { ...json, 'If-Match': '"stale"' }, 'PATCH')],
    [428, async () => send(`/api/v1/orders/${await created()}`, { status: 'PROCESSING' }, json, 'PATCH')],
  ],
  'get /api/experiments': [[200, () => get('/api/experiments')]],
  'get /api/experiments/controls': [[200, () => get('/api/experiments/controls')]],
  'post /api/experiments/run': [
    [200, () => send('/api/experiments/run', run)], [200, () => send('/api/experiments/run', { experimentId: 'eventual-consistency' })],
    [400, () => send('/api/experiments/run', { ...run, params: { lossRound: -1 } }, problem)], [404, () => send('/api/experiments/run', { experimentId: 'nothing' })],
  ],
  'post /api/experiments/sweeps': [
    [200, () => send('/api/experiments/sweeps', { ...run, control: 'lossRound', start: 2, end: 4, step: 1 })],
    [400, () => send('/api/experiments/sweeps', { ...run, control: 'lossRound', start: 2, end: 4, step: 0 })],
  ],
  'get /api/experiments/{id}/result': [
    [200, () => get('/api/experiments/tcp-congestion/result?lossRound=4')], [404, () => get('/api/experiments/nothing/result')], [405, () => get('/api/experiments/event-loop/result')],
    [304, async () => get('/api/experiments/tcp-congestion/result', { ...conditional, 'If-None-Match': (await get('/api/experiments/tcp-congestion/result')).headers.get('etag')! })],
  ],
  'get /api/experiments/history': [[200, () => get(`/api/experiments/history?limit=${HISTORY}`)]],
  'post /api/experiments/jobs': [[202, () => send('/api/experiments/jobs', run)], [404, () => send('/api/experiments/jobs', { experimentId: 'nothing' })]],
  'get /api/experiments/jobs': [[200, () => get('/api/experiments/jobs?limit=2')], [400, () => get('/api/experiments/jobs?status=lost')]],
  'get /api/experiments/jobs/{id}': [
    [200, async () => { const id = await job(); await expect.poll(async () => (await (await get(`/api/experiments/jobs/${id}`)).json() as { job: { status: string } }).job.status).toBe('succeeded'); return get(`/api/experiments/jobs/${id}`); }],
    [404, () => get('/api/experiments/jobs/x')],
  ],
  'delete /api/experiments/jobs/{id}': [
    [200, async () => {
      // More slow jobs than slots, so the last one waits and can be cancelled.
      const ids = await Promise.all([1, 2, 3, 4].map(async () => (await (await send('/api/experiments/jobs', { experimentId: 'locking-benchmark', params: { concurrency: 100 } })).json() as { job: { id: string } }).job.id));
      return fetch(`${base}/api/experiments/jobs/${ids.at(-1)}`, { method: 'DELETE' });
    }],
    [404, () => fetch(`${base}/api/experiments/jobs/x`, { method: 'DELETE' })],
  ],
  'get /api/experiments/events': [[200, async () => { const stop = new AbortController(); const response = await fetch(base + '/api/experiments/events', { signal: stop.signal }); stop.abort(); return response; }]],
  'get /api/workbench': [[200, () => get('/api/workbench')]],
  'post /api/workbench/{id}': [[200, () => send('/api/workbench/bandwidth-delay-product', { rtt: 10 })], [400, () => send('/api/workbench/bandwidth-delay-product', { nothing: 1 })], [404, () => send('/api/workbench/nothing', {})]],
  'post /api/workbench/chain': [[200, () => send('/api/workbench/chain', { steps: [step, step] })], [400, () => send('/api/workbench/chain', { steps: [] })]],
  'post /api/workbench/{id}/compare': [
    [200, () => send('/api/workbench/bandwidth-delay-product/compare', { inputs: {}, field: 'rtt', values: [10, 20] })],
    [200, () => send('/api/workbench/bandwidth-delay-product/compare', { inputs: {}, field: 'rtt', range: { from: 1, to: 9, points: 3 } })],
    [400, () => send('/api/workbench/bandwidth-delay-product/compare', { inputs: {}, field: 'rtt' })],
  ],
  'get /api/playground': [[200, () => get('/api/playground')]],
  'post /api/playground/{id}/replay': [
    [200, () => send('/api/playground/work-queue/replay', { commands: [{ action: 'enqueue' }] })], [400, () => send('/api/playground/work-queue/replay', { commands: [{ action: 'x' }] })], [404, () => send('/api/playground/nothing/replay', {})],
  ],
  'post /api/playground/{id}/challenge': [
    [200, async () => { const { labs } = await (await get('/api/playground')).json() as { labs: { id: string; challenge: { start: object[] } }[] }; return send('/api/playground/work-queue/challenge', { commands: labs.find(lab => lab.id === 'work-queue')!.challenge.start }); }],
    [400, () => send('/api/playground/work-queue/challenge', { commands: [] })],
  ],
  'get /api/artifact-tools': [[200, () => get('/api/artifact-tools')]],
};

describe('OpenAPI contract', () => {
  it('describes exactly the routes that the server registers', () => {
    const described = Object.entries(doc.paths).flatMap(([path, methods]) => Object.keys(methods).map(method => `${method} ${path}`)).sort();
    expect(described).toEqual([...new Set(app.declaredRoutes.map(({ method, path }) => `${method} ${path.replace(/:(\w+)/g, '{$1}')}`))].sort());
    expect(described).toEqual(Object.keys(CASES).sort());
  });

  it.each(Object.entries(CASES))('%s answers as described', async (operation, cases) => {
    for (const [status, request] of cases) {
      const response = await request();
      expect(response.status).toBe(status);
      expect(await differences(operation, response)).toEqual([]);
    }
  });

  it('gives every JSON response a real schema', () => {
    const vague = Object.entries(doc.paths).flatMap(([path, methods]) => Object.entries(methods).flatMap(([method, { responses }]) => Object.entries(responses)
      .filter(([, response]) => { const schema = response.content?.['application/json']?.schema; return schema && !('$ref' in schema) && !('items' in schema); }).map(([status]) => `${method} ${path} ${status}`)));
    expect(vague).toEqual([]);
  });

  it('states the configured history limit', async () => {
    const { parameters } = doc.paths['/api/experiments/history'].get as unknown as { parameters: { schema: object }[] };
    expect(parameters[0].schema).toEqual({ type: 'integer', minimum: 1, maximum: HISTORY, default: HISTORY });
    expect((await get(`/api/experiments/history?limit=${HISTORY + 1}`)).status).toBe(400);
  });

  it('notices a renamed, a missing and an added field, and an undescribed status', async () => {
    const answer = (body: object, status = 200) => differences('get /api/experiments/controls', Response.json(body, { status }));
    const bounds = { type: 'integer', min: 1, max: 2 };
    expect(await answer({ params: { a: bounds } })).toEqual([]);
    expect((await answer({ parameters: { a: bounds } })).join()).toMatch(/params.*parameters/);
    expect(await answer({ params: { a: { type: 'integer', min: 1 } } })).toHaveLength(1);
    expect(await answer({ params: { a: { ...bounds, step: 1 } } })).toHaveLength(1);
    expect(await answer({}, 418)).toEqual(['get /api/experiments/controls answers 418, which is not described']);
  });
});
