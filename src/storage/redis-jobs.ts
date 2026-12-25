import { randomUUID } from 'node:crypto';
import type { DualModeRedisAdapter } from '../02-api-security-db/adapters/dual-mode-adapters.js';
import { RetryStrategies } from '../04-devops-reliability/resilience/retry-backoff.js';
import {
  canonicalJson, ClientQueueFull, finalState, IdempotencyConflictError, isTransient, MAX_RETRIES, nextProgress, PROGRESS_INTERVAL_MS,
  type Job, type JobListOptions, type JobQueue, type JobQueueOptions, type JobStatus, type JobView, type Progress,
} from '../experiments/jobs.js';
import type { ExperimentDefinition } from '../experiments/registry.js';
import { controlValues, type ExperimentRunner } from '../experiments/runner.js';
import { DependencyUnavailableError } from './postgres-errors.js';
import { SCRIPTS } from './redis-job-scripts.js';

const PREFIX = 'jobs:';
/** A job is given up after this many workers disappeared while running it, plus one. */
const MAX_LOST_WORKERS = 3;

type View = [job: string, status: JobStatus, sequence: string, createdAt: string, attempts: string, notBefore: string | null, startedAt: string | null,
  finishedAt: string | null, progress: string | null, cache: string | null, error: string | null, position: number | null, result: string | null];

export interface RedisJobOptions extends Omit<JobQueueOptions, 'clock'> {
  find(experimentId: string): ExperimentDefinition | undefined;
  /** How long a job stays with a worker that has stopped renewing it. */
  leaseMs: number;
  /** How often to look for jobs that other replicas accepted. */
  pollMs?: number;
}

interface Running { fence: string; controller: AbortController; leaseEnds: number; done: Promise<void> }

/**
 * The job queue for several replicas, kept in Redis. Any replica can accept, show, cancel or run a job.
 *
 * A worker claims a job with a lease and renews it while the job runs. If the worker dies, the lease
 * ends and another replica runs the job again. The old worker may only have been slow, so each claim
 * also gets a higher fencing token, and Redis refuses a result that carries an older one. A job can
 * therefore run more than once, but it finishes once.
 */
export class RedisJobQueue implements JobQueue {
  private readonly running = new Map<string, Running>();
  private readonly timer: NodeJS.Timeout;
  private waiting = 0;
  private claiming: Promise<void> | null = null;
  private claimAgain = false;
  private stopped = false;

  constructor(private readonly redis: DualModeRedisAdapter, private readonly runner: ExperimentRunner, private readonly options: RedisJobOptions) {
    runner.onSlotReleased(() => void this.claim());
    this.timer = setInterval(() => void this.claim(), options.pollMs ?? 500);
    this.timer.unref();
  }

  /** As of the last look at Redis, at most one poll ago. */
  queuedCount(): number { return this.waiting; }

  async submit(definition: ExperimentDefinition, params: Record<string, any>, correlationId: string, idempotencyKey?: string, client = 'local'): Promise<{ job: JobView; created: boolean } | null> {
    const { maxQueued, maxPerClient = 5, maxStored } = this.options;
    const id = randomUUID();
    const job = { id, experimentId: definition.id, params: controlValues(definition, params), correlationId };
    const [outcome, view] = await this.call<[string, View]>('submit', id, JSON.stringify(job), JSON.stringify(params), client,
      `${definition.id}?${canonicalJson(params)}`, idempotencyKey ?? '', this.stopped ? 0 : this.runner.freeSlots(), maxQueued, maxPerClient, maxStored);
    if (outcome === 'conflict') throw new IdempotencyConflictError('Idempotency-Key was already used for a different experiment request');
    if (outcome === 'client-full') throw new ClientQueueFull(`Per-client queue limit reached (${maxPerClient} waiting). Try again shortly.`);
    if (outcome === 'full') return null;
    if (outcome === 'created') {
      this.changed(view);
      void this.claim();
    }
    return { job: jobView(view), created: outcome === 'created' };
  }

  async get(id: string): Promise<JobView | undefined> {
    const view = await this.call<View | null>('get', id);
    return view ? jobView(view) : undefined;
  }

  async cancel(id: string): Promise<JobView | 'finished' | undefined> {
    const [outcome, view] = await this.call<[string, View]>('cancel', id, this.options.ttlMs);
    if (outcome === 'missing') return undefined;
    if (outcome === 'finished') return 'finished';
    // Another replica notices when it next renews its lease.
    this.running.get(id)?.controller.abort();
    this.changed(view);
    return jobView(view);
  }

  async list({ limit, cursor, status, experimentId }: JobListOptions) {
    const views = await this.call<View[]>('list', limit, cursor ?? '', status ?? '', experimentId ?? '');
    const page = views.slice(0, limit);
    return {
      jobs: page.map(view => {
        const { result: _result, ...summary } = jobView(view);
        return summary;
      }),
      nextCursor: views.length > limit ? page[page.length - 1][2] : null,
    };
  }

