import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DualModeRedisAdapter } from '../src/02-api-security-db/adapters/dual-mode-adapters.js';
import { RetryStrategies } from '../src/04-devops-reliability/resilience/retry-backoff.js';
import { createApp } from '../src/app-factory.js';
import { ClientQueueFull, ExperimentJobQueue, IdempotencyConflictError, type Job, type JobQueue, type JobQueueOptions, type JobView, type Progress } from '../src/experiments/jobs.js';
import type { ExperimentContext, ExperimentDefinition } from '../src/experiments/registry.js';
import { ExperimentRunner } from '../src/experiments/runner.js';
import { loadRuntimeConfig } from '../src/platform/config.js';
import { RedisJobQueue, type RedisJobOptions } from '../src/storage/redis-jobs.js';
import { startTcpProxy } from './support/tcp-proxy.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); vi.restoreAllMocks(); });
const redisUrl = process.env.TEST_REDIS_URL;
const newPrefix = () => `shared-jobs:${randomUUID()}:`;

/** Work that runs until the test ends it, one call at a time. */
function heldWork(id = 'held') {
  const calls: Array<{ params: any; context: ExperimentContext; finish: (value?: unknown) => void; fail: (error: unknown) => void }> = [];
  const definition = {
    id, track: 1, title: id, controls: ['n'], deterministic: false,
    run: (params: any, context: ExperimentContext) => new Promise((resolve, reject) => {
      calls.push({ params, context, finish: resolve, fail: reject });
      context.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    }),
  } as ExperimentDefinition;
  return { definition, calls };
}

interface QueueSetup { queue: JobQueue; changes: Job[]; progress: Progress[] }
type Options = Partial<JobQueueOptions> & Partial<Pick<RedisJobOptions, 'leaseMs' | 'pollMs'>> & { maxConcurrent?: number };

function redisQueue(keyPrefix: string, definitions: ExperimentDefinition[], { maxConcurrent = 1, ...options }: Options = {}, url = redisUrl) {
  const redis = new DualModeRedisAdapter(url, { keyPrefix });
  const changes: Job[] = [];
  const progress: Progress[] = [];
  const queue = new RedisJobQueue(redis, new ExperimentRunner({ maxConcurrent, timeoutMs: 20_000, cacheEntries: 10, historySize: 10 }), {
    maxQueued: 3, maxPerClient: 3, maxStored: 10, ttlMs: 60_000, leaseMs: 5000, pollMs: 20,
    find: id => definitions.find(definition => definition.id === id),
    onChange: job => changes.push(structuredClone(job)), onProgress: (_id, value) => progress.push(value), ...options,
  });
  cleanups.push(async () => { await queue.stop(); await redis.close(); });
  return { queue, changes, progress, redis };
}

function memoryQueue({ maxConcurrent = 1, ...options }: Options = {}): QueueSetup {
  const changes: Job[] = [];
  const progress: Progress[] = [];
  const queue = new ExperimentJobQueue(new ExperimentRunner({ maxConcurrent, timeoutMs: 20_000, cacheEntries: 10, historySize: 10 }), {
    maxQueued: 3, maxPerClient: 3, maxStored: 10, ttlMs: 60_000, onChange: job => changes.push(structuredClone(job)), onProgress: (_id, value) => progress.push(value), ...options,
  });
  return { queue, changes, progress };
}

const kinds: Array<[string, (definitions: ExperimentDefinition[], options?: Options) => QueueSetup]> = [['in memory', (_definitions, options) => memoryQueue(options)]];
if (redisUrl) kinds.push(['in Redis', (definitions, options) => redisQueue(newPrefix(), definitions, options)]);

