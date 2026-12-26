/**
 * Idempotency Engine (Critical for Payments, Orders & Financial Systems)
 * Prevents duplicate processing from network timeouts, retry loops, or accidental double-submits.
 *
 * Mechanics:
 * 1. Checks `Idempotency-Key` header.
 * 2. If key exists in state 'PROCESSING': returns 409 Conflict (Concurrent in-flight duplicate).
 * 3. If key exists in state 'COMPLETED': returns cached original response with `X-Cache: IDEMPOTENT-HIT`.
 * 4. Otherwise: acquires atomic lock with TTL, executes operation, and caches response.
 */
import { createHash } from 'node:crypto';

export interface IdempotencyRecord {
  key: string;
  requestHash: string;
  status: 'PROCESSING' | 'COMPLETED';
  statusCode?: number;
  responseBody?: any;
  createdAt: number;
  expiresAt: number;
}

export class StorageFullError extends Error {}

/** The same for payloads that differ only in the order of their fields. */
export function hashPayload(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)).digest('hex');
}

export class IdempotencyStore {
  private records = new Map<string, IdempotencyRecord>();
  private readonly defaultTtlMs = 60 * 1000; // 60 seconds TTL

  constructor(private readonly maxRecords = 10_000) {}

  public size(): number {
    this.evictExpired();
    return this.records.size;
  }

  public acquireOrCheck(
    key: string,
    payload: any,
    { replayOnly = false } = {},
  ): { action: 'PROCEED' } | { action: 'RETURN_CACHED'; record: IdempotencyRecord } | { action: 'CONFLICT_IN_FLIGHT' } {
    this.evictExpired();

    const existing = this.records.get(key);
    if (!existing) {
      if (replayOnly) throw new StorageFullError('Order storage is full. Only existing keys can be replayed.');
      if (this.records.size >= this.maxRecords) {
        throw new StorageFullError('Idempotency storage is full. Retry after existing keys expire.');
      }
      // First time seeing this key: Mark as PROCESSING
      const createdAt = performance.timeOrigin + performance.now();
      this.records.set(key, {
        key,
        requestHash: hashPayload(payload),
        status: 'PROCESSING',
        createdAt,
        expiresAt: createdAt + this.defaultTtlMs,
      });
      return { action: 'PROCEED' };
    }

    if (existing.requestHash !== hashPayload(payload)) {
      throw new Error('422 Unprocessable: Idempotency key reused with different request payload!');
    }

    if (existing.status === 'PROCESSING') {
      return { action: 'CONFLICT_IN_FLIGHT' };
    }

    return { action: 'RETURN_CACHED', record: existing };
  }

  public saveResult(key: string, statusCode: number, responseBody: any): void {
    const record = this.records.get(key);
    if (record) {
      record.status = 'COMPLETED';
      record.statusCode = statusCode;
      record.responseBody = responseBody;
    }
  }

  private evictExpired(): void {
    const now = performance.timeOrigin + performance.now();
    for (const [key, record] of this.records.entries()) {
      // Fixed TTL, insertion order, and no refresh on replay keep expirations ordered.
      if (record.expiresAt > now) break;
      this.records.delete(key);
    }
  }

  public clear(): void {
    this.records.clear();
  }
}

export const globalIdempotencyStore = new IdempotencyStore();
