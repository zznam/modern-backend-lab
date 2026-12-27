import { afterEach, expect, it, vi } from 'vitest';
import { createRuntime } from '../src/app-runtime.js';
import { RetryStrategies } from '../src/04-devops-reliability/resilience/retry-backoff.js';
import { ExperimentJobQueue } from '../src/experiments/jobs.js';
import type { ExperimentDefinition } from '../src/experiments/registry.js';
import { ExperimentRunner } from '../src/experiments/runner.js';
import { loadRuntimeConfig } from '../src/platform/config.js';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function lab(run: ExperimentDefinition['run'], deterministic = false): ExperimentDefinition {
  return { id: 'demo', title: 'Demo', track: 1, controls: [], deterministic, run };
}

function setup() {
  vi.useFakeTimers({ now: 0 });
  const runner = new ExperimentRunner({ maxConcurrent: 2, timeoutMs: 5000, historySize: 10, cacheEntries: 2 });
  const queue = new ExperimentJobQueue(runner, { maxQueued: 1, maxStored: 4, ttlMs: 1000 });
  return { queue, runner };
}

it('bounds unfinished jobs even when multiple jobs join one computation', async () => {
  const { queue, runner } = setup();
  let finish!: () => void;
  const model = lab(() => new Promise<void>(resolve => { finish = resolve; }), true);
  const submit = (key: string) => queue.submit(model, {}, 'corr', key);
  const jobs = ['a', 'b', 'c', 'd'].map(key => submit(key)!.job);
  expect(runner.activeRuns()).toBe(1);
  expect(runner.hasCapacity()).toBe(true);
  expect(submit('e')).toBeNull();
  expect(submit('b')).toMatchObject({ created: false, job: { id: jobs[1].id } });
  queue.cancel(jobs[0].id);
  expect(submit('e')?.created).toBe(true);
  expect(queue.get(jobs[0].id)).toBeUndefined();
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(queue.list({ limit: 10, status: 'succeeded' }).jobs).toHaveLength(4);
});

it('evicts by finish order, keeping the result of a slow early submission', async () => {
  const { queue } = setup();
  let finish!: () => void;
  const slow = queue.submit(lab(() => new Promise<void>(resolve => { finish = resolve; })), {}, 'slow')!.job;
  const submit = (key: string) => queue.submit(lab(() => 42), {}, 'quick', key)!;
  const oldest = submit('first').job;
  await vi.advanceTimersByTimeAsync(10);
  submit('second');
  await vi.advanceTimersByTimeAsync(10);
  submit('third');
  await vi.advanceTimersByTimeAsync(10);
  finish();
  await vi.advanceTimersByTimeAsync(10);
  submit('fourth');
  expect(queue.get(slow.id)?.status).toBe('succeeded');
  expect(queue.get(oldest.id)).toBeUndefined();
  expect(submit('first').created).toBe(true);
});

it('expires job records and their replay keys together even after a clock correction', async () => {
  const { queue } = setup();
  const submit = (key: string) => queue.submit(lab(() => 42), {}, 'corr', key)!;
  vi.setSystemTime(1000);
  const first = submit('first').job;
  await vi.advanceTimersByTimeAsync(0);
  vi.setSystemTime(900);
  const second = submit('second').job;
  await vi.advanceTimersByTimeAsync(0);
  vi.setSystemTime(1900);
  expect(queue.get(second.id)).toBeUndefined();
  expect(submit('second').created).toBe(true);
  expect(submit('first')).toMatchObject({ created: false, job: { id: first.id } });
});

it('stopping the queue leaves a shared computation alive for its direct caller', async () => {
  const { queue, runner } = setup();
  let finish!: (value: number) => void;
  const model = lab(() => new Promise<number>(resolve => { finish = resolve; }), true);
  const { job } = queue.submit(model, {}, 'job')!;
  const direct = runner.run(model, {}, { correlationId: 'direct' });
  await queue.stop();
  expect(queue.get(job.id)?.status).toBe('cancelled');
  expect(runner.activeRuns()).toBe(1);
  finish(42);
  expect(await direct).toMatchObject({ kind: 'ok', cache: 'COALESCED', body: { data: 42 } });
  expect(queue.get(job.id)?.status).toBe('cancelled');
});

it('cancels active, waiting and delayed work when the app shuts down', async () => {
  vi.useFakeTimers({ now: 0 });
  vi.spyOn(RetryStrategies, 'calculateFullJitter').mockReturnValue(100);
  const config = loadRuntimeConfig({ NODE_ENV: 'test', EXPERIMENTS_MAX_CONCURRENT: '1' });
  const { jobQueue, shutdown, experimentRunner } = createRuntime(config, {});
  const submit = async (run: ExperimentDefinition['run']) => (await jobQueue.submit(lab(run), {}, 'test'))!.job;
  const done = await submit(() => 42);
  await vi.advanceTimersByTimeAsync(0);
  const retry = vi.fn(() => { throw Object.assign(new Error(), { code: '40001' }); });
  const delayed = await submit(retry);
  await vi.advanceTimersByTimeAsync(0);
  expect((await jobQueue.get(delayed.id))?.nextAttemptAt).toBe(new Date(100).toISOString());
  const aborted = vi.fn();
  const active = await submit((_, { signal }) => new Promise<void>(resolve => {
    signal!.addEventListener('abort', () => { aborted(); resolve(); }, { once: true });
  }));
  const queued = vi.fn();
  const waiting = await submit(queued);
  const result = await shutdown.triggerShutdown('MANUAL');
  expect(result.success).toBe(true);
  expect(aborted).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(200);
  expect(experimentRunner.activeRuns()).toBe(0);
  expect(queued).not.toHaveBeenCalled();
  expect(retry).toHaveBeenCalledOnce();
  expect(jobQueue.queuedCount()).toBe(0);
  expect((await jobQueue.get(done.id))?.status).toBe('succeeded');
  for (const { id } of [delayed, active, waiting]) {
    expect(await jobQueue.get(id)).toMatchObject({ status: 'cancelled', nextAttemptAt: null, position: null });
  }
  expect(await jobQueue.submit(lab(queued), {}, 'late')).toBeNull();
});