describe.each(kinds)('the job queue %s', (_name, setup) => {
  const accepted = async (result: ReturnType<JobQueue['submit']>): Promise<JobView> => (await result)!.job;
  const statusOf = (queue: JobQueue, id: string) => async () => (await queue.get(id))?.status;

  it('runs a job and keeps its result, progress and times', async () => {
    const work = heldWork();
    const { queue, changes, progress } = setup([work.definition]);
    const job = await accepted(queue.submit(work.definition, { n: 7, other: { a: [] } }, 'corr-1'));
    expect(job).toMatchObject({ experimentId: 'held', params: { n: 7 }, correlationId: 'corr-1', result: null, error: null });
    await expect.poll(statusOf(queue, job.id)).toBe('running');
    expect(work.calls[0].params).toEqual({ n: 7, other: { a: [] } });
    work.calls[0].context.progress!(1, 2, 'half');
    work.calls[0].context.progress!(5, 2, 'invalid');
    work.calls[0].context.progress!(2, 2, 'all');
    work.calls[0].context.progress!(2, 2, 'again');
    work.calls[0].finish({ value: 49, empty: {}, list: [] });
    await expect.poll(statusOf(queue, job.id)).toBe('succeeded');
    const done = (await queue.get(job.id))!;
    expect(done).toMatchObject({ attempts: 1, position: null, nextAttemptAt: null, cache: 'BYPASS', progress: { done: 2, total: 2, label: 'all' }, result: { experimentId: 'held', data: { value: 49, empty: {}, list: [] } } });
    expect(Date.parse(done.createdAt)).toBeLessThanOrEqual(Date.parse(done.startedAt!));
    expect(Date.parse(done.startedAt!)).toBeLessThanOrEqual(Date.parse(done.finishedAt!));
    expect(changes.map(change => change.status)).toEqual(['queued', 'running', 'succeeded']);
    expect(progress).toEqual([{ done: 2, total: 2, label: 'all' }]);
  });

  it('refuses work beyond its limits, and returns the same job for the same key', async () => {
    const work = heldWork();
    const { queue } = setup([work.definition], { maxPerClient: 2 });
    const first = await accepted(queue.submit(work.definition, { n: 0 }, 'c', 'key', 'alice'));
    await expect.poll(statusOf(queue, first.id)).toBe('running');
    await queue.submit(work.definition, { n: 1 }, 'c', undefined, 'alice');
    await queue.submit(work.definition, { n: 2 }, 'c', undefined, 'alice');
    await expect((async () => queue.submit(work.definition, { n: 3 }, 'c', undefined, 'alice'))()).rejects.toThrow(ClientQueueFull);
    await queue.submit(work.definition, { n: 4 }, 'c', undefined, 'bob');
    expect(await queue.submit(work.definition, { n: 5 }, 'c', undefined, 'bob')).toBeNull();
    expect(await queue.submit(work.definition, { n: 0 }, 'c', 'key', 'bob')).toMatchObject({ created: false, job: { id: first.id } });
    await expect((async () => queue.submit(work.definition, { n: 9 }, 'c', 'key', 'bob'))()).rejects.toThrow(IdempotencyConflictError);
  });

  it('takes turns between clients, and shows positions in the order jobs start', async () => {
    const work = heldWork();
    const { queue } = setup([work.definition], { maxQueued: 10, maxPerClient: 5 });
    const jobs: JobView[] = [];
    for (const [n, client] of ['alice', 'alice', 'alice', 'alice', 'bob', 'bob', 'carol'].entries()) {
      jobs.push(await accepted(queue.submit(work.definition, { n }, 'c', undefined, client)));
      if (n === 0) await expect.poll(() => work.calls.length).toBe(1);
    }
    const positions = await Promise.all(jobs.map(async job => (await queue.get(job.id))!.position));
    expect(positions.slice(1).sort()).toEqual([1, 2, 3, 4, 5, 6]);
    for (let index = 0; index < jobs.length; index++) {
      await expect.poll(() => work.calls.length).toBe(index + 1);
      work.calls[index].finish();
    }
    const started = work.calls.map(call => call.params.n);
    expect(started).toEqual([0, ...positions.slice(1).map((position, index) => [position, index + 1]).sort((a, b) => a[0]! - b[0]!).map(pair => pair[1])]);
    // Nobody waits behind a client that has already had more turns.
    expect(started.slice(1, 4).sort()).toEqual([1, 4, 6]);
  });

  it('cancels waiting and running jobs', async () => {
    const work = heldWork();
    const { queue, changes } = setup([work.definition]);
    const [active, waiting, next] = [await accepted(queue.submit(work.definition, { n: 1 }, 'c')), await accepted(queue.submit(work.definition, { n: 2 }, 'c')), await accepted(queue.submit(work.definition, { n: 3 }, 'c'))];
    await expect.poll(statusOf(queue, active.id)).toBe('running');
    expect(await queue.cancel(waiting.id)).toMatchObject({ status: 'cancelled', position: null });
    expect((await queue.get(next.id))!.position).toBe(1);
    expect(await queue.cancel(active.id)).toMatchObject({ status: 'cancelled' });
    await expect.poll(statusOf(queue, next.id)).toBe('running');
    expect(work.calls.map(call => call.params.n)).toEqual([1, 3]);
    expect([await queue.cancel(active.id), await queue.cancel('missing')]).toEqual(['finished', undefined]);
    expect((await queue.get(active.id))!.finishedAt).not.toBeNull();
    expect(changes.filter(change => change.id === active.id).map(change => change.status)).toEqual(['queued', 'running', 'cancelled']);
  });

  it('retries a dropped connection, but not other failures', async () => {
    vi.spyOn(RetryStrategies, 'calculateFullJitter').mockReturnValue(150);
    const work = heldWork();
    const { queue } = setup([work.definition]);
    const job = await accepted(queue.submit(work.definition, {}, 'c'));
    await expect.poll(() => work.calls.length).toBe(1);
    work.calls[0].fail(Object.assign(new Error(), { code: 'ECONNREFUSED' }));
    await expect.poll(async () => (await queue.get(job.id))!.nextAttemptAt).not.toBeNull();
    expect(await queue.get(job.id)).toMatchObject({ status: 'queued', attempts: 1 });
    await expect.poll(() => work.calls.length).toBe(2);
    expect(await queue.get(job.id)).toMatchObject({ status: 'running', attempts: 2, nextAttemptAt: null });
    work.calls[1].fail(new Error('secret detail'));
    await expect.poll(statusOf(queue, job.id)).toBe('failed');
    expect((await queue.get(job.id))!.error).toBe('Experiment failed; search the logs for this correlation ID');
  });

  it('pages through summaries, newest first, with filters', async () => {
    const [work, other] = [heldWork(), heldWork('other')];
    const { queue } = setup([work.definition, other.definition], { maxQueued: 8, maxPerClient: 8 });
    const ids: string[] = [];
    for (let n = 0; n < 5; n++) ids.push((await accepted(queue.submit(n === 2 ? other.definition : work.definition, { n }, 'c'))).id);
    await expect.poll(statusOf(queue, ids[0])).toBe('running');
    const first = await queue.list({ limit: 2 });
    const second = await queue.list({ limit: 2, cursor: Number(first.nextCursor) });
    const last = await queue.list({ limit: 2, cursor: Number(second.nextCursor) });
    expect([...first.jobs, ...second.jobs, ...last.jobs].map(job => job.id)).toEqual([...ids].reverse());
    expect(last.nextCursor).toBeNull();
    expect(first.jobs[0]).not.toHaveProperty('result');
    expect((await queue.list({ limit: 5, experimentId: 'other' })).jobs.map(job => job.id)).toEqual([ids[2]]);
    expect((await queue.list({ limit: 5, status: 'running' })).jobs.map(job => job.id)).toEqual([ids[0]]);
  });

  it('forgets finished jobs after a while, and the oldest first when it is full', async () => {
    const work = heldWork();
    const { queue } = setup([work.definition], { maxStored: 5, ttlMs: 400 });
    const finish = async (n: number) => {
      const job = await accepted(queue.submit(work.definition, { n }, 'c', `key-${n}`));
      await expect.poll(() => work.calls.length).toBe(n + 1);
      work.calls[n].finish();
      await expect.poll(statusOf(queue, job.id)).not.toBe('running');
      return job.id;
    };
    const ids = [];
    for (let n = 0; n < 6; n++) ids.push(await finish(n));
    expect(await queue.get(ids[0])).toBeUndefined();
    expect((await queue.list({ limit: 10 })).jobs.length).toBeLessThanOrEqual(5);
    await expect.poll(async () => (await queue.list({ limit: 10 })).jobs).toEqual([]);
    expect(await queue.submit(work.definition, { n: 5 }, 'c', 'key-5')).toMatchObject({ created: true });
  });
});

