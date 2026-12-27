import { LabWorkers } from './lab-workers.js';
/**
 * Runs experiments with admission control, deadlines, result caching and a run history.
 *
 * - Concurrency: at most `maxConcurrent` computations run at once. A slot is released only when the
 *   computation itself settles, even after its deadline has passed, so a timed-out run still counts
 *   against capacity while it keeps using CPU.
 * - Deadlines: a run that takes longer than `timeoutMs` returns `timeout` to the caller.
 * - Caching: deterministic experiments are cached by their controls in an LRU cache. A hit takes no
 *   slot, so cached results stay available while live labs saturate the server. A cache shared
 *   between replicas is asked next, inside the slot, before the experiment is computed.
 * - History: the latest runs, including refused ones, are kept in a ring buffer.
 */
import { createHash } from 'node:crypto';
import { LRUCache, RingBuffer } from '../01-runtime-systems/data-structures/data-structures.js';
import type { ExperimentContext, ExperimentDefinition } from './registry.js';

export type CacheStatus = 'HIT' | 'COALESCED' | 'MISS' | 'BYPASS';

export interface ExperimentBody {
  experimentId: string;
  executionDurationMs: number;
  data: unknown;
}

export interface ModelResult {
  body: ExperimentBody;
  etag: string;
}

/** A second cache behind the one in this process. Neither method may throw. */
export interface SharedResultCache {
  get(key: string): Promise<ModelResult | null>;
  put(key: string, result: ModelResult): Promise<void>;
}

interface Computation {
  controller: AbortController;
  promise: Promise<{ result: ModelResult; shared: boolean }>;
  waiters: number;
  settled: boolean;
}

export type RunOutcome =
  | { kind: 'ok'; body: ExperimentBody; etag: string; cache: CacheStatus }
  | { kind: 'cancelled' }
  | { kind: 'busy' }
  | { kind: 'timeout'; timeoutMs: number }
  | { kind: 'error'; error: unknown };

export interface HistoryEntry {
  experimentId: string;
  outcome: 'cancelled' | 'ok' | 'busy' | 'timeout' | 'error';
  cache: CacheStatus | null;
  durationMs: number;
  correlationId: string;
  params: Record<string, number>;
  finishedAt: string;
}

export interface RunnerOptions {
  workerEntry?: URL;
  maxConcurrent: number;
  timeoutMs: number;
  cacheEntries: number;
  historySize: number;
  sharedCache?: SharedResultCache;
  onFinish?: (entry: HistoryEntry, computeSeconds: number | null) => void;
}

/** The controls an experiment reads, with their values, in a stable key order. */
export function controlValues(definition: ExperimentDefinition, params: Record<string, any>): Record<string, number> {
  const values: Record<string, number> = {};
  for (const name of [...definition.controls].sort()) {
    if (typeof params[name] === 'number') values[name] = params[name];
  }
  return values;
}

export function etagFor(experimentId: string, data: unknown): string {
  return `"${createHash('sha256').update(experimentId).update('\0').update(JSON.stringify(data) ?? 'undefined').digest('base64url').slice(0, 27)}"`;
}

export class ExperimentRunner {
  private active = 0;
  private exclusive = false;
  private wakeExclusive?: () => void;
  private readonly workers: LabWorkers;
  private readonly cache: LRUCache<string, ModelResult>;
  private readonly running = new Map<string, Computation>();
  private readonly history: RingBuffer<HistoryEntry>;
  private readonly slotListeners = new Set<() => void>();

  constructor(private readonly options: RunnerOptions) {
    this.workers = new LabWorkers(options.maxConcurrent, options.workerEntry);
    this.cache = new LRUCache(options.cacheEntries);
    this.history = new RingBuffer(options.historySize);
  }

  closeWorkers() { return this.workers.close(); }

  activeRuns(): number {
    return this.active;
  }

  freeSlots(): number {
    return this.exclusive ? 0 : Math.max(0, this.options.maxConcurrent - this.active);
  }

  hasCapacity(): boolean {
    return this.freeSlots() > 0;
  }

  /** Called whenever a computation settles and frees its slot. */
  onSlotReleased(listener: () => void): () => void {
    this.slotListeners.add(listener);
    return () => { this.slotListeners.delete(listener); };
  }

  cachedResults(): number {
    return this.cache.size();
  }

  /** Newest first. */
  recent(limit: number): HistoryEntry[] {
    return this.history.toArray().reverse().slice(0, limit);
  }

  /** Reserve a single admission slot and one deadline for the entire series. */
  sweep(definition: ExperimentDefinition, control: string, points: Record<string, number>[], context: ExperimentContext) {
    if (!definition.deterministic || !definition.controls.includes(control) || !points.length || points.length > 50) {
      throw new RangeError('Invalid experiment sweep');
    }
    return this.run({
      ...definition, deterministic: false, isolation: 'main',
      run: async (_, task) => {
        const series = [];
        for (const point of points) {
          task.signal!.throwIfAborted();
          const key = this.cacheKey(definition, point);
          let result = this.cache.get(key);
          if (!result) {
            result = await this.evaluate(definition, point, task, task.signal!, performance.now());
            task.signal!.throwIfAborted();
            this.cache.put(key, result);
          }
          const data = result.body.data as { metrics: unknown[] };
          series.push({ value: point[control], metrics: data.metrics });
        }
        return { control, series };
      },
    }, {}, context);
  }

  private cacheKey(definition: ExperimentDefinition, params: Record<string, unknown>) {
    return definition.id + '?' + JSON.stringify(controlValues(definition, params));
  }

