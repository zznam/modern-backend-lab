// Run in a fresh process with --expose-gc so the lab can collect garbage before
// each baseline. Otherwise a collection during the second run can free the first
// run's allocations and obscure the new growth.
import { ExperimentRunner } from '../../src/experiments/runner.js';
import { ExperimentJobQueue } from '../../src/experiments/jobs.js';
import { findExperiment } from '../../src/experiments/registry.js';

if (!global.gc) throw new Error('Heap measurement requires --expose-gc');
const runner = new ExperimentRunner({ maxConcurrent: 2, historySize: 5, cacheEntries: 2, timeoutMs: 3000 });
let completed = 0;
let finish!: () => void;
const both = new Promise<void>(resolve => { finish = resolve; });
const queue = new ExperimentJobQueue(runner, {
  maxQueued: 5, maxStored: 10, ttlMs: 10000,
  onChange(job) {
    if (job.finishedAt && ++completed === 2) finish();
  },
});
const submit = () => queue.submit(findExperiment('memory-leak')!, {}, 'test')!.job;
const first = submit();
const second = submit();
await both;
const growth = [first, second].map(({ id }) => {
  const job = queue.get(id);
  if (job?.status !== 'succeeded') throw new Error('Measurement did not finish');
  return (job.result!.data as { analysis: { heapGrowthMb: number } }).analysis.heapGrowthMb;
});
console.log(JSON.stringify({ secondStatus: second.status, growth }));
