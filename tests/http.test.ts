import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { topicIds } from './support/curriculum.js';
import { injected, makeHostile } from './support/hostile.js';
// @ts-expect-error The browser modules are plain JavaScript.
import { renderResult } from '../public/renderers/index.js';
import { server, startServer } from '../src/server.js';
import { globalShutdownCoordinator } from '../src/04-devops-reliability/resilience/graceful-shutdown.js';
import { CachingEngineLab } from '../src/03-architecture-distributed/caching-strategies/caching-engine.js';
import { runReplicationLab } from '../src/05-advanced-systems/replication-quorums.js';
import { runAntiEntropyLab } from '../src/05-advanced-systems/merkle-anti-entropy.js';
import { runTcpCongestionLab } from '../src/05-advanced-systems/tcp-congestion.js';
import { runHedgedRequestsLab } from '../src/05-advanced-systems/hedged-requests.js';
import { runPoolQueueingLab } from '../src/05-advanced-systems/pool-queueing.js';
import { runCacheEvictionLab } from '../src/05-advanced-systems/cache-eviction.js';
import { runWalDurabilityLab } from '../src/05-advanced-systems/wal-durability.js';
import { runLsmLab } from '../src/05-advanced-systems/lsm-compaction.js';
import { runTwoPhaseCommitLab } from '../src/05-advanced-systems/two-phase-commit.js';
import { runStreamWatermarkLab } from '../src/05-advanced-systems/stream-watermarks.js';

