import { expect, it, vi } from 'vitest';
import { ExperimentRunner } from '../src/experiments/runner.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--expose-gc', '--import', 'tsx', 'tests/fixtures/heap-jobs.ts',
  ], { timeout: 12000, env: { PATH: process.env.PATH, NODE_ENV: 'test' } });
  const result = JSON.parse(stdout);
  expect(result.secondStatus).toBe('queued');
  expect(result.growth).toHaveLength(2);
  for (const growth of result.growth) expect(growth).toBeGreaterThan(0);
});
