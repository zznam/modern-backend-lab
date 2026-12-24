/**
 * Asynchronous experiment jobs with a bounded FIFO queue.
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
import { randomUUID } from 'node:crypto';
import type { ExperimentDefinition } from './registry.js';
import type { ExperimentBody, ExperimentRunner } from './runner.js';
import { controlValues } from './runner.js';

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'timeout';

export interface Job {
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
  maxStored: number;
  ttlMs: number;
  clock?: () => number;
  onChange?: (job: Job) => void;
}

export class ExperimentJobQueue {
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
  submit(definition: ExperimentDefinition, params: Record<string, any>, correlationId: string, idempotencyKey?: string): { job: JobView; created: boolean } | null {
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
    if (this.queue.length >= this.options.maxQueued && !this.runner.hasCapacity()) return null;

    const job: Job = {
      id: randomUUID(), experimentId: definition.id, status: 'queued', params: controlValues(definition, params),
      correlationId, createdAt: new Date(this.clock()).toISOString(), startedAt: null, finishedAt: null, cache: null, result: null, error: null,
    };
    const entry: Entry = { job, definition, rawParams: params, fingerprint, idempotencyKey: idempotencyKey ?? null, expiresAt: null };
    this.makeRoom();
    this.entries.set(job.id, entry);
    if (idempotencyKey) this.byKey.set(idempotencyKey, job.id);
    this.queue.push(entry);
    this.options.onChange?.(job);
    this.pump();
    return { job: this.view(entry), created: true };
  }

  get(id: string): JobView | undefined {
    this.evictExpired();
    const entry = this.entries.get(id);
    return entry ? this.view(entry) : undefined;
  }

  /** Starts queued jobs while slots are free. Slot accounting in the runner is synchronous. */
  private pump(): void {
    while (this.queue.length > 0 && this.runner.hasCapacity()) {
      const entry = this.queue.shift()!;
      void this.start(entry);
    }
  }

  private async start(entry: Entry): Promise<void> {
    const { job } = entry;
    job.status = 'running';
    job.startedAt = new Date(this.clock()).toISOString();
    this.options.onChange?.(job);
    const outcome = await this.runner.run(entry.definition, entry.rawParams, { correlationId: job.correlationId });
    if (outcome.kind === 'busy') {
      // A direct run took the slot first; wait at the front of the line.
      job.status = 'queued';
      job.startedAt = null;
      this.queue.unshift(entry);
      return;
    }
    job.finishedAt = new Date(this.clock()).toISOString();
    if (outcome.kind === 'ok') {
      job.status = 'succeeded';
      job.result = outcome.body;
      job.cache = outcome.cache;
    } else if (outcome.kind === 'timeout') {
      job.status = 'timeout';
      job.error = `Exceeded the ${outcome.timeoutMs} ms deadline`;
    } else {
      job.status = 'failed';
      job.error = 'Experiment failed; search the logs for this correlation ID';
    }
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
