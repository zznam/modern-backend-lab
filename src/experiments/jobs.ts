/**
 * Asynchronous experiment jobs with a bounded round-robin queue.
 *
 * `POST /api/experiments/run` refuses work with 429 when every slot is busy. A job instead waits
 * its turn: the caller gets 202 Accepted and a URL to poll, and the job starts as soon as a slot
 * frees. The queue is bounded, so a full queue still refuses with 429; that bound is what keeps
 * waiting time, and memory, finite.
 *
 * Finished jobs are kept for `ttlMs` and evicted oldest-first beyond `maxStored`. An
 * Idempotency-Key makes resubmission safe: the same key returns the same job, and reusing a key
 * for a different request is rejected.
 */
import { RetryStrategies } from '../04-devops-reliability/resilience/retry-backoff.js';
import { randomUUID } from 'node:crypto';
import type { ExperimentDefinition } from './registry.js';
import type { ExperimentBody, ExperimentRunner, RunOutcome } from './runner.js';
import { controlValues } from './runner.js';

export const jobStatuses = ['queued', 'running', 'succeeded', 'failed', 'timeout', 'cancelled'] as const;
export type JobStatus = typeof jobStatuses[number];
export class ClientQueueFull extends Error {}

export interface Progress { done: number; total: number; label: string }

export const MAX_RETRIES = 3;
export const PROGRESS_INTERVAL_MS = 250;

export function isTransient(error: unknown): boolean {
  return error instanceof Error && 'code' in error &&
    ['ECONNREFUSED', 'ETIMEDOUT', '40001', '40P01'].includes(String(error.code));
}

/** The progress to store, or null for a report that is invalid or comes after the last one. */
export function nextProgress(current: Progress | null, done: number, total: number, label: string): Progress | null {
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(done) || done < 0 || total <= 0 || done > total) return null;
  if (current && current.done === current.total) return null;
  return { done, total, label: label.slice(0, 160) };
}

/** How a job ends after a run that needs neither a new slot nor a retry. */
export function finalState(outcome: Exclude<RunOutcome, { kind: 'busy' | 'cancelled' }>): Pick<Job, 'result' | 'cache' | 'error'> & { status: JobStatus } {
  if (outcome.kind === 'ok') return { status: 'succeeded', result: outcome.body, cache: outcome.cache, error: null };
  if (outcome.kind === 'timeout') return { status: 'timeout', result: null, cache: null, error: `Exceeded the ${outcome.timeoutMs} ms deadline` };
  return { status: 'failed', result: null, cache: null, error: 'Experiment failed; search the logs for this correlation ID' };
}

export interface Job {
  progress: Progress | null;
  attempts: number;
  nextAttemptAt: string | null;
  id: string;
  experimentId: string;
  status: JobStatus;
  params: Record<string, number>;
  correlationId: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  cache: string | null;
  result: ExperimentBody | null;
  error: string | null;
}

export interface JobView extends Job {
  /** 1-based place in the queue while queued, otherwise null. */
  position: number | null;
}

interface Entry {
  controller?: AbortController;
  retry?: NodeJS.Timeout;
  lastProgress?: number;
  client: string;
  sequence: number;
  job: Job;
  definition: ExperimentDefinition;
  rawParams: Record<string, any>;
  fingerprint: string;
  idempotencyKey: string | null;
  expiresAt: number | null;
}

export class IdempotencyConflictError extends Error {}

export interface JobQueueOptions {
  maxQueued: number;
  maxPerClient?: number;
  maxStored: number;
  ttlMs: number;
  clock?: () => number;
  onProgress?: (id: string, progress: Progress) => void;
  onChange?: (job: Job) => void;
}

type MaybePromise<T> = T | Promise<T>;
export interface JobListOptions { limit: number; cursor?: number; status?: string; experimentId?: string }

/** Implemented in memory below, and in Redis for several replicas by `RedisJobQueue`. */
export interface JobQueue {
  queuedCount(): number;
  /** Null when the queue is full. */
  submit(definition: ExperimentDefinition, params: Record<string, any>, correlationId: string, idempotencyKey?: string, client?: string): MaybePromise<{ job: JobView; created: boolean } | null>;
  get(id: string): MaybePromise<JobView | undefined>;
  cancel(id: string): MaybePromise<JobView | 'finished' | undefined>;
  list(options: JobListOptions): MaybePromise<{ jobs: Array<Omit<JobView, 'result'>>; nextCursor: string | null }>;
}

