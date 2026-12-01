import { describe, expect, it } from 'vitest';
import { InputError } from '../src/http-validation.js';
import { messagingCalculators } from '../src/workbench/messaging.js';

type Case = [id: string, values: Record<string, number>, expected: number];
const calculators = new Map(messagingCalculators.map(calc => [calc.id, calc]));
const worked: Case[] = [
  ['dead-letter-intake', { incoming: 1000, permanent: 10, transient: 50, attempts: 2 }, 325],
  ['lost-ack-duplicates', { messages: 8, loss: 50, attempts: 3 }, 6],
  ['visibility-renewals', { complete: 10000, visibility: 4000, every: 3000 }, 3],
  ['cumulative-ack-frames', { messages: 10, channels: 3, batch: 3 }, 4],
  ['quorum-ack-latency', { local: 4, roundTrip: 12, followers: 3, needed: 2 }, 14],
  ['in-sync-write-admission', { replicas: 4, minimum: 3, available: 50 }, 50],
  ['producer-batch-fill', { capacity: 1000, size: 220, spacing: 3, linger: 20 }, 4],
  ['batch-retry-collateral', { size: 4, failure: 50, batches: 8 }, 14],
  ['consumer-credit-window', { lanes: 3, processing: 20, refill: 51 }, 12],
  ['safe-poll-batch', { interval: 10000, commit: 150, reserve: 2000, perRecord: 150 }, 52],
  ['segment-roll-interval', { segment: 1, record: 300, spacing: 200, age: 1000 }, 600],
  ['partition-remap', { before: 6, after: 9 }, 200 / 3],
  ['hot-key-partition-load', { rate: 2000, hot: 20, partitions: 4, capacity: 500 }, 160],
  ['transaction-visibility-gap', { end: 120, unreplicated: 5, firstOpen: 98 }, 17],
  ['broker-expansion-copy', { logical: 400, replicas: 2, current: 4, added: 1 }, 160],
  ['offset-commit-replay', { assigned: 3, perCommit: 7 }, 9],
  ['range-assignment-excess', { topics: 3, partitions: 4, consumers: 3 }, 2],
  ['rebalance-pause-work', { partitions: 15, moving: 4, pause: 100, handoff: 250 }, 2.5],
];

const boundaries: Case[] = [
  ['dead-letter-intake', { incoming: 20, permanent: 100, transient: 0, attempts: 100 }, 20],
  ['dead-letter-intake', { incoming: 20, permanent: 0, transient: 0, attempts: 1 }, 0],
  ['lost-ack-duplicates', { messages: 20, loss: 100, attempts: 100 }, 1980],
  ['lost-ack-duplicates', { messages: 100, loss: 25, attempts: 1 }, 0],
  ['visibility-renewals', { complete: 200, visibility: 1000, every: 2000 }, 0],
  ['visibility-renewals', { complete: 3999, visibility: 4000, every: 3000 }, 0],
  ['visibility-renewals', { complete: 4000, visibility: 4000, every: 3000 }, 1],
  ['visibility-renewals', { complete: 6999, visibility: 4000, every: 3000 }, 1],
  ['cumulative-ack-frames', { messages: 2, channels: 3, batch: 99 }, 2],
  ['cumulative-ack-frames', { messages: 0, channels: 4, batch: 1 }, 0],
  ['quorum-ack-latency', { local: 3, roundTrip: 12, followers: 0, needed: 0 }, 3],
  ['quorum-ack-latency', { local: 0, roundTrip: 12, followers: 3, needed: 3 }, 22],
  ['in-sync-write-admission', { replicas: 1, minimum: 1, available: 0 }, 100],
  ['in-sync-write-admission', { replicas: 4, minimum: 4, available: 50 }, 12.5],
  ['in-sync-write-admission', { replicas: 32, minimum: 32, available: 100 }, 100],
  ['producer-batch-fill', { capacity: 1024, size: 1, spacing: 5, linger: 10 }, 3],
  ['producer-batch-fill', { capacity: 1024, size: 1024, spacing: 5, linger: 0 }, 1],
  ['batch-retry-collateral', { size: 1, failure: 50, batches: 100 }, 0],
  ['batch-retry-collateral', { size: 50, failure: 100, batches: 100 }, 0],
  ['consumer-credit-window', { lanes: 5, processing: 20, refill: 0 }, 5],
  ['consumer-credit-window', { lanes: 5, processing: 20, refill: 40 }, 15],
  ['safe-poll-batch', { interval: 100, commit: 51, reserve: 50, perRecord: 5 }, 0],
  ['segment-roll-interval', { segment: 1024, record: 1, spacing: 11, age: 22 }, 22],
  ['segment-roll-interval', { segment: 1024, record: 1, spacing: 11, age: 23 }, 33],
  ['segment-roll-interval', { segment: 1, record: 2048, spacing: 55, age: 1000 }, 55],
  ['partition-remap', { before: 31, after: 31 }, 0],
  ['partition-remap', { before: 9, after: 6 }, 200 / 3],
  ['hot-key-partition-load', { rate: 250, hot: 100, partitions: 999, capacity: 500 }, 50],
  ['transaction-visibility-gap', { end: 1000, unreplicated: 400, firstOpen: 800 }, 0],
  ['broker-expansion-copy', { logical: 1000, replicas: 1, current: 1, added: 0 }, 0],
  ['offset-commit-replay', { assigned: 32, perCommit: 1 }, 0],
  ['range-assignment-excess', { topics: 5, partitions: 12, consumers: 3 }, 0],
  ['range-assignment-excess', { topics: 6, partitions: 1, consumers: 8 }, 5],
  ['rebalance-pause-work', { partitions: 3, moving: 0, pause: 0, handoff: 5000 }, 0],
];