let base: string;
beforeAll(async () => {
  await startServer(0);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing HTTP address');
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => {
  const result = await globalShutdownCoordinator.triggerShutdown('MANUAL');
  expect(result.success).toBe(true);
});

function post(path: string, body: unknown, headers = {}) {
  return fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

it('publishes artifact discovery metadata with directly usable tool IDs and examples', async () => {
  const response = await fetch(base + '/api/artifact-tools');
  expect(response.status).toBe(200);
  const { tools } = await response.json() as { tools: { id: string; example: string }[] };
  expect(tools).toHaveLength(213);
  expect(tools.find(tool => tool.id === 'json-pointer-read')).toMatchObject({
    group: 'Structured records', sourceLimit: 32768, format: 'json', example: expect.any(String), parameter: { label: expect.any(String) },
  });
  for (const [id, group, sourceLimit] of [
    ['kube-service-routes', 'Kubernetes manifests', 524288],
    ['lockfile-dependency-locations', 'npm lockfiles', 524288],
    ['build-graph-critical-path', 'Build graphs', 32768],
    ['pg-plan-loop-work', 'PostgreSQL query plans', 524288],
    ['har-concurrency', 'HTTP archives', 524288],
    ['lcov-summary', 'LCOV coverage', 524288],
  ]) expect(tools.find(tool => tool.id === id)).toMatchObject({ group, sourceLimit, example: expect.any(String) });
});

it.each([
  { catalog: '/api/playground', missing: '/api/playground/unknown/replay', detail: 'Unknown simulator' },
  { catalog: '/api/workbench', missing: '/api/workbench/unknown', detail: 'Unknown calculator' },
  { catalog: '/api/workbench', missing: '/api/workbench/unknown/compare', detail: 'Unknown calculator' },
])('caches $catalog and reports an unknown ID in both error formats at $missing', async ({ catalog, missing, detail }) => {
  expect((await fetch(base + catalog)).headers.get('cache-control')).toBe('public, max-age=300');
  const plain = await post(missing, {});
  expect(plain.status).toBe(404);
  expect(await plain.json()).toEqual({ error: detail });
  const problem = await post(missing, {}, { accept: 'application/problem+json' });
  expect(problem.status).toBe(404);
  expect(problem.headers.get('content-type')).toContain('application/problem+json');
  expect(await problem.json()).toMatchObject({ type: '/problems/not-found', status: 404, detail, instance: missing });
});

describe('Systems playground HTTP contract', () => {
  it('publishes 243 distinct operations and replays every guided example', async () => {
    type Entry = { id: string; initialState: unknown; actions: { id: string }[]; example: { action: string }[] };
    const catalog = await fetch(base + '/api/playground');
    const { labs, maxSteps } = await catalog.json() as { labs: Entry[]; maxSteps: number };
    expect(maxSteps).toBe(60);
    expect(labs).toHaveLength(27);
    const ids = labs.flatMap(lab => lab.actions.map(action => lab.id + '/' + action.id));
    expect(new Set(ids).size).toBe(243);
    for (const lab of labs) {
      expect(lab.actions).toHaveLength(9);
      expect(lab.example.length).toBeGreaterThan(1);
      const path = '/api/playground/' + lab.id + '/replay';
      const empty = await post(path, { commands: [] });
      expect(await empty.json()).toEqual({ steps: [], state: lab.initialState });
      const run = await post(path, { commands: lab.example });
      expect(run.status, lab.id).toBe(200);
      const result = await run.json() as { steps: { action: string; observation: string; state: unknown }[]; state: unknown };
      expect(result.steps.map(step => step.action)).toEqual(lab.example.map(step => step.action));
      expect(result.steps.every(step => step.observation.length > 0)).toBe(true);
      expect(result.state).toEqual(result.steps.at(-1)?.state);
    }
  });

  it('bounds replay histories and validates operation inputs before applying each step', async () => {
    const path = '/api/playground/work-queue/replay';
    const enqueue = { action: 'enqueue' };
    for (const body of [null, {}, { commands: {} }, { commands: [], state: {} }, { commands: Array(61).fill(enqueue) },
      ...[null, {}, { action: 'missing' }, { ...enqueue, args: [] }, { ...enqueue, args: { job: ' ' } },
        { ...enqueue, args: { job: 'x'.repeat(65) } }, { ...enqueue, args: { priority: 2.2 } },
        { ...enqueue, args: { priority: 50 } }, { ...enqueue, args: { extra: true } }].map(cmd => ({ commands: [cmd] })),
    ]) expect((await post(path, body)).status).toBe(400);
    const invalid = await post(path, { commands: [enqueue, enqueue] });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: expect.stringContaining('Step 2') });
    const valid = await post(path, { commands: [enqueue, { action: 'lease' }] });
    const result = await valid.json() as { steps: { state: { jobs: { status: string }[] } }[] };
    expect(result.steps.map(step => step.state.jobs[0].status)).toEqual(['ready', 'leased']);
    expect((await post('/api/playground/unknown/replay', { commands: [] })).status).toBe(404);
  });
});