  /** Stops the jobs that run here and gives them back, so another replica can start them at once. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.claiming;
    const jobs = [...this.running];
    for (const [, { controller }] of jobs) controller.abort();
    await Promise.allSettled(jobs.map(([, { done }]) => done));
    await Promise.allSettled(jobs.map(async ([id, { fence }]) => {
      const view = await this.call<View | null>('release', id, fence);
      if (view) this.changed(view);
    }));
  }

  /** Takes waiting jobs while slots are free. Calls that arrive meanwhile lead to one more look. */
  private claim(): Promise<void> {
    this.claimAgain = true;
    this.claiming ??= (async () => {
      try {
        while (this.claimAgain && !this.stopped) {
          this.claimAgain = false;
          while (!this.stopped && await this.claimOne());
        }
      } catch { /* Redis is unavailable. The next poll tries again. */ }
      finally { this.claiming = null; }
    })();
    return this.claiming;
  }

  private async claimOne(): Promise<boolean> {
    const free = this.runner.freeSlots() > 0;
    const askedAt = Date.now();
    const [waiting, lost, claimed] = await this.call<[number, View[], [string, string, string, View] | null]>(
      'claim', this.options.leaseMs, MAX_LOST_WORKERS, this.options.ttlMs, free ? 1 : 0);
    this.waiting = waiting;
    for (const view of lost) this.changed(view);
    if (!claimed) return false;
    const [id, fence, raw, view] = claimed;
    this.changed(view);
    const entry: Running = { fence, controller: new AbortController(), leaseEnds: askedAt + this.options.leaseMs, done: Promise.resolve() };
    this.running.set(id, entry);
    // Takes its slot before this returns, so the next look sees the right number of free slots.
    entry.done = this.run(jobView(view), JSON.parse(raw), entry).catch(() => {}).finally(() => { if (this.running.get(id) === entry) this.running.delete(id); });
    return true;
  }

  private async run(job: JobView, params: Record<string, any>, entry: Running): Promise<void> {
    const { fence, controller } = entry;
    const { leaseMs, maxQueued, maxPerClient = 5, ttlMs } = this.options;
    let progress: Progress | null = null;
    const renew = async () => {
      const askedAt = Date.now();
      try {
        if (await this.call<number>('renew', job.id, fence, leaseMs, progress ? JSON.stringify(progress) : '')) entry.leaseEnds = askedAt + leaseMs;
        else controller.abort();
      } catch {
        // By now another replica may have the job, and this one could no longer save a result.
        if (Date.now() >= entry.leaseEnds) controller.abort();
      }
    };
    const renewal = setInterval(() => void renew(), Math.min(1000, leaseMs / 3));
    const definition = this.options.find(job.experimentId);
    let outcome;
    try {
      let reportedAt = Date.now();
      outcome = definition ? await this.runner.run(definition, params, {
        correlationId: job.correlationId, signal: controller.signal,
        progress: (done, total, label) => {
          const next = controller.signal.aborted ? null : nextProgress(progress, done, total, label);
          if (!next) return;
          progress = next;
          if (done !== total && Date.now() - reportedAt < PROGRESS_INTERVAL_MS) return;
          reportedAt = Date.now();
          void renew();
          this.options.onProgress?.(job.id, next);
        },
      }) : { kind: 'error' as const, error: new Error('This release does not have the experiment') };
    } finally { clearInterval(renewal); }
    if (controller.signal.aborted || outcome.kind === 'cancelled') return;

    if (outcome.kind === 'busy') return this.save(entry, 'release', job.id, fence).then(() => {});
    if (outcome.kind === 'error' && isTransient(outcome.error) && job.attempts <= MAX_RETRIES) {
      const wait = RetryStrategies.calculateFullJitter(job.attempts - 1);
      if (await this.save(entry, 'retry', job.id, fence, Math.round(wait), maxQueued, maxPerClient)) return;
    }
    const { status, result, cache, error } = finalState(outcome);
    await this.save(entry, 'finish', job.id, fence, status, ttlMs, result ? JSON.stringify(result) : '', cache ?? '', error ?? '', progress ? JSON.stringify(progress) : '');
  }

  /** Repeats a write through a short outage, for as long as the job is still this worker's. */
  private async save(entry: Running, name: 'finish' | 'release' | 'retry', ...args: Array<string | number>): Promise<boolean> {
    for (;;) {
      try {
        const view = await this.call<View | null>(name, ...args);
        if (view) this.changed(view);
        return view !== null;
      } catch (error) {
        if (Date.now() >= entry.leaseEnds) throw error;
        await new Promise(resolve => { setTimeout(resolve, 200).unref(); });
      }
    }
  }

  private changed(view: View): void { this.options.onChange?.(jobView(view)); }

  private async call<T>(name: keyof typeof SCRIPTS, ...args: Array<string | number>): Promise<T> {
    try { return await this.redis.evalScript(SCRIPTS[name], [PREFIX], args) as T; }
    catch (error) {
      // A script error is a bug here, not an outage.
      if ((error as Error).name === 'ReplyError') throw error;
      throw new DependencyUnavailableError('Redis is configured but unavailable', error);
    }
  }
}

function jobView([job, status, , createdAt, attempts, notBefore, startedAt, finishedAt, progress, cache, error, position, result]: View): JobView {
  const time = (ms: string | null) => ms === null ? null : new Date(Number(ms)).toISOString();
  return {
    ...JSON.parse(job) as Pick<Job, 'id' | 'experimentId' | 'params' | 'correlationId'>,
    status, attempts: Number(attempts), createdAt: time(createdAt)!, nextAttemptAt: status === 'queued' ? time(notBefore) : null,
    startedAt: time(startedAt), finishedAt: time(finishedAt), cache, error, position,
    progress: progress === null ? null : JSON.parse(progress), result: result === null ? null : JSON.parse(result),
  };
}
