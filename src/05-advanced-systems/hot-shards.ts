import { prng } from '../shared/random.js';
import { boundedInteger, type LabResult } from './lab-result.js';

const STRATEGIES = ['no change', 'split the hottest shard', 'salt the hottest key', 'cache the hottest key'] as const;
const KEYS = 1000;
const SHARDS = 4;
const SALTS = 4;
const REQUESTS = 20_000;
const percent = (part: number) => Math.round(part / REQUESTS * 1000) / 10;

/** Spreads ranks over the key space, so popular keys are not neighbors. 367 has no factor in common with 1000. */
const keyOfRank = (rank: number) => rank * 367 % KEYS;
const hash = (key: number) => (Math.imul(key + 1, 0x9e3779b1) >>> 0) / 2 ** 32;

export interface Shard { keys: number[]; load: number }

/** Splits a shard at the key boundary that balances its load best. A single key cannot be divided. */
export function splitShard(shard: Shard, loadOf: (key: number) => number): [Shard, Shard] {
  let left = 0;
  let best = 1;
  let bestMax = Infinity;
  for (let i = 1; i < shard.keys.length; i++) {
    left += loadOf(shard.keys[i - 1]);
    const max = Math.max(left, shard.load - left);
    if (max < bestMax) { bestMax = max; best = i; }
  }
  const part = (keys: number[]): Shard => ({ keys, load: keys.reduce((sum, key) => sum + loadOf(key), 0) });
  return [part(shard.keys.slice(0, best)), part(shard.keys.slice(best))];
}

