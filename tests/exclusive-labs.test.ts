import { expect, it, vi } from 'vitest';
import { ExperimentRunner } from '../src/experiments/runner.js';
import { ExperimentJobQueue } from '../src/experiments/jobs.js';
import { findExperiment } from '../src/experiments/registry.js';

const setup = () => new ExperimentRunner({ maxConcurrent: 2, historySize: 5, cacheEntries: 2, timeoutMs: 3000 });
const context = { correlationId: 'test' };

it('waits for a quiet lab and blocks new computations during measurement', async () => {
  const runner = setup();
  let finish!: () => void;
  const ordinary = { ...findExperiment('dns-resolution')!, run: () => new Promise<void>(resolve => { finish = resolve; }) };
  const measured = vi.fn(ordinary.run);
  const work = runner.run(ordinary, {}, context);
  const benchmark = runner.run({ ...findExperiment('memory-leak')!, run: measured }, {}, context);
  expect(measured).not.toHaveBeenCalled();
  expect((await runner.run(ordinary, {}, context)).kind).toBe('busy');
  finish();
  await work;
  await vi.waitFor(() => expect(measured).toHaveBeenCalledOnce());
  expect((await runner.run(ordinary, {}, context)).kind).toBe('busy');
  finish();
  expect((await benchmark).kind).toBe('ok');
  expect(runner.hasCapacity()).toBe(true);
});

it('executes two heap measurements serially and each sees its own growth', async () => {
  const runner = setup();
  const queue = new ExperimentJobQueue(runner, { maxQueued: 5, maxStored: 10, ttlMs: 10000 });
  const submit = () => queue.submit(findExperiment('memory-leak')!, {}, 'test')!.job;
  const first = submit();
  const second = submit();
  expect(second.status).toBe('queued');
  await vi.waitFor(() => expect(queue.get(second.id)?.status).toBe('succeeded'));
  for (const job of [first, second]) {
    const data = queue.get(job.id)?.result?.data as { analysis: { heapGrowthMb: number } };
    expect(data.analysis.heapGrowthMb).toBeGreaterThan(0);
  }
});
