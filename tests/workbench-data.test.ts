import { describe, expect, it } from 'vitest';
import { dataCalculators } from '../src/workbench/data.js';

type Example = [id: string, inputs: Record<string, number>, expected: number];

const examples: Example[] = [
  ['heap-page-slots', { page: 2, header: 48, row: 46, slot: 4 }, 40],
  ['btree-lookup-height', { entries: 257, perLeaf: 4, fanout: 4 }, 5],
  ['bloom-filter-bytes', { keys: 1000, falsePositive: 1 }, 1199],
  ['dictionary-column-bytes', { rows: 13, entries: 5, width: 4 }, 25],
  ['sparse-index-seek', { rows: 1001, budget: 1, anchor: 40 }, 41],
  ['extent-tail-slack', { bytes: 8193, extent: 4 }, 4095],
  ['prefix-key-savings', { keys: 10, interval: 4, prefix: 6, tag: 2 }, 28],
  ['erasure-stripe-size', { payload: 17, shard: 4, data: 4, parity: 2 }, 48],
  ['parity-random-iops', { reads: 250, writes: 75 }, 550],
  ['volume-reserve-runway', { total: 200, used: 70, reserve: 10, growth: 2.5 }, 16],
  ['ssd-endurance-days', { remaining: 5, daily: 125 }, 40],
  ['lsm-write-amplification', { ingest: 50, flush: 40, compact: 125 }, 3.3],
  ['compaction-scratch-space', { inputs: 250, drop: 40, temp: 3 }, 153],
  ['multipart-part-size', { object: 10001, limit: 100, minimum: 4 }, 101],
  ['checkpoint-flush-rate', { pages: 10240, page: 4, window: 20 }, 2],
  ['wal-outage-retention', { rate: 32, outage: 2, margin: 25 }, 281.25],
  ['incremental-backup-chain', { full: 100, change: 5, increments: 4, chains: 3 }, 360],
  ['request-storage-growth', { rate: 1024, writes: 50, record: 1024, retention: 2 }, 86.4 * 1000 * 2 / 2 / 1024],
  ['database-restore-time', { base: 60, baseRate: 256, log: 15, replayRate: 128 }, 6],
  ['backfill-batch-pause', { batch: 400, rate: 1000, work: 90 }, 310],
  ['snapshot-changed-blocks', { blocks: 4, writes: 2 }, 1.75],
  ['completed-backup-rpo', { interval: 6, duration: 0.75 }, 6.75],
  ['index-scan-crossover', { scan: 25, startup: 3, lookup: 4 }, 5],
  ['equi-join-fanout', { keys: 18, left: 2, right: 7 }, 252],
  ['hash-join-build-memory', { rows: 3, entry: 8, bucket: 4, load: 0.8 }, 40 / 1048576],
  ['external-sort-passes', { pages: 37, buffers: 4 }, 4],
  ['block-loop-join-io', { outer: 11, inner: 5, buffers: 6 }, 26],
  ['view-refresh-break-even', { refresh: 89, saving: 11 }, 9],
  ['distributed-top-k', { shards: 10, local: 500, limit: 7 }, 70],
  ['consumer-catchup-rate', { backlog: 36000, arrival: 12, deadline: 20 }, 42],
  ['dedup-window-memory', { unique: 128, window: 2, entry: 32 }, 0.46875],
  ['hopping-window-updates', { window: 10, slide: 3, aggregates: 2 }, 8],
  ['mapper-combine-shuffle', { groups: 32768, records: 5, before: 16, after: 32 }, 1.5],
  ['cdc-update-bandwidth', { updates: 4096, row: 256, before: 50, envelope: 128 }, 2],
  ['merged-partition-mean', { firstCount: 12, firstMean: 10, nextCount: 4, nextMean: -2 }, 7],
  ['pipeline-checkpoint-period', { pause: 2, mtbf: 9 }, 6],
];

function calculate(id: string, values: Record<string, number>): number {
  const tool = dataCalculators.find(item => item.id === id);
  if (!tool) throw new Error('Unknown calculator: ' + id);
  expect(Object.keys(values).sort()).toEqual(tool.inputs.map(input => input.key).sort());
  return tool.calculate(values);
}

describe('Data engineering workbench', () => {
  it('has a worked example for every distinct calculator', () => {
    expect(examples).toHaveLength(36);
    expect(new Set(examples.map(([id]) => id)).size).toBe(36);
    expect(dataCalculators.map(tool => tool.id).sort()).toEqual(examples.map(([id]) => id).sort());
  });

  it.each(examples)('%s matches its worked example', (id, values, expected) => {
    expect(calculate(id, values)).toBeCloseTo(expected, 10);
  });

  it.each<Example>([
    ['heap-page-slots', { page: 1, header: 24, row: 1200, slot: 4 }, 0],
    ['btree-lookup-height', { entries: 1, perLeaf: 8, fanout: 2 }, 1],
    ['btree-lookup-height', { entries: 686, perLeaf: 2, fanout: 7 }, 4],
    ['dictionary-column-bytes', { rows: 1000, entries: 1, width: 12 }, 12],
    ['sparse-index-seek', { rows: 10, budget: 1, anchor: 4 }, 1],
    ['extent-tail-slack', { bytes: 8192, extent: 4 }, 0],
    ['prefix-key-savings', { keys: 3, interval: 3, prefix: 0, tag: 2 }, -4],
    ['erasure-stripe-size', { payload: 0, shard: 4, data: 4, parity: 2 }, 0],
    ['volume-reserve-runway', { total: 100, used: 90, reserve: 20, growth: 1 }, 0],
    ['multipart-part-size', { object: 1, limit: 100, minimum: 5 }, 5],
    ['backfill-batch-pause', { batch: 100, rate: 100, work: 1500 }, 0],
    ['snapshot-changed-blocks', { blocks: 1, writes: 0 }, 0],
    ['snapshot-changed-blocks', { blocks: 1, writes: 99 }, 1],
    ['snapshot-changed-blocks', { blocks: 1e12, writes: 1 }, 1],
    ['index-scan-crossover', { scan: 1, startup: 4, lookup: 3 }, 0],
    ['external-sort-passes', { pages: 4, buffers: 4 }, 1],
    ['external-sort-passes', { pages: 36, buffers: 4 }, 3],
    ['distributed-top-k', { shards: 3, local: 1, limit: 5 }, 3],
    ['mapper-combine-shuffle', { groups: 1024, records: 1, before: 16, after: 32 }, -0.015625],
    ['hopping-window-updates', { window: 9, slide: 3, aggregates: 2 }, 6],
  ])('%s handles its boundary case %#', (id, values, expected) => {
    expect(calculate(id, values)).toBeCloseTo(expected, 10);
  });
});
