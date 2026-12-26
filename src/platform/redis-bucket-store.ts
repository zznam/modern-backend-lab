/**
 * Token buckets kept in Redis, so every replica draws from one budget per client.
 *
 * With per-process buckets, N replicas behind a load balancer allow N times the configured rate.
 * Here a Lua script refills and takes tokens in one atomic step, using the Redis server's clock
 * so replicas with skewed clocks agree. Each bucket expires once it would have refilled
 * completely, so idle clients cost no memory.
 */
import type { DualModeRedisAdapter } from '../02-api-security-db/adapters/dual-mode-adapters.js';
import { takeResult, type SharedBucketStore, type TakeResult } from './rate-limit.js';

export const TOKEN_BUCKET_SCRIPT = `
local capacity = tonumber(ARGV[1])
local refill_per_ms = tonumber(ARGV[2]) / 1000
local cost = tonumber(ARGV[3])
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local state = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(state[1]) or capacity
local ts = tonumber(state[2]) or now
tokens = math.min(capacity, tokens + math.max(0, now - ts) * refill_per_ms)
local allowed = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(capacity / refill_per_ms) + 1000)
return { allowed, tostring(tokens) }
`;

export class RedisBucketStore implements SharedBucketStore {
  constructor(private readonly redis: Pick<DualModeRedisAdapter, 'evalScript'>, private readonly prefix = 'ratelimit:') {}

  async take(key: string, capacity: number, refillPerSecond: number, cost = 1): Promise<TakeResult> {
    const reply = await this.redis.evalScript(TOKEN_BUCKET_SCRIPT, [this.prefix + key], [capacity, refillPerSecond, cost]);
    if (!Array.isArray(reply) || reply.length !== 2) throw new Error('Unexpected token bucket reply');
    const tokens = Number(reply[1]);
    if (!Number.isFinite(tokens)) throw new Error('Unexpected token count');
    return takeResult(reply[0] === 1, tokens, capacity, refillPerSecond, cost);
  }
}
