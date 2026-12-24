import { describe, expect, it, vi } from 'vitest';
import { ExperimentRunner } from '../src/experiments/runner.js';
import type { ExperimentDefinition } from '../src/experiments/registry.js';

const options = { maxConcurrent: 1, timeoutMs: 1000, cacheEntries: 2, historySize: 100 };
const model = (run: ExperimentDefinition['run']): ExperimentDefinition => ({
  id: 'model', track: 5, title: 'Model', deterministic: true, controls: ['a'], run,
});

describe('concurrent deterministic runs', () => {
  it.each([true, false])('shares one computation across 50 requests (failure = %s)', async fail => {
    const measurements: number[] = [];
    const runner = new ExperimentRunner({ ...options, onFinish: (_, t) => { if (t !== null) measurements.push(t); } });
    const error = new Error('failed');
    const run = vi.fn(() => { if (fail) throw error; return 42; });
    const lab = model(run);
    const requests = Array.from({ length: 50 }, (_, i) => runner.run(lab, { a: 1 }, { correlationId: String(i) }));
    expect(runner.activeRuns()).toBe(1);
    expect(await runner.run(lab, { a: 2 }, { correlationId: 'different' })).toEqual({ kind: 'busy' });
    const results = await Promise.all(requests);
    expect(run).toHaveBeenCalledTimes(1);
    expect(runner.activeRuns()).toBe(0);
    expect(new Set(runner.recent(100).map(r => r.correlationId)).size).toBe(51);
    expect(measurements).toHaveLength(fail ? 0 : 1);
    expect(runner.cachedResults()).toBe(fail ? 0 : 1);
    results.forEach((result, index) => expect(result).toMatchObject(fail
      ? { kind: 'error', error }
      : { kind: 'ok', body: { data: 42 }, cache: index ? 'COALESCED' : 'MISS' }));
    expect(await runner.run(model(() => 43), { a: 1 }, { correlationId: 'retry' }))
      .toMatchObject({ kind: 'ok', cache: fail ? 'MISS' : 'HIT', body: { data: fail ? 43 : 42 } });
  });

  it('allows a later waiter to succeed after the original deadline', async () => {
    vi.useFakeTimers();
    try {
      const runner = new ExperimentRunner(options);
      let finish!: () => void;
      const lab = model(() => new Promise<void>(resolve => { finish = resolve; }));
      const first = runner.run(lab, {}, { correlationId: 'first' });
      await vi.advanceTimersByTimeAsync(600);
      const second = runner.run(lab, {}, { correlationId: 'second' });
      await vi.advanceTimersByTimeAsync(500);
      expect(await first).toMatchObject({ kind: 'timeout' });
      expect(runner.activeRuns()).toBe(1);
      finish();
      expect(await second).toMatchObject({ kind: 'ok', cache: 'COALESCED' });
      expect(runner.cachedResults()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('shares the result with queued work admitted when the slot becomes available', async () => {
  const runner = new ExperimentRunner(options);
  const run = vi.fn(() => 23);
  const lab = model(run);
  let queued: ReturnType<typeof runner.run> | undefined;
  runner.onSlotReleased(() => {
    queued ??= runner.run(lab, {}, { correlationId: 'queued' });
  });
  await runner.run(lab, {}, { correlationId: 'direct' });
  expect(await queued).toMatchObject({ kind: 'ok', body: { data: 23 } });
  expect(run).toHaveBeenCalledTimes(1);
});

it('keeps settled work joinable until the first waiter has published it', async () => {
  const runner = new ExperimentRunner(options);
  const run = vi.fn(() => 42);
  const lab = model(run);
  const first = runner.run(lab, {}, { correlationId: 'first' });
  await Promise.resolve();
  await Promise.resolve();
  const second = runner.run(lab, {}, { correlationId: 'second' });
  const results = await Promise.all([first, second]);
  expect(run).toHaveBeenCalledTimes(1);
  expect(results[1]).toMatchObject({ kind: 'ok', body: { data: 42 } });
});
