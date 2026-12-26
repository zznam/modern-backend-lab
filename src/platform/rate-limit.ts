/**
 * Per-client token-bucket rate limiting with standard RateLimit response headers.
 *
 * Buckets live in a bounded LRU cache, so a flood of distinct client addresses cannot grow memory
 * without limit: the least recently seen client is forgotten and starts again with a full bucket.
 */
import { isIPv6 } from 'node:net';
import type { Request, RequestHandler, Response } from 'express';
import { LRUCache } from '../01-runtime-systems/data-structures/data-structures.js';
import { sendProblem } from './problem-details.js';
import { CircuitBreaker } from '../04-devops-reliability/resilience/circuit-breaker.js';

export type Clock = () => number;

export interface TakeResult { allowed: boolean; remaining: number; retryAfterSeconds: number; resetSeconds: number }

/** Derives the response fields from the tokens left after one attempt to take `cost` tokens. */
export function takeResult(allowed: boolean, tokens: number, capacity: number, refillPerSecond: number, cost = 1): TakeResult {
  const deficit = Math.max(0, cost - tokens);
  return {
    allowed,
    remaining: Math.floor(tokens),
    retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil(deficit / refillPerSecond)),
    resetSeconds: Math.ceil((capacity - tokens) / refillPerSecond),
  };
}

/** A bucket store shared between processes, such as Redis. */
export interface SharedBucketStore {
  take(key: string, capacity: number, refillPerSecond: number, cost: number): Promise<TakeResult>;
}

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

  /** Takes `cost` tokens, or none if there are too few. `retryAfterSeconds` says when there will be enough. */
  take(cost = 1): TakeResult {
    this.refill();
    const allowed = this.tokens >= cost;
    if (allowed) this.tokens -= cost;
    return takeResult(allowed, this.tokens, this.capacity, this.refillPerSecond, cost);
  }
}

export interface Budget { readonly burst: number; readonly refillPerSecond: number }

export interface RateLimiterOptions {
  burst: number;
  refillPerSecond: number;
  maxClients: number;
  clock?: Clock;
  keyFor?: (req: Request, res: Response) => string;
  /** A budget other than the default. It must stay the same for a given key. */
  budgetFor?: (req: Request, res: Response) => Budget | undefined;
  /** Tokens that a request takes; 1 by default. */
  costOf?: (req: Request) => number;
  /** Requests for which this returns true are neither counted nor limited. */
  skip?: (req: Request) => boolean;
  onReject?: (req: Request, res: Response, key: string) => void;
  /**
   * Shared store. When it fails, the limiter falls back to this process's own buckets, and a
   * circuit breaker skips the store for `storeRetryMs` so each request does not wait on a dead
   * dependency. Failing open to local limits keeps the API available and still bounded.
   */
  store?: SharedBucketStore;
  storeRetryMs?: number;
  onStoreFallback?: () => void;
}

/**
 * One name for each client network. An IPv6 subscriber usually controls a whole /64, so limits per
 * full address would not limit anyone there. IPv4 clients of a dual-stack socket lose their prefix.
 */
export function clientAddress(address: string | undefined): string {
  if (!address) return 'unknown';
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) return mapped;
  const bare = address.split('%')[0]!;
  if (!isIPv6(bare)) return address;
  // The URL parser writes every IPv6 address in one short form.
  const [head, tail] = new URL(`http://[${bare}]`).hostname.slice(1, -1).split('::');
  const groups = head ? head.split(':') : [];
  const rest = tail ? tail.split(':') : [];
  if (tail !== undefined) groups.push(...Array<string>(8 - groups.length - rest.length).fill('0'), ...rest);
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/** Who a limit applies to: the API key when there is one, else the client's network. */
export function callerKey(req: Request, res: Response): string {
  const id = res.locals.access?.key?.id;
  return id ? `key:${id}` : clientAddress(req.ip ?? req.socket.remoteAddress);
}

export function createRateLimiter(options: RateLimiterOptions): RequestHandler & { trackedClients(): number } {
  const buckets = new LRUCache<string, Bucket>(options.maxClients);
  const keyFor = options.keyFor ?? callerKey;
  // IETF draft-ietf-httpapi-ratelimit-headers: the policy names the quota and its window in seconds.
  const policyOf = ({ burst, refillPerSecond }: Budget) => `"burst";q=${burst};w=${Math.max(1, Math.ceil(burst / refillPerSecond))}`;

  const takeLocal = (key: string, budget: Budget, cost: number): TakeResult => {
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = new Bucket(budget.burst, budget.refillPerSecond, options.clock);
      buckets.put(key, bucket);
    }
    return bucket.take(cost);
  };
  const breaker = new CircuitBreaker(1, options.storeRetryMs ?? 5000, 1);
  const store = options.store;
  const take = store
    ? async (key: string, budget: Budget, cost: number) => (await breaker.execute(
      () => store.take(key, budget.burst, budget.refillPerSecond, cost),
      async () => { options.onStoreFallback?.(); return takeLocal(key, budget, cost); },
    )).result
    : takeLocal;

  const handler: RequestHandler = async (req, res, next) => {
    if (options.skip?.(req)) return next();
    const budget = options.budgetFor?.(req, res) ?? options;
    // A request may never cost more than a full bucket, or it could not succeed at all.
    const cost = Math.min(options.costOf?.(req) ?? 1, budget.burst);
    const key = keyFor(req, res);
    const result = await take(key, budget, cost);
    res.setHeader('RateLimit-Policy', policyOf(budget));
    res.setHeader('RateLimit', `"burst";r=${result.remaining};t=${result.resetSeconds}`);
    if (result.allowed) return next();
    options.onReject?.(req, res, key);
    res.setHeader('Retry-After', String(result.retryAfterSeconds));
    sendProblem(req, res, 429, 'rate-limited', `Rate limit exceeded. Retry in ${result.retryAfterSeconds} second(s).`);
  };
  return Object.assign(handler, { trackedClients: () => buckets.size() });
}