function calculate(id: string, overrides: Record<string, number>) {
  const calculator = calculators.get(id)!;
  const defaults = Object.fromEntries(calculator.inputs.map(input => [input.key, input.default]));
  return calculator.calculate({ ...defaults, ...overrides });
}

describe('messaging workbench', () => {
  it('provides independent worked examples using every declared input for all 18 calculators', () => {
    expect(calculators.size).toBe(18);
    expect(worked.map(([id]) => id).sort()).toEqual([...calculators.keys()].sort());
    for (const [id, values] of worked) {
      const fields = calculators.get(id)!.inputs;
      expect(Object.keys(values).sort()).toEqual(fields.map(field => field.key).sort());
      expect(fields.some(field => values[field.key] !== field.default)).toBe(true);
    }
  });

  it.each(worked)('%s matches a worked example', (id, inputs, expected) => {
    expect(calculate(id, inputs)).toBeCloseTo(expected, 9);
  });

  it.each(boundaries)('%s handles a boundary %#', (id, inputs, expected) => {
    expect(calculate(id, inputs)).toBeCloseTo(expected, 9);
  });

  it.each<[string, Record<string, number>]>([
    ['visibility-renewals', { every: 1000, visibility: 1000 }],
    ['visibility-renewals', { complete: 1000, visibility: 1000, every: 2000 }],
    ['quorum-ack-latency', { needed: 3, followers: 2 }],
    ['in-sync-write-admission', { minimum: 4, replicas: 3 }],
    ['producer-batch-fill', { size: 512, capacity: 511 }],
    ['transaction-visibility-gap', { end: 10, firstOpen: 10 }],
    ['transaction-visibility-gap', { end: 10, firstOpen: 2, unreplicated: 11 }],
    ['broker-expansion-copy', { replicas: 3, current: 2 }],
    ['rebalance-pause-work', { moving: 26, partitions: 25 }],
  ])('%s rejects inconsistent field combinations', (id, fields) => {
    expect(() => calculate(id, fields)).toThrow(InputError);
  });

  it('keeps probabilities for rare follower admission and rare neighbor failures above zero', () => {
    const probability = calculate('in-sync-write-admission', { minimum: 4, replicas: 4, available: 0.001 });
    expect(probability / 1e-13).toBeCloseTo(1, 12);
    const repeats = calculate('batch-retry-collateral', { batches: 2, size: 11, failure: 1e-17 });
    expect(repeats / 2.2e-17).toBeCloseTo(1, 12);
  });

  it.each(messagingCalculators)('$id has a finite default and bounded corners or an input error', calculator => {
    expect(Number.isFinite(calculate(calculator.id, {}))).toBe(true);
    for (let mask = 0; mask < 2 ** calculator.inputs.length; mask++) {
      const inputs = Object.fromEntries(calculator.inputs.map((input, i) => [input.key, mask & (1 << i) ? input.max : input.min]));
      let result: number;
      try { result = calculator.calculate(inputs); }
      catch (error) { expect(error).toBeInstanceOf(InputError); continue; }
      expect(Number.isFinite(result)).toBe(true);
      expect(result).toBeGreaterThanOrEqual(0);
    }
  });
});