describe('Engineering workbench HTTP contract', () => {
  type Field = { key: string; label: string; unit: string; default: number; min: number; max: number; integer?: boolean };
  type Entry = { id: string; name: string; domain: string; group: string; description: string; assumption: string;
    inputs: Field[]; output: { label: string; unit: string } };
  let catalog: Entry[];

  beforeAll(async () => {
    const response = await fetch(`${base}/api/workbench`);
    expect(response.status).toBe(200);
    ({ calculators: catalog } = await response.json() as { calculators: Entry[] });
  });

  it('discovers and executes every published calculator with its example inputs', async () => {
    expect(catalog).toHaveLength(160);
    for (const domain of ['Messaging systems', 'Search engineering', 'Media delivery']) {
      expect(catalog.filter(tool => tool.domain === domain), domain).toHaveLength(18);
    }
    expect(new Set(catalog.map(c => c.id)).size).toBe(catalog.length);
    expect(new Set(catalog.map(c => c.name)).size).toBe(catalog.length);
    for (const tool of catalog) {
      expect(tool.id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect([tool.domain, tool.group, tool.description, tool.assumption, tool.output.label].every(Boolean)).toBe(true);
      expect(tool.inputs.length).toBeGreaterThan(0);
      expect(new Set(tool.inputs.map(f => f.key)).size).toBe(tool.inputs.length);
      const response = await post('/api/workbench/' + tool.id, {});
      expect(response.status, tool.id).toBe(200);
      const result = await response.json() as { value: number };
      expect(result).toMatchObject({ id: tool.id, ...tool.output,
        inputs: Object.fromEntries(tool.inputs.map(f => [f.key, f.default])) });
      expect(Number.isFinite(result.value)).toBe(true);
    }
  });

  it('compares inputs with the same model, bounds and units as individual calculations', async () => {
    const path = '/api/workbench/bandwidth-delay-product/compare';
    const body = { inputs: { rate: 1000, rtt: 40 }, field: 'rtt', values: [40, 0, 80] };
    const response = await post(path, body);
    expect(await response.json()).toMatchObject({ reference: 5000000, unit: 'bytes', rows: [
      { input: 40, value: 5000000, delta: 0 }, { input: 0, value: 0, delta: -5000000 },
      { input: 80, value: 10000000, delta: 5000000 },
    ] });
    for (const patch of [{ values: [1] }, { values: Array(13).fill(1) }, { field: 'other' },
      { values: [1, null] }, { values: [1, -1] }, { extra: 1 }, { inputs: { rate: -1 } }]) {
      expect((await post(path, { ...body, ...patch })).status).toBe(400);
    }
    const invalid = await post('/api/workbench/partition-remap/compare', { inputs: {}, field: 'before', values: [3, 4.5] });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: expect.stringContaining('Value 2') });
  });

  it('sweeps a range with the same results as single calculations', async () => {
    for (const [id, field, range] of [
      ['bandwidth-delay-product', 'rtt', { from: 0, to: 80, points: 100 }],
      ['btree-lookup-height', 'fanout', { from: 2, to: 9, points: 40 }],
    ] as const) {
      const path = `/api/workbench/${id}`;
      const { rows, reference } = await (await post(path + '/compare', { inputs: {}, field, range })).json() as
        { reference: number; rows: { input: number; value: number; delta: number }[] };
      expect(rows[0].input).toBe(range.from);
      expect(rows.at(-1)!.input).toBe(range.to);
      expect(rows).toHaveLength(field === 'rtt' ? 100 : 8); // whole numbers from 2 to 9, without repeats
      for (const row of rows) {
        const single = await (await post(path, { [field]: row.input })).json() as { value: number };
        expect(row).toEqual({ input: row.input, value: single.value, delta: single.value - reference });
      }
    }
  });

  it('marks range points that have no finite result and rejects an invalid range', async () => {
    let found = 0;
    for (const tool of catalog) for (const input of tool.inputs) {
      const response = await post(`/api/workbench/${tool.id}/compare`, { inputs: {}, field: input.key, range: { from: input.min, to: input.max, points: 3 } });
      expect(response.status, `${tool.id} ${input.key}`).toBe(200);
      for (const row of (await response.json() as { rows: { input: number; value: number | null; delta: number | null }[] }).rows) {
        if (row.value !== null) continue;
        found++;
        expect(row.delta).toBeNull();
        expect((await post('/api/workbench/' + tool.id, { [input.key]: row.input })).status).toBe(400);
      }
    }
    expect(found).toBeGreaterThan(0);
    const body = { inputs: {}, field: 'rtt', range: { from: 0, to: 80, points: 10 } };
    for (const range of [{ ...body.range, points: 101 }, { ...body.range, points: 1 }, { ...body.range, from: 80 }, { ...body.range, from: -1 },
      { ...body.range, to: null }, { ...body.range, step: 1 }, 'all']) {
      expect((await post('/api/workbench/bandwidth-delay-product/compare', { ...body, range })).status).toBe(400);
    }
    expect((await post('/api/workbench/bandwidth-delay-product/compare', { ...body, values: [1, 2] })).status).toBe(400);
  });

  it('chains request rate, storage growth and restore time', async () => {
    type Chain = { steps: { value: number; inputs: Record<string, number> }[] };
    const run = async (clients: number) => (await (await post('/api/workbench/chain', { steps: [
      { id: 'closed-loop-throughput', inputs: { clients } },
      { id: 'request-storage-growth', from: { rate: 0 } },
      { id: 'database-restore-time', inputs: { log: 0 }, from: { base: 1 } },
    ] })).json() as Chain).steps;
    const steps = await run(200);
    // 200 clients / 200 ms = 1,000 requests/s; 20% store 600 B for 90 days; restored at 200 MiB/s.
    const stored = 1000 * 0.2 * 600 * 90 * 86400 / 1024 ** 3;
    expect(steps[0].value).toBeCloseTo(1000, 9);
    expect(steps[1].value).toBeCloseTo(stored, 6);
    expect(steps[2].value).toBeCloseTo(stored * 1024 / 200 / 60, 6);
    expect(steps[2].inputs.base).toBe(steps[1].value);
    expect((await run(400))[2].value).toBeCloseTo(steps[2].value * 2, 6);
  });

  it('refuses cycles, unit mismatches and invalid steps, naming the step', async () => {
    const rate = { id: 'closed-loop-throughput' };
    const storage = { id: 'request-storage-growth', from: { rate: 0 } };
    for (const [steps, message] of [
      [[{ ...storage, from: { rate: 1 } }, rate], 'Step 1: .*cycle'],
      [[rate, { ...storage, from: { rate: 1 } }], 'Step 2: .*cycle'],
      [[rate, { id: 'database-restore-time', from: { base: 0 } }], 'Step 2: .*needs GiB, but step 1 gives requests/s'],
      [[rate, { ...storage, from: { rate: 5 } }], 'Step 2: .*does not exist'],
      [[rate, { ...storage, from: { nothing: 0 } }], 'Step 2: Unknown input'],
      [[{ id: 'missing' }], 'Step 1: Unknown calculator'],
      [[{ ...rate, inputs: { clients: -1 } }], 'Step 1: '],
      [[], '1 to 8'], [Array(9).fill(rate), '1 to 8'],
    ] as const) {
      const response = await post('/api/workbench/chain', { steps });
      expect(response.status, message).toBe(400);
      expect((await response.json() as { error: string }).error).toMatch(new RegExp(message));
    }
    expect((await post('/api/workbench/chain', { steps: Array(8).fill(rate) })).status).toBe(200);
  });

  it('rejects out-of-range, fractional integer, mistyped, and unknown inputs', async () => {
    const tool = catalog.find(c => c.inputs.some(f => f.integer))!;
    const field = tool.inputs.find(f => f.integer)!;
    const path = '/api/workbench/' + tool.id;
    for (const body of [
      [], { [field.key]: null }, { [field.key]: '1' }, { [field.key]: field.min - 1 },
      { [field.key]: field.max + 1 }, { [field.key]: field.min + 0.5 }, { unrelated: 0 },
    ]) {
      expect((await post(path, body)).status).toBe(400);
    }
    expect((await post('/api/workbench/unknown-id', {})).status).toBe(404);
  });

  it.each([
    ['partition-remap', { before: 6, after: 9 }, 100 * 2 / 3],
    ['search-rrf', { lexicalRank: 1, vectorRank: 2, constant: 1 }, 5 / 6],
    ['media-yuv420-frame', { width: 5, height: 3, sampleBytes: 2 }, 54],
  ] as const)('runs the %s worksheet with user-supplied inputs', async (id, inputs, expected) => {
    const response = await post('/api/workbench/' + id, inputs);
    expect(response.status).toBe(200);
    const result = await response.json() as { value: number };
    expect(result).toMatchObject({ id, inputs });
    expect(result.value).toBeCloseTo(expected, 10);
  });

  it('explains a skipped drop-frame label and accepts the next valid frame', async () => {
    const path = '/api/workbench/media-drop-frame-index';
    const invalid = await post(path, { hours: 0, minutes: 1, seconds: 0, frames: 0 });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: expect.stringContaining('skipped') });
    const valid = await post(path, { hours: 0, minutes: 1, seconds: 0, frames: 2 });
    expect(await valid.json()).toMatchObject({ value: 1800, unit: 'frames' });
  });
});

