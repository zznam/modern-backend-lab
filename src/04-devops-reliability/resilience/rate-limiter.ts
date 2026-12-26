/**
 * Resiliency & Fault Tolerance: Rate Limiting Algorithms
 * Demonstrates:
 * 1. Token Bucket Algorithm (Supports smooth traffic with burst capacity)
 * 2. Sliding Window Counter Algorithm (Prevents boundary stampedes of fixed windows)
 */

// ========================================================
// 1. TOKEN BUCKET ALGORITHM
// ========================================================
export class TokenBucketRateLimiter {
  private capacity: number;
  private refillRatePerSec: number;
  private tokens: number;
  private lastRefillTimestamp: number;

  constructor(capacity: number, refillRatePerSec: number, private readonly clock: () => number = () => Date.now()) {
    if (!Number.isFinite(capacity) || capacity <= 0 || !Number.isFinite(refillRatePerSec) || refillRatePerSec <= 0) throw new Error('Capacity and refill rate must be finite and positive');
    this.capacity = capacity;
    this.refillRatePerSec = refillRatePerSec;
    this.tokens = capacity;
    this.lastRefillTimestamp = this.clock();
  }

  private refill(): void {
    const now = this.clock();
    const elapsedSeconds = Math.max(0, now - this.lastRefillTimestamp) / 1000;
    const tokensToAdd = elapsedSeconds * this.refillRatePerSec;

    this.tokens = Math.min(this.capacity, this.tokens + tokensToAdd);
    this.lastRefillTimestamp = now;
  }

  public allowRequest(tokensRequired = 1): { allowed: boolean; remainingTokens: number } {
    if (!Number.isFinite(tokensRequired) || tokensRequired <= 0) throw new Error('Required tokens must be finite and positive');
    this.refill();

    if (this.tokens >= tokensRequired) {
      this.tokens -= tokensRequired;
      return { allowed: true, remainingTokens: Math.floor(this.tokens) };
    }

    return { allowed: false, remainingTokens: Math.floor(this.tokens) };
  }
}

// ========================================================
// 2. SLIDING WINDOW LOG / COUNTER ALGORITHM
// ========================================================
export class SlidingWindowRateLimiter {
  private windowSizeMs: number;
  private maxRequests: number;
  private requestTimestamps = new Map<string, number[]>(); // clientId -> timestamps[]

  constructor(windowSizeMs = 60000, maxRequests = 100) {
    if (!Number.isSafeInteger(windowSizeMs) || windowSizeMs <= 0 || !Number.isSafeInteger(maxRequests) || maxRequests <= 0) throw new Error('Window and request limit must be positive integers');
    this.windowSizeMs = windowSizeMs;
    this.maxRequests = maxRequests;
  }

  public cleanupStale(now = Date.now()): number {
    const windowStart = now - this.windowSizeMs;
    let evicted = 0;
    for (const [id, timestamps] of this.requestTimestamps.entries()) {
      const active = timestamps.filter((t) => t > windowStart);
      if (active.length === 0) {
        this.requestTimestamps.delete(id);
        evicted++;
      } else if (active.length !== timestamps.length) {
        this.requestTimestamps.set(id, active);
      }
    }
    return evicted;
  }

  public allowRequest(clientId: string): {
    allowed: boolean;
    currentCount: number;
    limit: number;
    resetInSeconds: number;
  } {
    const now = Date.now();
    const windowStart = now - this.windowSizeMs;

    // Opportunistically prune stale clients if map becomes large
    if (this.requestTimestamps.size > 500) {
      this.cleanupStale(now);
    }

    let timestamps = this.requestTimestamps.get(clientId) || [];

    // Evict timestamps older than sliding window
    timestamps = timestamps.filter((t) => t > windowStart);

    if (timestamps.length < this.maxRequests) {
      timestamps.push(now);
      this.requestTimestamps.set(clientId, timestamps);
      return {
        allowed: true,
        currentCount: timestamps.length,
        limit: this.maxRequests,
        resetInSeconds: Math.ceil((timestamps[0] + this.windowSizeMs - now) / 1000),
      };
    }

    this.requestTimestamps.set(clientId, timestamps);
    return {
      allowed: false,
      currentCount: timestamps.length,
      limit: this.maxRequests,
      resetInSeconds: Math.ceil((timestamps[0] + this.windowSizeMs - now) / 1000),
    };
  }
}