export class ExperimentJobQueue implements JobQueue {
  private sequence = 0;
  private lastClient?: string;
  private readonly entries = new Map<string, Entry>();
  private readonly byKey = new Map<string, string>();
  private readonly queue: Entry[] = [];
  private readonly clock: () => number;

  constructor(private readonly runner: ExperimentRunner, private readonly options: JobQueueOptions) {
    this.clock = options.clock ?? Date.now;
    runner.onSlotReleased(() => this.pump());
  }

  queuedCount(): number {
    return this.queue.length;
  }

  /**
   * Accepts a job, or returns null when the queue is full. With a known Idempotency-Key the
   * existing job is returned and `created` is false.
   */
  submit(definition: ExperimentDefinition, params: Record<string, any>, correlationId: string, idempotencyKey?: string, client = 'local'): { job: JobView; created: boolean } | null {
    this.evictExpired();
    const fingerprint = `${definition.id}?${canonicalJson(params)}`;
    if (idempotencyKey) {
      const existingId = this.byKey.get(idempotencyKey);
      const existing = existingId ? this.entries.get(existingId) : undefined;
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new IdempotencyConflictError('Idempotency-Key was already used for a different experiment request');
        return { job: this.view(existing), created: false };
      }
    }
    if (!this.runner.hasCapacity()) {
      const limit = this.options.maxPerClient ?? 5;
      if (this.queue.filter(entry => entry.client === client).length >= limit) {
        throw new ClientQueueFull(`Per-client queue limit reached (${limit} waiting). Try again shortly.`);
      }
      if (this.queue.length >= this.options.maxQueued) return null;
    }

