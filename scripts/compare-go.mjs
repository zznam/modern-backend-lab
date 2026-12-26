import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpus, arch, platform, release } from 'node:os';
import { computePrimesSync } from '../dist/01-runtime-systems/worker-threads/worker-pool.js';
import { TokenBucketRateLimiter } from '../dist/04-devops-reliability/resilience/rate-limiter.js';

const workload = {
  counts: [1, 1000, 5000, 2500],
  capacity: 5, rate: 2,
  requests: [[0, 4], [0, 1], [0, 1], [250, 1], [500, 1], [1500, 3], [1500, 2], [10000, 5]]
    .map(([atMs, cost]) => ({ atMs, cost })),
};
const go = JSON.parse(execFileSync('go', ['run', './compare'], {
  cwd: new URL('../src/companion-go/', import.meta.url), input: JSON.stringify(workload), encoding: 'utf8',
}));

let now = 0;
const start = performance.now();
const bucket = new TokenBucketRateLimiter(workload.capacity, workload.rate, () => now);
const decisions = workload.requests.map(({ atMs, cost }) => {
  now = atMs;
  return bucket.allowRequest(cost);
});
const primes = workload.counts.map(computePrimesSync);
const nodeMs = performance.now() - start;
assert.deepEqual(go.primes, primes);
assert.deepEqual(go.decisions, decisions);
console.log(JSON.stringify({
  machine: { os: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model, logicalCpus: cpus().length },
  versions: { node: process.version, go: go.version },
  workload, decisions, largestPrimes: primes.map(list => list.at(-1)),
  elapsedMs: { nodeSequential: nodeMs, goTwoWorkers: go.elapsedMs },
  scope: 'All prime values and bucket decisions agree. One sample excludes startup, compilation and JSON. Different concurrency and warmup make this unsuitable for ranking runtimes or predicting production throughput.',
}, null, 2));
