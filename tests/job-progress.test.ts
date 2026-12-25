import { afterEach, expect, it, vi } from 'vitest';
import { ExperimentJobQueue, type Progress } from '../src/experiments/jobs.js';
import { ExperimentRunner } from '../src/experiments/runner.js';
import type { ExperimentDefinition } from '../src/experiments/registry.js';
import { RetryStrategies } from '../src/04-devops-reliability/resilience/retry-backoff.js';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function submit(run: ExperimentDefinition['run']) {
  vi.useFakeTimers({ now: 0 });
  vi.spyOn(RetryStrategies, 'calculateFullJitter').mockReturnValue(50);
  const events: Progress[] = [];
  const runner = new ExperimentRunner({ maxConcurrent: 1, timeoutMs: 2000, historySize: 5, cacheEntries: 1 });
  const queue = new ExperimentJobQueue(runner, {
    maxQueued: 5, maxStored: 10, ttlMs: 10000, clock: () => Date.now(),
    onProgress: (_, progress) => events.push(progress),
  });
  const { job } = queue.submit({ id: 'work', track: 1, title: 'work', controls: [], deterministic: false, run }, {}, 'test')!;
  return { queue, events, runner, id: job.id, current: () => queue.get(job.id) };
}

it('stores the latest of 1000 steps, throttles events and sends completion once', async () => {
  const { events, current } = submit((_, context) => {
    for (let i = 1; i <= 1000; i++) {
      vi.setSystemTime(i);
      context.progress!(i, 1000, 'rows');
    }
    context.progress!(1000, 1000, 'rows');
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(events.map(item => item.done)).toEqual([250, 500, 750, 1000]);
  expect(current()?.progress).toEqual({ done: 1000, total: 1000, label: 'rows' });
});

it('exposes the next attempt without holding capacity, then succeeds on attempt three', async () => {
  let attempts = 0;
  const { current, runner } = submit(() => {
    if (++attempts < 3) throw Object.assign(new Error(), { code: '40001' });
    return 42;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(current()).toMatchObject({ status: 'queued', attempts: 1, nextAttemptAt: new Date(50).toISOString() });
  expect(runner.hasCapacity()).toBe(true);
  await vi.advanceTimersByTimeAsync(100);
  expect(current()).toMatchObject({ status: 'succeeded', attempts: 3, nextAttemptAt: null, result: { data: 42 } });
});

it.each([['ECONNREFUSED', 4], ['40P01', 4], ['ETIMEDOUT', 4], ['VALIDATION', 1]] as const)(
  'bounds the number of attempts after %s', async (code, attempts) => {
    const { current } = submit(() => { throw Object.assign(new Error(), { code }); });
    await vi.advanceTimersByTimeAsync(500);
    expect(current()).toMatchObject({ status: 'failed', attempts, nextAttemptAt: null });
  },
);

it('cancels pending backoff', async () => {
  const { current, queue, id } = submit(() => { throw Object.assign(new Error(), { code: '40001' }); });
  await vi.advanceTimersByTimeAsync(0);
  queue.cancel(id);
  await vi.advanceTimersByTimeAsync(500);
  expect(current()).toMatchObject({ status: 'cancelled', attempts: 1, nextAttemptAt: null });
  expect(queue.queuedCount()).toBe(0);
});

it('never retries the experiment deadline', async () => {
  const { current } = submit(() => new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(3000);
  expect(current()).toMatchObject({ status: 'timeout', attempts: 1 });
});
