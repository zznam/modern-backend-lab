import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { afterEach, expect, it, vi } from 'vitest';
import { identifyCaller } from '../src/platform/auth/access.js';
import { createRuntime } from '../src/app-runtime.js';
import { loadRuntimeConfig } from '../src/platform/config.js';
import { jobsRouter } from '../src/routes/jobs.js';
import { experimentsRouter } from '../src/routes/experiments.js';
import { findExperiment } from '../src/experiments/registry.js';
import { ExperimentRunner } from '../src/experiments/runner.js';

afterEach(() => vi.restoreAllMocks());

async function setup() {
  const runtime = createRuntime(loadRuntimeConfig({ NODE_ENV: 'test', EXPERIMENTS_MAX_CONCURRENT: '1' }), {});
  const server = express().use(express.json(), identifyCaller(runtime.authenticate), jobsRouter(runtime), experimentsRouter(runtime)).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  const base = 'http://127.0.0.1:' + address.port + '/api/experiments/';
  const post = (path: string, signal?: AbortSignal) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ experimentId: 'locking-benchmark', params: { concurrency: 100 } }),
  });
  const cancel = (id: string) => fetch(base + 'jobs/' + id, { method: 'DELETE' });
  const stop = async () => {
    server.closeAllConnections();
    server.close();
    await runtime.shutdown.triggerShutdown('MANUAL');
  };
  return { ...runtime, post, cancel, stop };
}

it('disconnect cancels an asynchronous lab and releases its slot within 100 ms', async () => {
  const { experimentRunner, post, stop } = await setup();
  try {
    const controller = new AbortController();
    const pending = post('run', controller.signal).catch(error => error.name);
    await vi.waitFor(() => expect(experimentRunner.hasCapacity()).toBe(false), { interval: 2 });
    controller.abort();
    await vi.waitFor(() => expect(experimentRunner.hasCapacity()).toBe(true), { interval: 2, timeout: 100 });
    expect(await pending).toBe('AbortError');
    expect(experimentRunner.recent(1)[0].outcome).toBe('cancelled');
  } finally { await stop(); }
});

it('cancels queued and running jobs, updates positions and rejects terminal or missing jobs', async () => {
  const { jobQueue, cancel, eventHub, stop } = await setup();
  const events = vi.spyOn(eventHub, 'publish');
  try {
    const slow = findExperiment('locking-benchmark')!;
    const active = (await jobQueue.submit(slow, { concurrency: 100 }, 'a'))!.job;
    const queued = (await jobQueue.submit(slow, { concurrency: 100 }, 'b'))!.job;
    const next = (await jobQueue.submit(findExperiment('snapshot-isolation')!, {}, 'c'))!.job;
    expect(next.position).toBe(2);
    expect(await (await cancel(queued.id)).json()).toMatchObject({ job: { status: 'cancelled', position: null } });
    expect((await jobQueue.get(next.id))?.position).toBe(1);
    expect((await cancel(active.id)).status).toBe(200);
    await vi.waitFor(async () => expect((await jobQueue.get(next.id))?.status).toBe('succeeded'), { timeout: 5000 });
    expect((await jobQueue.get(active.id))?.status).toBe('cancelled');
    expect(events).toHaveBeenCalledWith('job', expect.objectContaining({ id: active.id, status: 'cancelled' }));
    expect((await cancel(next.id)).status).toBe(409);
    expect((await cancel(queued.id)).status).toBe(409);
    expect((await cancel('missing')).status).toBe(404);
  } finally { await stop(); }
});

it('keeps coalesced work alive until the final waiter leaves', async () => {
  const runner = new ExperimentRunner({ maxConcurrent: 1, timeoutMs: 1000, historySize: 10, cacheEntries: 2 });
  const controller = new AbortController();
  const work = { ...findExperiment('snapshot-isolation')!, isolation: 'main' as const, run: async (_: unknown, context: { signal?: AbortSignal }) =>
    delay(20, 42, { signal: context.signal }) };
  const first = runner.run(work, {}, { correlationId: 'a', signal: controller.signal });
  const second = runner.run(work, {}, { correlationId: 'b' });
  controller.abort();
  expect(await first).toEqual({ kind: 'cancelled' });
  expect(await second).toMatchObject({ kind: 'ok', cache: 'COALESCED', body: { data: 42 } });
});

it('propagates deadlines into timers and reclaims capacity', async () => {
  const runner = new ExperimentRunner({ maxConcurrent: 1, timeoutMs: 10, historySize: 10, cacheEntries: 2 });
  const outcome = await runner.run(findExperiment('locking-benchmark')!, { concurrency: 100 }, { correlationId: 'timeout' });
  expect(outcome.kind).toBe('timeout');
  await vi.waitFor(() => expect(runner.hasCapacity()).toBe(true), { interval: 2, timeout: 100 });
});
