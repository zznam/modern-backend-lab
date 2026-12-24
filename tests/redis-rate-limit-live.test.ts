import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { DualModeRedisAdapter } from '../src/02-api-security-db/adapters/dual-mode-adapters.js';
import { RedisBucketStore } from '../src/platform/redis-bucket-store.js';

describe.skipIf(!process.env.TEST_REDIS_URL)('shared rate limiting on live Redis', () => {
  // Two adapters stand in for two replicas of the server.
  const replicaA = new DualModeRedisAdapter(process.env.TEST_REDIS_URL);
  const replicaB = new DualModeRedisAdapter(process.env.TEST_REDIS_URL);
  const prefix = `test-ratelimit-${randomUUID()}:`;
  afterAll(async () => { await Promise.all([replicaA.close(), replicaB.close()]); });

  it('enforces one budget per client across replicas', async () => {
    const a = new RedisBucketStore(replicaA, prefix);
    const b = new RedisBucketStore(replicaB, prefix);
    const results = [await a.take('client-1', 3, 1), await b.take('client-1', 3, 1), await a.take('client-1', 3, 1), await b.take('client-1', 3, 1)];
    expect(results.map(r => r.allowed)).toEqual([true, true, true, false]);
    expect(results[3]).toMatchObject({ remaining: 0, retryAfterSeconds: 1 });
    expect((await a.take('client-2', 3, 1)).allowed).toBe(true);
  });

  it('refills over time and expires idle buckets', async () => {
    const store = new RedisBucketStore(replicaA, prefix);
    expect((await store.take('client-3', 1, 20)).allowed).toBe(true);
    expect((await store.take('client-3', 1, 20)).allowed).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 80));
    expect((await store.take('client-3', 1, 20)).allowed).toBe(true);
    const ttl = await replicaA.evalScript("return redis.call('PTTL', KEYS[1])", [`${prefix}client-3`], []);
    expect(Number(ttl)).toBeGreaterThan(0);
    expect(Number(ttl)).toBeLessThanOrEqual(1050);
  });
});