describe.skipIf(!redisUrl)('one job queue for several replicas', () => {
  it('gives each job to one replica', async () => {
    const prefix = newPrefix();
    let runs = 0;
    const definition = { ...heldWork('quick').definition, run: async () => { runs++; await new Promise(resolve => setTimeout(resolve, 5)); return runs; } };
    const replicas = Array.from({ length: 3 }, () => redisQueue(prefix, [definition], { maxConcurrent: 2, maxQueued: 60, maxPerClient: 60, maxStored: 100 }));
    const ids = await Promise.all(Array.from({ length: 50 }, async (_, index) => (await replicas[index % 3].queue.submit(definition, {}, 'c'))!.job.id));
    await expect.poll(async () => (await replicas[0].queue.list({ limit: 100, status: 'succeeded' })).jobs.length, { timeout: 15_000 }).toBe(50);
    // Redis exposes the committed state before every replica receives its write reply.
    // Wait for the callbacks, then check exact identities and counts for every transition.
    await expect.poll(() => replicas.flatMap(replica => replica.changes)
      .filter(change => change.status === 'succeeded').length).toBe(ids.length);
    expect(runs).toBe(50);
    for (const status of ['queued', 'running', 'succeeded']) {
      expect(replicas.flatMap(replica => replica.changes).filter(change => change.status === status).map(change => change.id).sort()).toEqual([...ids].sort());
    }
    expect(replicas.every(replica => replica.changes.some(change => change.status === 'succeeded'))).toBe(true);
  }, 20_000);

  it('reaches a job that runs on another replica, to cancel it', async () => {
    const prefix = newPrefix();
    const work = heldWork();
    const owner = redisQueue(prefix, [work.definition]);
    const { job } = (await owner.queue.submit(work.definition, {}, 'c'))!;
    await expect.poll(() => work.calls.length).toBe(1);
    const other = redisQueue(prefix, [work.definition]);
    expect(await other.queue.cancel(job.id)).toMatchObject({ status: 'cancelled' });
    await expect.poll(() => work.calls[0].context.signal!.aborted, { timeout: 3000 }).toBe(true);
    await expect.poll(async () => (await owner.queue.get(job.id))!.status).toBe('cancelled');
  });

  it('runs a job again when its worker is cut off, and refuses the late result', async () => {
    const prefix = newPrefix();
    const proxy = await startTcpProxy(redisUrl!, 6379);
    cleanups.push(() => proxy.close());
    // This work ignores the abort, like a computation that cannot be interrupted.
    const finish: Array<(value: string) => void> = [];
    const definition = { ...heldWork().definition, run: () => new Promise(resolve => { finish.push(resolve); }) } as ExperimentDefinition;
    const lost = redisQueue(prefix, [definition], { leaseMs: 1000 }, proxy.url);
    const { job } = (await lost.queue.submit(definition, {}, 'c'))!;
    await expect.poll(() => finish.length).toBe(1);
    proxy.set('refuse');
    const survivor = redisQueue(prefix, [definition], { leaseMs: 1000 });
    await expect.poll(() => finish.length, { timeout: 5000 }).toBe(2);
    proxy.set('forward');
    await expect.poll(async () => (await lost.redis.healthCheck()).status, { timeout: 5000 }).toBe('CONNECTED');
    finish[0]('late');
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(await survivor.queue.get(job.id)).toMatchObject({ status: 'running', attempts: 2, result: null });
    finish[1]('second');
    await expect.poll(async () => (await survivor.queue.get(job.id))!.result?.data).toBe('second');
    expect([...lost.changes, ...survivor.changes].filter(change => change.status === 'succeeded')).toHaveLength(1);
  }, 20_000);

  it('refuses a write that carries an old fencing token, even without an abort', async () => {
    const prefix = newPrefix();
    const { redis, queue } = redisQueue(prefix, [], { pollMs: 60_000, maxConcurrent: 1 });
    const { SCRIPTS } = await import('../src/storage/redis-job-scripts.js');
    const run = (name: keyof typeof SCRIPTS, ...args: Array<string | number>) => redis.evalScript(SCRIPTS[name], ['jobs:'], args) as Promise<any>;
    await run('submit', 'job-1', JSON.stringify({ id: 'job-1', experimentId: 'x', params: {}, correlationId: 'c' }), '{}', 'c', 'f', '', 1, 3, 3, 10);
    const [, , [, oldFence]] = await run('claim', 1, 3, 60_000, 1);
    await new Promise(resolve => setTimeout(resolve, 10));
    const [, lost, [, newFence]] = await run('claim', 60_000, 3, 60_000, 1);
    expect(lost).toHaveLength(1);
    expect(Number(newFence)).toBeGreaterThan(Number(oldFence));
    expect(await run('renew', 'job-1', oldFence, 60_000, '')).toBe(0);
    expect(await run('finish', 'job-1', oldFence, 'succeeded', 60_000, '"old"', '', '', '')).toBeNull();
    expect(await run('release', 'job-1', oldFence)).toBeNull();
    expect(await run('retry', 'job-1', oldFence, 1, 3, 3)).toBeNull();
    expect((await queue.get('job-1'))!.status).toBe('running');
    expect(await run('finish', 'job-1', newFence, 'succeeded', 60_000, '"new"', '', '', '')).not.toBeNull();
    expect((await queue.get('job-1'))!.result).toBe('new');
  });

  it('gives up on a job that takes every worker down', async () => {
    const prefix = newPrefix();
    const { redis, queue } = redisQueue(prefix, [], { pollMs: 60_000 });
    const { SCRIPTS } = await import('../src/storage/redis-job-scripts.js');
    await redis.evalScript(SCRIPTS.submit, ['jobs:'], ['job-1', JSON.stringify({ id: 'job-1', experimentId: 'x', params: {}, correlationId: 'c' }), '{}', 'c', 'f', '', 1, 3, 3, 10]);
    for (let claim = 0; claim < 5; claim++) {
      await redis.evalScript(SCRIPTS.claim, ['jobs:'], [1, 3, 60_000, 1]);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(await queue.get('job-1')).toMatchObject({ status: 'failed', attempts: 4, error: 'The worker stopped responding on every attempt' });
  });

  it('hands its jobs over at shutdown without waiting for the lease', async () => {
    const prefix = newPrefix();
    const work = heldWork();
    const leaving = redisQueue(prefix, [work.definition], { leaseMs: 60_000 });
    const { job } = (await leaving.queue.submit(work.definition, {}, 'c'))!;
    await expect.poll(() => work.calls.length).toBe(1);
    await leaving.queue.stop();
    const next = redisQueue(prefix, [work.definition], { leaseMs: 60_000 });
    await expect.poll(() => work.calls.length).toBe(2);
    work.calls[1].finish('done');
    await expect.poll(async () => (await next.queue.get(job.id))!).toMatchObject({ status: 'succeeded', attempts: 1 });
  });

  it('saves a result after a short outage', async () => {
    const prefix = newPrefix();
    const proxy = await startTcpProxy(redisUrl!, 6379);
    cleanups.push(() => proxy.close());
    const work = heldWork();
    const { queue, redis } = redisQueue(prefix, [work.definition], { leaseMs: 15_000 }, proxy.url);
    const { job } = (await queue.submit(work.definition, {}, 'c'))!;
    await expect.poll(() => work.calls.length).toBe(1);
    proxy.set('refuse');
    await expect.poll(async () => (await redis.healthCheck()).status).toBe('DISCONNECTED');
    work.calls[0].finish('kept');
    await expect(queue.get(job.id)).rejects.toThrow('Redis is configured but unavailable');
    proxy.set('forward');
    await expect.poll(async () => (await queue.get(job.id).catch(() => undefined))?.result?.data, { timeout: 10_000 }).toBe('kept');
    expect(work.calls).toHaveLength(1);
  }, 20_000);

  it('finishes a job once on the survivor when a real server process is killed', async () => {
    const prefix = newPrefix();
    const redis = new DualModeRedisAdapter(redisUrl, { keyPrefix: prefix });
    const start = async () => {
      const app = createApp(loadRuntimeConfig({ NODE_ENV: 'test', EXPERIMENT_JOBS_LEASE_MS: '1000', RATE_LIMIT_ENABLED: 'false' }), { redis });
      const server = createServer(app).listen(0, '127.0.0.1');
      await once(server, 'listening');
      cleanups.push(async () => {
        await app.shutdownCoordinator.triggerShutdown('MANUAL');
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await redis.close();
      });
      return { app, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/experiments/jobs` };
    };
    const env = { ...process.env, NODE_ENV: 'test', PORT: '0', REDIS_URL: redisUrl, REDIS_KEY_PREFIX: prefix, EXPERIMENT_JOBS_LEASE_MS: '1000', LOG_LEVEL: 'info' } as Record<string, string>;
    delete env.DATABASE_URL;
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    cleanups.push(() => { child.kill('SIGKILL'); });
    const port = await new Promise<string>((resolve, reject) => {
      let output = '';
      child.once('exit', () => reject(new Error(`The server ended: ${output}`)));
      child.stdout.on('data', chunk => { output += chunk; const match = /listening at http:\/\/[^"]*:(\d+)"/.exec(output); if (match) resolve(match[1]); });
    });
    const response = await fetch(`http://127.0.0.1:${port}/api/experiments/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ experimentId: 'locking-benchmark', params: { concurrency: 100 } }) });
    expect(response.status).toBe(202);
    const { job } = await response.json() as { job: JobView };
    const state = async () => (await redis.live(client => client.hmget(`jobs:job:${job.id}`, 'status', 'attempts')));
    await expect.poll(state, { interval: 2 }).toEqual(['running', '1']);
    child.kill('SIGKILL');
    await once(child, 'exit');
    expect(await state()).toEqual(['running', '1']);

    const { app, base } = await start();
    const finished: string[] = [];
    app.eventHub.subscribe(({ event, data }) => { const change = JSON.parse(data); if (event === 'job' && change.finishedAt) finished.push(change.id); });
    const read = async () => (await (await fetch(`${base}/${job.id}`)).json() as { job: JobView }).job;
    expect(await read()).toMatchObject({ id: job.id, status: 'running' });
    await expect.poll(read, { timeout: 20_000 }).toMatchObject({ status: 'succeeded', attempts: 2 });
    await expect.poll(() => finished).toEqual([job.id]);
  }, 40_000);

  it('answers 503 while Redis is down', async () => {
    const proxy = await startTcpProxy(redisUrl!, 6379);
    cleanups.push(() => proxy.close());
    proxy.set('refuse');
    const redis = new DualModeRedisAdapter(proxy.url, { keyPrefix: newPrefix() });
    const app = createApp(loadRuntimeConfig({ NODE_ENV: 'test' }), { redis });
    const server = createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(async () => { await app.shutdownCoordinator.triggerShutdown('MANUAL'); server.closeAllConnections(); server.close(); await redis.close(); });
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/experiments/jobs`, { headers: { accept: 'application/problem+json' } });
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).not.toBeNull();
    expect(await response.json()).toMatchObject({ detail: expect.not.stringContaining('127.0.0.1') });
  });
});
