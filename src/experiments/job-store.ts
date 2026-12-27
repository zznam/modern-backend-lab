import type { Job, JobQueueOptions } from './jobs.js';
import type { ExperimentDefinition } from './registry.js';

export interface JobEntry {
  controller?: AbortController;
  done?: Promise<void>;
  retry?: NodeJS.Timeout;
  lastProgress?: number;
  client: string;
  sequence: number;
  job: Job;
  definition: ExperimentDefinition;
  rawParams: Record<string, any>;
  fingerprint: string;
  idempotencyKey: string | null;
}

/** Creation order drives pagination. Completion order drives retention, independently of dispatch. */
export class MemoryJobStore {
  private readonly entries = new Map<string, JobEntry>();
  private readonly byKey = new Map<string, JobEntry>();
  private readonly finished = new Map<JobEntry, number>();
  private nextExpiry = Infinity;

  constructor(private readonly options: Pick<JobQueueOptions, 'maxStored' | 'ttlMs'>, private readonly clock: () => number) {}

  all() {
    this.evictExpired();
    return this.entries.values();
  }

  get(id: string) {
    this.evictExpired();
    return this.entries.get(id);
  }

  getByKey(key: string) {
    this.evictExpired();
    return this.byKey.get(key);
  }

  /** Coalesced jobs share runner slots but each needs its own record. Never evict live work. */
  add(entry: JobEntry): boolean {
    this.evictExpired();
    if (this.entries.size >= this.options.maxStored) {
      const oldest = this.finished.keys().next().value;
      if (!oldest) return false;
      this.remove(oldest);
    }
    this.entries.set(entry.job.id, entry);
    if (entry.idempotencyKey) this.byKey.set(entry.idempotencyKey, entry);
    return true;
  }

  finish(entry: JobEntry): void {
    const now = this.clock();
    const expiresAt = now + this.options.ttlMs;
    entry.job.finishedAt = new Date(now).toISOString();
    this.finished.set(entry, expiresAt);
    this.nextExpiry = Math.min(this.nextExpiry, expiresAt);
  }

  private evictExpired(): void {
    const now = this.clock();
    // Polling a job should not scan the store. A wall-clock adjustment can reorder expirations.
    if (now < this.nextExpiry) return;
    this.nextExpiry = Infinity;
    for (const [entry, expiresAt] of this.finished) {
      if (expiresAt <= now) this.remove(entry);
      else this.nextExpiry = Math.min(this.nextExpiry, expiresAt);
    }
  }

  private remove(entry: JobEntry): void {
    this.finished.delete(entry);
    this.entries.delete(entry.job.id);
    if (entry.idempotencyKey) this.byKey.delete(entry.idempotencyKey);
  }
}