/** A skewed workload on four shards, and what each remedy does to the busiest one. */
export function runHotShardsLab(shardStrategy = 1, rangeSharding = 1, skewTenths = 20, writePercent = 90) {
  boundedInteger(shardStrategy, 'shardStrategy', 0, 3);
  boundedInteger(rangeSharding, 'rangeSharding', 0, 1);
  boundedInteger(skewTenths, 'skewTenths', 0, 20);
  boundedInteger(writePercent, 'writePercent', 0, 100);
  const weights = Array.from({ length: KEYS }, (_, rank) => 1 / (rank + 1) ** (skewTenths / 10));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const cumulative: number[] = [];
  weights.reduce((sum, weight, i) => cumulative[i] = sum + weight / total, 0);
  const random = prng(23);
  const reads = new Array<number>(KEYS).fill(0);
  const writes = new Array<number>(KEYS).fill(0);
  for (let i = 0; i < REQUESTS; i++) {
    const target = random();
    let low = 0;
    let high = KEYS - 1;
    while (low < high) { const mid = (low + high) >> 1; if (cumulative[mid] < target) low = mid + 1; else high = mid; }
    (random() * 100 < writePercent ? writes : reads)[keyOfRank(low)]++;
  }
  const loadOf = (key: number) => reads[key] + writes[key];
  const position = (key: number) => rangeSharding ? Math.floor(key / (KEYS / SHARDS)) : Math.floor(hash(key) * SHARDS);
  const build = (): Shard[] => {
    const shards = Array.from({ length: SHARDS }, (): Shard => ({ keys: [], load: 0 }));
    const order = Array.from({ length: KEYS }, (_, key) => key).sort((a, b) => rangeSharding ? a - b : hash(a) - hash(b));
    for (const key of order) { const shard = shards[position(key)]; shard.keys.push(key); shard.load += loadOf(key); }
    return shards;
  };
  const before = build();
  const after = build();
  const hotKey = Array.from({ length: KEYS }, (_, key) => key).reduce((best, key) => loadOf(key) > loadOf(best) ? key : best, 0);
  const hotIndex = after.findIndex(shard => shard.keys.includes(hotKey));
  let shardsPerHotRead = 1;
  let cacheHits = 0;
  if (shardStrategy === 1) after.splice(after.indexOf(after.reduce((a, b) => b.load > a.load ? b : a)), 1, ...splitShard(after.reduce((a, b) => b.load > a.load ? b : a), loadOf));
  if (shardStrategy === 2) {
    // Each write goes to one of the copies. A read must combine all of them.
    after[hotIndex].load -= loadOf(hotKey);
    for (let salt = 0; salt < SALTS; salt++) {
      after[(hotIndex + salt) % SHARDS].load += Math.floor(writes[hotKey] / SALTS) + (salt < writes[hotKey] % SALTS ? 1 : 0) + reads[hotKey];
    }
    shardsPerHotRead = SALTS;
  }
  if (shardStrategy === 3) {
    // Writes invalidate the entry, so only a read that follows another read can be a hit.
    cacheHits = Math.round(reads[hotKey] * reads[hotKey] / Math.max(1, loadOf(hotKey)));
    after[hotIndex].load -= cacheHits;
  }
  const max = (shards: Shard[]) => Math.max(...shards.map(shard => shard.load));
  const hotKeyPercent = percent(loadOf(hotKey));
  const busiest = { before: percent(max(before)), after: percent(max(after)) };
  const extraWork = after.reduce((sum, shard) => sum + shard.load, 0) + cacheHits - REQUESTS;
  const limited = shardStrategy === 1 && busiest.after >= hotKeyPercent && hotKeyPercent > 100 / SHARDS;

  return {
    model: `${REQUESTS} requests to ${KEYS} keys with Zipf popularity on ${SHARDS} equal shards. Every request costs the same. No replication, data movement cost, resharding pauses, or cache expiry.`,
    summary: limited
      ? `Splitting cannot help much: one key takes ${hotKeyPercent}% of the traffic, and a key cannot be split. The busiest shard goes from ${busiest.before}% to ${busiest.after}%.`
      : `Remedy: ${STRATEGIES[shardStrategy]}. The busiest shard goes from ${busiest.before}% to ${busiest.after}% of all requests.`,
    metrics: [
      { label: 'Busiest shard', value: `${busiest.after}%`, hint: `Before: ${busiest.before}%. An even share is ${100 / after.length}%.` },
      { label: 'Hottest key', value: `${hotKeyPercent}%`, hint: 'Share of all requests that go to one key' },
      { label: 'Shards per read of that key', value: shardsPerHotRead, hint: extraWork ? `${extraWork} extra shard reads in total` : 'No extra reads' },
    ],
    steps: [
      { title: 'Place the keys', detail: `${rangeSharding ? 'Ranges' : 'Hashes'} put ${before.map(shard => shard.keys.length).join(', ')} keys on the four shards.`, state: 'ok' },
      { title: 'Send skewed traffic', detail: `Load per shard: ${before.map(shard => `${percent(shard.load)}%`).join(', ')}.`, state: busiest.before > 35 ? 'warning' : 'ok' },
      { title: 'Apply the remedy', detail: `Chosen: ${STRATEGIES[shardStrategy]}.`, state: 'ok' },
      { title: 'Measure again', detail: `Load per shard: ${after.map(shard => `${percent(shard.load)}%`).join(', ')}.`, state: busiest.after > 35 ? 'blocked' : 'ok' },
      { title: 'Count the cost', detail: shardStrategy === 2 ? `Every read of the hot key now visits ${SALTS} shards.` : shardStrategy === 3 ? `${cacheHits} reads were served from the cache; writes still reach the shard.` : shardStrategy === 1 ? 'One more shard to run. Reads still visit one shard.' : 'Nothing changed.', state: shardStrategy === 2 ? 'warning' : 'ok' },
    ],
    configuration: { shardStrategy, rangeSharding, skewTenths, writePercent },
    strategyName: STRATEGIES[shardStrategy], busiestPercent: busiest, hotKeyPercent, shardsPerHotRead, extraShardReads: extraWork, cacheHits,
    shards: after.map(shard => ({ keys: shard.keys.length, loadPercent: percent(shard.load) })),
  } satisfies LabResult & Record<string, unknown>;
}