describe('Experiment control discovery', () => {
  it('publishes exactly the bounds the run endpoint enforces', async () => {
    const response = await fetch(`${base}/api/experiments/controls`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('max-age=300');
    const { params } = await response.json() as { params: Record<string, { type: string; min: number; max: number }> };
    expect(params.readQuorum).toEqual({ type: 'integer', min: 1, max: 3 });
    expect(params.treeDepth).toEqual({ type: 'integer', min: 1, max: 4 });
    for (const [name, { min, max }] of Object.entries({ divergentKeys: params.divergentKeys, memtableLimit: params.memtableLimit })) {
      const experimentId = name === 'divergentKeys' ? 'merkle-anti-entropy' : 'lsm-compaction';
      expect((await post('/api/experiments/run', { experimentId, params: { [name]: max } })).status).toBe(200);
      expect((await post('/api/experiments/run', { experimentId, params: { [name]: max + 1 } })).status).toBe(400);
      expect((await post('/api/experiments/run', { experimentId, params: { [name]: min - 1 } })).status).toBe(400);
    }
  });
});

describe('Dashboard → HTTP → labs', () => {
  const ids = topicIds;
  const curriculum = readFileSync(new URL('../public/curriculum.js', import.meta.url), 'utf8');
  const presets = runInNewContext(`${curriculum}\nObject.entries(ADVANCED_TOPICS).flatMap(([id, topic]) => (topic.scenarios || []).map(scenario => [id, scenario.label, scenario.params]))`) as [string, string, Record<string, number>][];
  it.each(presets)('runs the dashboard preset %s: %s', async (experimentId, _label, params) => {
    const response = await post('/api/experiments/run', { experimentId, params });
    const body = await response.json() as { data: { metrics: unknown[]; steps: unknown[] } };
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.data.metrics).toHaveLength(3);
    expect(body.data.steps.length).toBeGreaterThan(0);
  });
  it.each(ids)('runs and safely draws the dashboard module %s', async experimentId => {
    const response = await post('/api/experiments/run', { experimentId });
    const body = await response.json() as { data: any; experimentId: string; executionDurationMs: number };
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({ experimentId, executionDurationMs: expect.any(Number) });
    expect(body.data).toBeDefined();
    // Every value from the server, even a number, must reach the page as text.
    const drawn = await renderResult(experimentId, makeHostile(body.data), '<img src=z>');
    expect(injected(drawn.metrics)).toEqual([]);
    expect(injected(drawn.stage)).toEqual([]);
    expect(String(drawn.stage)).toContain('&lt;img');
    if (experimentId === 'idempotency') expect(body.data.initial.order.id).toBe(body.data.replay.order.id);
    if (experimentId === 'data-structures') expect(body.data).toMatchObject({ ringBuffer: [2, 3], minHeap: [1, 2, 3] });
  });

  it.each([
    ['consensus-quorum', { clusterSize: 5, availableNodes: 2 }, { elected: false }],
    ['fencing-tokens', { pauseMs: 0 }, { expired: false, staleWriteAccepted: true }],
    ['event-sourcing', { projectionBatch: 0 }, { lagging: { checkpoint: 0, balance: 0 } }],
    ['snapshot-isolation', { onCallDoctors: 3 }, { snapshotIsolation: { invariantHolds: true } }],
    ['backpressure', { producerRate: 1, consumerRate: 10, queueCapacity: 20 }, { loadShedding: { rejected: 0, queued: 0 } }],
    ['slo-burn-rate', { sloBasisPoints: 9990, longErrorBasisPoints: 200, shortErrorBasisPoints: 0 }, { page: false }],
  ])('honors custom %s controls through HTTP', async (experimentId, params, expected) => {
    const response = await post('/api/experiments/run', { experimentId, params });
    expect(response.status).toBe(200);
    const body = await response.json() as { data: unknown };
    expect(body.data).toMatchObject(expected as Record<string, unknown>);
  });

  it('serves the dashboard, health, readiness, metrics, and correlation headers', async () => {
    const home = await fetch(base);
    expect(await home.text()).toContain('Run Live Experiment');
    expect(home.headers.get('x-correlation-id')).toBeTruthy();
    const health = await fetch(`${base}/api/v1/health`, { headers: { 'x-correlation-id': 'request-123' } });
    expect(health.headers.get('x-correlation-id')).toBe('request-123');
    expect((await health.json() as { status: string }).status).toBe('HEALTHY');
    expect((await fetch(`${base}/api/v1/ready`)).status).toBe(200);
    const metrics = await (await fetch(`${base}/metrics`)).text();
    expect(metrics).toContain('http_requests_total');
  });

  it('identifies the deployed revision without exposing other environment values', async () => {
    vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl_readiness_test');
    vi.stubEnv('VERCEL_GIT_COMMIT_SHA', 'a'.repeat(40));
    try {
      const response = await fetch(`${base}/api/v1/ready`);
      const body = await response.json() as { deployment: unknown };
      expect(body.deployment).toEqual({ id: 'dpl_readiness_test', commitSha: 'a'.repeat(40) });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['replication-quorums', { readQuorum: 1, writeQuorum: 1, failedReplicas: 1 }, () => runReplicationLab(1, 1, 1)],
    ['replication-quorums', { readQuorum: 3, writeQuorum: 3, failedReplicas: 2 }, () => runReplicationLab(3, 3, 2)],
    ['lsm-compaction', { memtableLimit: 2, compaction: 0 }, () => runLsmLab(2, 0)],
    ['lsm-compaction', { memtableLimit: 6, compaction: 1 }, () => runLsmLab(6, 1)],
    ['two-phase-commit', { crashPoint: 2, rejectVote: 0 }, () => runTwoPhaseCommitLab(2, 0)],
    ['two-phase-commit', { crashPoint: 0, rejectVote: 1 }, () => runTwoPhaseCommitLab(0, 1)],
    ['stream-watermarks', { watermarkLag: 0, allowedLateness: 0 }, () => runStreamWatermarkLab(0, 0)],
    ['stream-watermarks', { watermarkLag: 20, allowedLateness: 20 }, () => runStreamWatermarkLab(20, 20)],
    ['merkle-anti-entropy', { divergentKeys: 0, treeDepth: 1 }, () => runAntiEntropyLab(0, 1)],
    ['merkle-anti-entropy', { divergentKeys: 8, treeDepth: 4 }, () => runAntiEntropyLab(8, 4)],
    ['tcp-congestion', { lossRound: 0, lossType: 0 }, () => runTcpCongestionLab(0, 0)],
    ['tcp-congestion', { lossRound: 20, lossType: 1 }, () => runTcpCongestionLab(20, 1)],
    ['hedged-requests', { hedgeDelayMs: 0, slowPercent: 0 }, () => runHedgedRequestsLab(0, 0)],
    ['hedged-requests', { hedgeDelayMs: 300, slowPercent: 20 }, () => runHedgedRequestsLab(300, 20)],
    ['pool-queueing', { arrivalPerSecond: 1, serviceMs: 1, poolSize: 1 }, () => runPoolQueueingLab(1, 1, 1)],
    ['pool-queueing', { arrivalPerSecond: 1000, serviceMs: 500, poolSize: 128 }, () => runPoolQueueingLab(1000, 500, 128)],
    ['cache-eviction', { cacheSize: 1, skewTenths: 0 }, () => runCacheEvictionLab(1, 0)],
    ['cache-eviction', { cacheSize: 500, skewTenths: 20 }, () => runCacheEvictionLab(500, 20)],
    ['wal-durability', { writesPerSecond: 10, fsyncMs: 1, commitMode: 0, windowMs: 1 }, () => runWalDurabilityLab(10, 1, 0, 1)],
    ['wal-durability', { writesPerSecond: 5000, fsyncMs: 20, commitMode: 2, windowMs: 50 }, () => runWalDurabilityLab(5000, 20, 2, 50)],
  ] as const)('forwards every data-systems control for %s', async (experimentId, params, expected) => {
    const response = await post('/api/experiments/run', { experimentId, params });
    expect(response.status).toBe(200);
    const body = await response.json() as { data: unknown };
    expect(body.data).toEqual(expected());
  });

  const dataControls = [
    ['replication-quorums', 'readQuorum', 1, 3],
    ['replication-quorums', 'writeQuorum', 1, 3],
    ['replication-quorums', 'failedReplicas', 0, 2],
    ['lsm-compaction', 'memtableLimit', 2, 6],
    ['lsm-compaction', 'compaction', 0, 1],
    ['merkle-anti-entropy', 'divergentKeys', 0, 8],
    ['merkle-anti-entropy', 'treeDepth', 1, 4],
    ['tcp-congestion', 'lossRound', 0, 20],
    ['tcp-congestion', 'lossType', 0, 1],
    ['hedged-requests', 'hedgeDelayMs', 0, 300],
    ['hedged-requests', 'slowPercent', 0, 20],
    ['pool-queueing', 'arrivalPerSecond', 1, 1000],
    ['pool-queueing', 'serviceMs', 1, 500],
    ['pool-queueing', 'poolSize', 1, 128],
    ['cache-eviction', 'cacheSize', 1, 500],
    ['cache-eviction', 'skewTenths', 0, 20],
    ['wal-durability', 'writesPerSecond', 10, 5000],
    ['wal-durability', 'fsyncMs', 1, 20],
    ['wal-durability', 'commitMode', 0, 2],
    ['wal-durability', 'windowMs', 1, 50],
    ['two-phase-commit', 'crashPoint', 0, 2],
    ['two-phase-commit', 'rejectVote', 0, 1],
    ['stream-watermarks', 'watermarkLag', 0, 20],
    ['stream-watermarks', 'allowedLateness', 0, 20],
  ] as const;
  it.each(dataControls)('rejects invalid %s %s values at the HTTP boundary', async (experimentId, key, min, max) => {
    for (const value of [min - 1, max + 1, min + 0.5, String(min), null, true]) {
      const response = await post('/api/experiments/run', { experimentId, params: { [key]: value } });
      expect(response.status, `${key}=${JSON.stringify(value)}`).toBe(400);
      expect(await response.json()).toEqual({ error: expect.stringContaining(key) });
    }
  });

  it.each([null, [], {}, { experimentId: 5 }, { experimentId: 'event-loop', params: null },
    { experimentId: 'worker-threads', params: { limit: -1 } },
    { experimentId: 'cache-stampede', params: { concurrency: 1000000 } },
    { experimentId: 'load-stress-benchmark', params: { concurrency: 0 } },
    { experimentId: 'grpc-protobuf', params: { iterations: '1000' } },
    { experimentId: 'abac-authorization', params: { subject: {} } },
    { experimentId: 'consensus-quorum', params: { clusterSize: 4 } },
    { experimentId: 'consensus-quorum', params: { clusterSize: 3, availableNodes: 3 } },
    { experimentId: 'fencing-tokens', params: { pauseMs: -1 } },
    { experimentId: 'event-sourcing', params: { projectionBatch: 4 } },
    { experimentId: 'snapshot-isolation', params: { onCallDoctors: 1 } },
    { experimentId: 'backpressure', params: { queueCapacity: 1000000 } },
    { experimentId: 'slo-burn-rate', params: { sloBasisPoints: 10000 } },
    { experimentId: 'slo-burn-rate', params: { shortErrorBasisPoints: '200' } },
  ])('rejects malformed or unbounded requests: %j', async body => {
    const response = await post('/api/experiments/run', body);
    expect(response.status).toBe(400);
    expect(await response.json()).toHaveProperty('error');
  });

  it.each(['limit=-1', 'limit=0', 'limit=NaN', 'limit=101', 'offset=-5', 'limit=2x', 'limit=2&limit=3', 'cursor=garbage', 'status=unknown'])('rejects invalid pagination %s', async query => {
    expect((await fetch(`${base}/api/v1/orders?${query}`)).status).toBe(400);
  });

  it('validates before mutation and safely replays an idempotent order', async () => {
    const headers = { 'idempotency-key': 'http-order-1' };
    expect((await post('/api/v1/orders', {}, headers)).status).toBe(422);
    const payload = { customerName: 'Test customer', amount: 25 };
    const original = await post('/api/v1/orders', payload, headers);
    expect(original.status).toBe(201);
    const order = await original.json();
    const replay = await post('/api/v1/orders', payload, headers);
    expect(await replay.json()).toEqual(order);
    expect(replay.headers.get('x-cache')).toBe('IDEMPOTENT-HIT');
    expect((await post('/api/v1/orders', { ...payload, amount: 30 }, headers)).status).toBe(422);
  });

  it('returns JSON errors without exposing stacks', async () => {
    const malformed = await fetch(`${base}/api/experiments/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).not.toHaveProperty('stack');
    const oversized = await post('/api/experiments/run', { padding: 'x'.repeat(70000) });
    expect(oversized.status).toBe(413);
    expect((await post('/api/experiments/run', { experimentId: 'unknown' })).status).toBe(404);
  });

  it('does not create a distinct metric label for every unknown URL', async () => {
    await fetch(`${base}/unknown-123`);
    await fetch(`${base}/unknown-456`);
    const metrics = await (await fetch(`${base}/metrics`)).text();
    expect(metrics).toContain('route="unmatched"');
    expect(metrics).not.toContain('unknown-123');
    expect(metrics).not.toContain('unknown-456');
  });

  it('bounds concurrent experiments and accepts new work after completion', async () => {
    let started!: () => void;
    const bothStarted = new Promise<void>(resolve => { started = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const mock = vi.spyOn(CachingEngineLab.prototype, 'simulateStampedeWithoutMutex').mockImplementation(async () => {
      if (++calls === 2) started();
      await gate;
      return { dbQueriesFired: 50, durationMs: 1 };
    });
    const pending = [post('/api/experiments/run', { experimentId: 'cache-stampede' }), post('/api/experiments/run', { experimentId: 'cache-stampede' })];
    try {
      await bothStarted;
      const rejected = await post('/api/experiments/run', { experimentId: 'event-loop' });
      expect(rejected.status).toBe(429);
      expect(rejected.headers.get('retry-after')).toBe('1');
    } finally {
      release(); await Promise.all(pending); mock.mockRestore();
    }
    expect((await post('/api/experiments/run', { experimentId: 'event-loop' })).status).toBe(200);
  });

  it('echoes WebSocket messages and releases the connection', async () => {
    const ws = new WebSocket(`${base.replace('http:', 'ws:')}/ws`);
    const welcome = once(ws, 'message');
    await once(ws, 'open');
    expect(JSON.parse(String((await welcome)[0])).type).toBe('WELCOME');
    const ack = once(ws, 'message');
    ws.send(JSON.stringify({ ping: true }));
    expect(JSON.parse(String((await ack)[0]))).toMatchObject({ type: 'ACK', echo: { ping: true } });
    const closed = once(ws, 'close'); ws.close(); await closed;
  });
  it('closes an oversized WebSocket message without crashing HTTP', async () => {
    const ws = new WebSocket(`${base.replace('http:', 'ws:')}/ws`);
    ws.on('error', () => {});
    await once(ws, 'open');
    const closed = new Promise<number>(resolve => ws.once('close', code => resolve(code)));
    ws.send('x'.repeat(70000));
    expect(await closed).toBe(1009);
    expect((await fetch(`${base}/api/v1/health`)).status).toBe(200);
  });
});