  private async evaluate(definition: ExperimentDefinition, params: Record<string, unknown>,
    context: ExperimentContext, signal: AbortSignal, started: number): Promise<ModelResult> {
    const data = definition.isolation === 'worker'
      ? await this.workers.run(definition.id, params, signal)
      : await definition.run(params, { ...context, signal });
    const body = { experimentId: definition.id, executionDurationMs: round(performance.now() - started), data };
    return { body, etag: etagFor(definition.id, data) };
  }

  async run(definition: ExperimentDefinition, params: Record<string, any>, context: ExperimentContext): Promise<RunOutcome> {
    const started = performance.now();
    const controls = controlValues(definition, params);
    const record = (outcome: HistoryEntry['outcome'], cache: CacheStatus | null, computeSeconds: number | null) => {
      const entry: HistoryEntry = {
        experimentId: definition.id, outcome, cache, durationMs: round(performance.now() - started),
        correlationId: context.correlationId, params: controls, finishedAt: new Date().toISOString(),
      };
      this.history.enqueue(entry);
      this.options.onFinish?.(entry, computeSeconds);
    };

    const cancelled = (): RunOutcome => {
      record('cancelled', null, null);
      return { kind: 'cancelled' };
    };
    if (context.signal?.aborted) return cancelled();
    const key = definition.deterministic ? this.cacheKey(definition, params) : null;
    const cached = key ? this.cache.get(key) : undefined;
    if (cached) {
      record('ok', 'HIT', null);
      return { kind: 'ok', ...cached, cache: 'HIT' };
    }

    const pending = key ? this.running.get(key) : undefined;
    if (!pending && !this.hasCapacity()) {
      record('busy', null, null);
      return { kind: 'busy' };
    }
    // Start the timer before invoking the lab. Synchronous work can delay the timer
    // callback, so verify elapsed time again before accepting or caching a result.
    const expired = Symbol('deadline');
    const overdue = () => performance.now() - started >= this.options.timeoutMs;
    const timeout = (): RunOutcome => {
      record('timeout', null, null);
      return { kind: 'timeout', timeoutMs: this.options.timeoutMs };
    };
    let timer: NodeJS.Timeout | undefined;
    const stopped = Symbol('cancelled');
    let stop: () => void;
    const deadline = new Promise<typeof expired | typeof stopped>(resolve => {
      stop = () => resolve(stopped);
      context.signal?.addEventListener('abort', stop, { once: true });
      timer = setTimeout(() => resolve(expired), this.options.timeoutMs);
    });
    const computation = pending ?? this.compute(definition, params, context, started, key);
    computation.waiters++;
    try {
      const settled = await Promise.race([computation.promise, deadline]);
      if (settled === stopped) return cancelled();
      if (settled === expired || overdue()) return timeout();
      const { result, shared } = settled;
      // Only an on-time waiter may publish the result, even if the initiator timed out.
      if (key && !this.cache.get(key)) {
        this.cache.put(key, result);
        if (!shared) void this.options.sharedCache?.put(key, result);
      }
      const cache = pending ? 'COALESCED' : shared ? 'HIT' : key ? 'MISS' : 'BYPASS';
      record('ok', cache, pending || shared ? null : result.body.executionDurationMs / 1000);
      return { kind: 'ok', ...result, cache };
    } catch (error) {
      if (overdue()) return timeout();
      record('error', null, null);
      return { kind: 'error', error };
    } finally {
      clearTimeout(timer);
      context.signal?.removeEventListener('abort', stop!);
      computation.waiters--;
      // Each caller has a deadline. A remaining coalesced caller still owns the work.
      if (!computation.settled && !computation.waiters) {
        if (key && this.running.get(key) === computation) this.running.delete(key);
        computation.controller.abort();
      }
      if (key && computation.settled && !computation.waiters && this.running.get(key) === computation) {
        this.running.delete(key);
      }
    }
  }

  private compute(definition: ExperimentDefinition, params: Record<string, any>, context: ExperimentContext,
    started: number, key: string | null): Computation {
    // Reserve one exclusive turn before waiting so new work cannot starve it.
    // Waiting is covered by this caller's existing deadline.
    if (definition.exclusive) this.exclusive = true;
    const waiting = definition.exclusive && this.active > 0;
    if (!waiting) this.active++;
    let admitted = !waiting;
    const controller = new AbortController();
    const promise = (async () => {
      if (waiting) {
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(controller.signal.reason);
          this.wakeExclusive = () => {
            controller.signal.removeEventListener('abort', abort);
            resolve();
          };
          controller.signal.addEventListener('abort', abort, { once: true });
        });
        controller.signal.throwIfAborted();
        this.active++;
        admitted = true;
      }
      const known = key && this.options.sharedCache ? await this.options.sharedCache.get(key) : null;
      if (known) return { result: known, shared: true };
      controller.signal.throwIfAborted();
      return { result: await this.evaluate(definition, params, context, controller.signal, started), shared: false };
    })();
    const computation: Computation = { controller, promise, waiters: 0, settled: false };
    if (key) this.running.set(key, computation);
    const release = (succeeded: boolean) => {
      if (admitted) this.active--;
      if (definition.exclusive) {
        this.exclusive = false;
        this.wakeExclusive = undefined;
      } else if (this.active === 0) {
        this.wakeExclusive?.();
      }
      computation.settled = true;
      // Keep a successful result joinable until the waiters can publish it.
      // If all callers timed out or the work failed, allow a fresh retry.
      if (key && this.running.get(key) === computation && (!succeeded || !computation.waiters)) this.running.delete(key);
      for (const listener of this.slotListeners) listener();
    };
    promise.then(() => release(true), () => release(false));
    return computation;
  }
}

function round(ms: number): number {
  return Math.round(ms * 100) / 100;
}
