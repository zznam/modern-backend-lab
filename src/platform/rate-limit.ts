/**
 * Per-client token-bucket rate limiting with standard RateLimit response headers.
 *
 * Buckets live in a bounded LRU cache, so a flood of distinct client addresses cannot grow memory
 * without limit: the least recently seen client is forgotten and starts again with a full bucket.
 */
import type { Request, RequestHandler } from 'express';
import { LRUCache } from '../01-runtime-systems/data-structures/data-structures.js';
import { sendProblem } from './problem-details.js';

export type Clock = () => number;

/** A token bucket whose clock is injected, so tests and simulations control time. */
export class Bucket {
  private tokens: number;
  private updatedAt: number;

  constructor(readonly capacity: number, readonly refillPerSecond: number, private readonly clock: Clock = Date.now) {
    this.tokens = capacity;
    this.updatedAt = clock();
  }

  private refill(): void {
    const now = this.clock();
    this.tokens = Math.min(this.capacity, this.tokens + (Math.max(0, now - this.updatedAt) / 1000) * this.refillPerSecond);
    this.updatedAt = now;
  }

  /** Takes one token if available. `retryAfterSeconds` says when the next token arrives. */
  take(): { allowed: boolean; remaining: number; retryAfterSeconds: number; resetSeconds: number } {
    this.refill();
    const allowed = this.tokens >= 1;
    if (allowed) this.tokens -= 1;
    const deficit = Math.max(0, 1 - this.tokens);
    return {
      allowed,
      remaining: Math.floor(this.tokens),
      retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil(deficit / this.refillPerSecond)),
      resetSeconds: Math.ceil((this.capacity - this.tokens) / this.refillPerSecond),
    };
  }
}

export interface RateLimiterOptions {
  burst: number;
  refillPerSecond: number;
  maxClients: number;
  clock?: Clock;
  keyFor?: (req: Request) => string;
  /** Requests for which this returns true are neither counted nor limited. */
  skip?: (req: Request) => boolean;
  onReject?: (req: Request) => void;
}

export function createRateLimiter(options: RateLimiterOptions): RequestHandler & { trackedClients(): number } {
  const buckets = new LRUCache<string, Bucket>(options.maxClients);
  const keyFor = options.keyFor ?? (req => req.ip ?? req.socket.remoteAddress ?? 'unknown');
  // IETF draft-ietf-httpapi-ratelimit-headers: the policy names the quota and its window in seconds.
  const windowSeconds = Math.max(1, Math.ceil(options.burst / options.refillPerSecond));
  const policy = `"burst";q=${options.burst};w=${windowSeconds}`;

  const handler: RequestHandler = (req, res, next) => {
    if (options.skip?.(req)) return next();
    const key = keyFor(req);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = new Bucket(options.burst, options.refillPerSecond, options.clock);
      buckets.put(key, bucket);
    }
    const result = bucket.take();
    res.setHeader('RateLimit-Policy', policy);
    res.setHeader('RateLimit', `"burst";r=${result.remaining};t=${result.resetSeconds}`);
    if (result.allowed) return next();
    options.onReject?.(req);
    res.setHeader('Retry-After', String(result.retryAfterSeconds));
    sendProblem(req, res, 429, 'rate-limited', `Rate limit exceeded. Retry in ${result.retryAfterSeconds} second(s).`);
  };
  return Object.assign(handler, { trackedClients: () => buckets.size() });
}
