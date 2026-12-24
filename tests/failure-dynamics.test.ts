import { describe, expect, it } from 'vitest';
import { compareHlc, runHybridClocksLab, simulateMessages } from '../src/05-advanced-systems/hybrid-clocks.js';
import { runHotShardsLab, splitShard } from '../src/05-advanced-systems/hot-shards.js';
import { runRetryStormLab } from '../src/05-advanced-systems/retry-storm.js';

describe('retry storm', () => {
  it('stays down after the fault with immediate retries, and recovers with a budget or none', () => {
    const [none, immediate, , budget] = [0, 1, 2, 3].map(policy => runRetryStormLab(policy));
    expect(immediate.recoverySeconds).toBeNull();
    expect(immediate.final.useful).toBeLessThan(7);
    expect(immediate.final.offered).toBeGreaterThan(100);
    expect(budget.recoverySeconds).not.toBeNull();
    expect(none.recoverySeconds).not.toBeNull();
    expect(budget.recoverySeconds!).toBeGreaterThanOrEqual(none.recoverySeconds!);
    // The budget caps retries at 10% of new requests, plus the ten it starts with.
    expect(budget.retriesSent).toBeLessThanOrEqual(180 * 70 * 0.1 + 10);
  });
  it('shows that backoff alone spreads retries but does not reduce them', () => {
    const backoff = runRetryStormLab(2);
    expect(backoff.recoverySeconds).toBeNull();
    expect(backoff.final.offered).toBeGreaterThan(100);
  });
  it('recovers under every policy when there is enough spare capacity', () => {
    for (const policy of [0, 1, 2, 3]) expect(runRetryStormLab(policy, 20, 5).recoverySeconds, `policy ${policy}`).not.toBeNull();
  });
  it('never does more work than the server can', () => {
    for (const policy of [0, 1, 2, 3]) for (const second of runRetryStormLab(policy, 95, 20).timeline) {
      expect(second.useful + second.wasted).toBeLessThanOrEqual(100);
    }
  });
});

describe('hybrid logical clocks', () => {
  it('loses the newer write with wall clocks only', () => {
    expect(runHybridClocksLab().newerWriteLost).toEqual({ wall: true, lamport: false, hlc: false });
    expect(runHybridClocksLab(0, 20).newerWriteLost.wall).toBe(false);
  });
  it('never orders an effect before its cause and stays within the skew of real time', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const skew = seed * 7 % 1000;
      const result = simulateMessages([skew, 0, -skew], 1 + seed % 50, seed);
      expect(result.messages).toBeGreaterThan(50);
      expect([result.hlcReversed, result.lamportReversed], `seed ${seed}`).toEqual([0, 0]);
      expect(result.maxHlcDriftMs, `seed ${seed}`).toBeLessThanOrEqual(skew);
    }
  });
  it('orders equal wall times by counter', () => {
    expect(compareHlc({ wall: 5, counter: 1 }, { wall: 5, counter: 0 })).toBeGreaterThan(0);
    expect(compareHlc({ wall: 4, counter: 9 }, { wall: 5, counter: 0 })).toBeLessThan(0);
  });
});

describe('hot shards', () => {
  it.each([0, 1])('cannot split below one hot key, but salting goes below it (range sharding: %i)', range => {
    const split = runHotShardsLab(1, range, 20);
    const salted = runHotShardsLab(2, range, 20);
    expect(split.busiestPercent.after).toBeGreaterThanOrEqual(split.hotKeyPercent);
    expect(salted.busiestPercent.after).toBeLessThan(salted.hotKeyPercent);
    expect(salted.shardsPerHotRead).toBe(4);
    expect(salted.extraShardReads).toBeGreaterThan(0);
  });
  it('splits usefully when no single key dominates', () => {
    const result = runHotShardsLab(1, 1, 8);
    expect(result.busiestPercent.after).toBeLessThan(result.busiestPercent.before);
  });
  it('keeps every key and every request when a shard splits', () => {
    const load = (key: number) => key === 3 ? 100 : 1;
    const shard = { keys: [1, 2, 3, 4, 5], load: 104 };
    const [left, right] = splitShard(shard, load);
    expect([...left.keys, ...right.keys]).toEqual(shard.keys);
    expect(left.load + right.load).toBe(104);
    const result = runHotShardsLab(1);
    expect(result.shards).toHaveLength(5);
    expect(result.shards.reduce((sum, part) => sum + part.keys, 0)).toBe(1000);
  });
  it('caches reads but not writes', () => {
    const busiest = (writes: number) => runHotShardsLab(3, 1, 20, writes).busiestPercent;
    expect(busiest(0).after).toBeLessThan(busiest(0).before / 2);
    expect(busiest(100).after).toBe(busiest(100).before);
  });
});
