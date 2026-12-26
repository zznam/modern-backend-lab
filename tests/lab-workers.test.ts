import { BroadcastChannel } from 'node:worker_threads';
import { once } from 'node:events';
import express from 'express';
import { expect, it, vi } from 'vitest';
import { createRuntime } from '../src/app-runtime.js';
import { loadRuntimeConfig } from '../src/platform/config.js';
import { experimentsRouter } from '../src/routes/experiments.js';
import { identifyCaller } from '../src/platform/auth/access.js';
import { healthRouter } from '../src/routes/health.js';
import { ExperimentRunner } from '../src/experiments/runner.js';
import { EXPERIMENTS } from '../src/experiments/registry.js';

it('interrupts a spinning worker, answers health probes and replaces the worker', async () => {
  const config = loadRuntimeConfig({ NODE_ENV: 'test', EXPERIMENTS_MAX_CONCURRENT: '1', EXPERIMENT_TIMEOUT_MS: '1500' });
  const runtime = createRuntime(config, {});
  const runner = new ExperimentRunner({ ...config.experiments, workerEntry: new URL('./fixtures/spinning-worker.mjs', import.meta.url) });
  const deps = { ...runtime, experimentRunner: runner };
  const server = express().use(express.json(), identifyCaller(runtime.authenticate), experimentsRouter(deps), healthRouter(deps, () => [])).listen(0, '127.0.0.1');
  const channel = new BroadcastChannel('lab-spin-start');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing address');
    const url = 'http://127.0.0.1:' + address.port;
    const run = (onCallDoctors: number) => fetch(url + '/api/experiments/run', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ experimentId: 'snapshot-isolation', params: { onCallDoctors } }),
    });
    const ready = new Promise<void>(resolve => { channel.onmessage = () => resolve(); });
    const pending = run(4);
    await Promise.race([ready, pending.then(() => { throw new Error('Did not observe worker start'); })]);
    const start = performance.now();
    const health = await fetch(url + '/api/v1/health');
    expect(health.status).toBe(200);
    // The worker spins for 1,500 ms. If it blocked the server, no answer could come before that.
    expect(performance.now() - start).toBeLessThan(500);
    expect((await pending).status).toBe(504);
    await vi.waitFor(() => expect(runner.hasCapacity()).toBe(true), { timeout: 1000 });
    expect(await (await run(3)).json()).toMatchObject({ data: 'replacement' });
  } finally {
    channel.close();
    server.closeAllConnections();
    server.close();
    await runner.closeWorkers();
    await runtime.shutdown.triggerShutdown('MANUAL');
  }
});

it('dispatches every pure model and the serialization benchmark to the isolated registry', async () => {
  const runner = new ExperimentRunner({ maxConcurrent: 1, timeoutMs: 5000, historySize: 10, cacheEntries: 2 });
  try {
    for (const lab of EXPERIMENTS.values()) {
      if (!lab.deterministic && lab.id !== 'grpc-protobuf') continue;
      expect(lab.isolation, lab.id).toBe('worker');
      const result = await runner.run(lab, {}, { correlationId: 'worker' });
      expect(result.kind, lab.id).toBe('ok');
      if (lab.deterministic && result.kind === 'ok') {
        expect(result.body.data).toEqual(await lab.run({}, { correlationId: 'reference' }));
      }
    }
  } finally { await runner.closeWorkers(); }
});