    const job: Job = {
      attempts: 0, nextAttemptAt: null, progress: null,
      id: randomUUID(), experimentId: definition.id, status: 'queued', params: controlValues(definition, params),
      correlationId, createdAt: new Date(this.clock()).toISOString(), startedAt: null, finishedAt: null, cache: null, result: null, error: null,
    };
    const entry: Entry = { sequence: ++this.sequence, client, job, definition, rawParams: params, fingerprint, idempotencyKey: idempotencyKey ?? null, expiresAt: null };
    this.makeRoom();
    this.entries.set(job.id, entry);
    if (idempotencyKey) this.byKey.set(idempotencyKey, job.id);
    this.enqueue(entry);
    this.options.onChange?.(job);
    this.pump();
    return { job: this.view(entry), created: true };
  }

  get(id: string): JobView | undefined {
    this.evictExpired();
    const entry = this.entries.get(id);
    return entry ? this.view(entry) : undefined;
  }

  cancel(id: string): JobView | 'finished' | undefined {
    this.evictExpired();
    const entry = this.entries.get(id);
    if (!entry) return;
    if (entry.expiresAt !== null) return 'finished';
    const index = this.queue.indexOf(entry);
    if (index !== -1) this.queue.splice(index, 1);
    clearTimeout(entry.retry);
    entry.job.nextAttemptAt = null;
    entry.job.status = 'cancelled';
    entry.job.finishedAt = new Date(this.clock()).toISOString();
    entry.expiresAt = this.clock() + this.options.ttlMs;
    entry.controller?.abort();
    this.options.onChange?.(entry.job);
    return this.view(entry);
  }

  list(options: JobListOptions) {
    this.evictExpired();
    // A creation sequence survives timestamp collisions and changes of status.
    const entries = [...this.entries.values()].reverse().filter(({ job, sequence }) =>
      (options.cursor === undefined || sequence < options.cursor) &&
      (!options.status || job.status === options.status) &&
      (!options.experimentId || job.experimentId === options.experimentId));
    const page = entries.slice(0, options.limit);
    return {
      jobs: page.map(entry => {
        const { result: _result, ...summary } = this.view(entry);
        return summary;
      }),
      nextCursor: entries.length > page.length ? String(page[page.length - 1].sequence) : null,
    };
  }

  // Materialize the schedule so positions reflect the same order as dispatch.
  private enqueue(entry: Entry) {
    const groups = new Map<string, Entry[]>();
    for (const pending of [...this.queue, entry]) {
      const group = groups.get(pending.client);
      if (group) group.push(pending);
      else groups.set(pending.client, [pending]);
    }
    const previous = this.lastClient;
    if (previous && groups.has(previous)) {
      const group = groups.get(previous)!;
      groups.delete(previous);
      groups.set(previous, group);
    }
    this.queue.length = 0;
    for (let round = 0; groups.size; round++) {
      for (const [client, group] of groups) {
        this.queue.push(group[round]);
        if (round + 1 === group.length) groups.delete(client);
      }
    }
  }

  /** Starts queued jobs while slots are free. Slot accounting in the runner is synchronous. */
  private pump(): void {
    while (this.queue.length > 0 && this.runner.hasCapacity()) {
      // Backoff counts against queue limits but never holds a runner slot.
      const index = this.queue.findIndex(pending => !pending.retry);
      if (index < 0) return;
      const [entry] = this.queue.splice(index, 1);
      this.lastClient = entry.client;
      void this.start(entry);
    }
  }

  private async start(entry: Entry): Promise<void> {
    const { job } = entry;
    const controller = new AbortController();
    entry.controller = controller;
    job.attempts++;
    job.nextAttemptAt = null;
    job.progress = null;
    entry.lastProgress = this.clock();
    job.status = 'running';
    job.startedAt = new Date(this.clock()).toISOString();
    this.options.onChange?.(job);
    const outcome = await this.runner.run(entry.definition, entry.rawParams, {
      correlationId: job.correlationId, signal: controller.signal,
      progress: (done, total, label) => {
        if (entry.controller !== controller || controller.signal.aborted || job.status !== 'running') return;
        const next = nextProgress(job.progress, done, total, label);
        if (!next) return;
        job.progress = next;
        const now = this.clock();
        if (done === total || now - entry.lastProgress! >= PROGRESS_INTERVAL_MS) {
          entry.lastProgress = now;
          this.options.onProgress?.(job.id, job.progress);
        }
      },
    });
    entry.controller = undefined;
    if (entry.expiresAt !== null || outcome.kind === 'cancelled') return;
    if (outcome.kind === 'busy') {
      // A direct run took the slot first; wait at the front of the line.
      job.status = 'queued';
      job.attempts--;
      job.startedAt = null;
      this.queue.unshift(entry);
      return;
    }
    if (outcome.kind === 'error' && isTransient(outcome.error) && job.attempts <= MAX_RETRIES &&
        this.queue.length < this.options.maxQueued &&
        this.queue.filter(item => item.client === entry.client).length < (this.options.maxPerClient ?? 5)) {
      const wait = RetryStrategies.calculateFullJitter(job.attempts - 1);
      job.status = 'queued';
      job.nextAttemptAt = new Date(this.clock() + wait).toISOString();
      entry.retry = setTimeout(() => {
        entry.retry = undefined;
        job.nextAttemptAt = null;
        this.pump();
      }, wait);
      this.enqueue(entry);
      this.options.onChange?.(job);
      return;
    }
    job.finishedAt = new Date(this.clock()).toISOString();
    Object.assign(job, finalState(outcome));
    entry.expiresAt = this.clock() + this.options.ttlMs;
    this.options.onChange?.(job);
  }

  private view(entry: Entry): JobView {
    const index = this.queue.indexOf(entry);
    return { ...entry.job, position: index === -1 ? null : index + 1 };
  }

  private evictExpired(): void {
    const now = this.clock();
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt !== null && entry.expiresAt <= now) this.remove(id, entry);
    }
  }

  /** Keeps the store within maxStored by dropping the oldest finished jobs. */
  private makeRoom(): void {
    if (this.entries.size < this.options.maxStored) return;
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt === null) continue;
      this.remove(id, entry);
      if (this.entries.size < this.options.maxStored) return;
    }
  }

  private remove(id: string, entry: Entry): void {
    this.entries.delete(id);
    if (entry.idempotencyKey && this.byKey.get(entry.idempotencyKey) === id) this.byKey.delete(entry.idempotencyKey);
  }
}

/** JSON with object keys sorted at every level, so equal requests produce equal fingerprints. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
