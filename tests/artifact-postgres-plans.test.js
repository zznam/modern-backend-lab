import { describe, expect, it } from 'vitest';
import { execute } from '../public/artifact-tools/model.js';
import { postgresPlanTools } from '../public/artifact-tools/postgres-plans.js';

const definitions = new Map(postgresPlanTools.map(entry => [entry.id, entry]));
const run = (id, doc) => JSON.parse(execute(definitions.get('pg-plan-' + id), JSON.stringify(doc)));
const doc = (Plan, extra = {}) => [{ Plan, ...extra }];
const scan = (name, extra = {}) => ({ 'Node Type': 'Seq Scan', 'Relation Name': name, ...extra });
const root = { statement: 1, path: '0' };
const joined = {
  'Node Type': 'Hash Join', 'Join Type': 'Left', 'Hash Cond': '(i.product = p.id)', Filter: '(p.state IS NOT NULL)',
  'Rows Removed by Filter': 1, 'Rows Removed by Join Filter': 2, 'Actual Rows': 30, 'Plan Rows': 10, 'Actual Loops': 2,
  Plans: [
    scan('items', { 'Parent Relationship': 'Outer', Alias: 'i', Schema: 'inventory', 'Actual Rows': 5, 'Actual Loops': 1, 'Plan Rows': 20 }),
    { 'Node Type': 'Hash', 'Parent Relationship': 'Inner', 'Hash Batches': 4, 'Original Hash Batches': 1,
      Plans: [scan('products', { 'Parent Relationship': 'Outer', Alias: 'p', Schema: 'inventory' })] },
    { 'Node Type': 'Index Only Scan', 'Parent Relationship': 'InitPlan', 'Subplan Name': 'InitPlan 1',
      'Index Name': 'items_state', 'Relation Name': 'items', Schema: 'inventory', 'Index Cond': '(state = 3)',
      'Scan Direction': 'Backward', 'Heap Fetches': 0, 'Actual Rows': 1, 'Actual Loops': 2, 'Actual Total Time': 0.035 },
  ],
};

describe('PostgreSQL EXPLAIN JSON reports', () => {
  it('exposes eighteen executable examples', () => {
    expect(definitions.size).toBe(18);
    for (const entry of definitions.values()) {
      expect(entry.id).toMatch(/^pg-plan-/);
      expect(JSON.parse(execute(entry, entry.example))).toBeDefined();
    }
  });

  it('assigns stable child paths in preorder and restarts them for each statement', () => {
    const rows = run('tree', [...doc(joined), ...doc(scan('events'))]);
    expect(rows.map(row => [row.statement, row.path, row.parent, row.depth, row.childCount])).toEqual([
      [1, '0', null, 0, 3], [1, '0.0', '0', 1, 0], [1, '0.1', '0', 1, 1], [1, '0.1.0', '0.1', 2, 0], [1, '0.2', '0', 1, 0],
      [2, '0', null, 0, 0],
    ]);
  });

  it('groups relation uses by statement, schema and name, with separate alias/index records', () => {
    const rows = run('relations', [...doc(joined), ...doc(scan('items', { Schema: 'orders' }))]);
    expect(rows.map(row => [row.statement, row.schema, row.relation, row.uses.map(use => use.path)])).toEqual([
      [1, 'inventory', 'items', ['0.0', '0.2']], [1, 'inventory', 'products', ['0.1.0']], [2, 'orders', 'items', ['0']],
    ]);
    expect(rows[0].uses.map(use => [use.alias, use.index])).toEqual([['i', null], [null, 'items_state']]);
  });

  it('includes explicit zero heap fetches and handles bitmap index references without a table name', () => {
    const row = run('indexes', doc(joined))[0];
    expect(row).toMatchObject({ path: '0.2', index: 'items_state', condition: '(state = 3)', direction: 'Backward', heapFetches: 0 });
    expect(run('indexes', doc({ 'Node Type': 'Bitmap Index Scan', 'Index Name': 'archive_key' }))[0])
      .toMatchObject({ relation: null, index: 'archive_key', heapFetches: null });
  });

  it('distinguishes estimate direction, zero observations, unmeasured, unexecuted and bitmap-set rows', () => {
    const rows = run('cardinality', doc(joined));
    expect(rows[0]).toMatchObject({ status: 'underestimate', estimatePerLoop: 10, observedPerLoop: 30, loops: 2, factor: 3 });
    expect(rows[1]).toMatchObject({ status: 'overestimate', factor: 4 });
    for (const [type, estimated, actual, loops, status, factor] of [
      ['Seq Scan', 0, 0, 1, 'equal', 1], ['Seq Scan', 0, 3, 1, 'zero estimate', null], ['Result', 1, 0, 1, 'zero observed rows', null],
      ['Seq Scan', 20, 0, 0, 'not executed', null], ['Result', 10, undefined, undefined, 'missing metrics', null],
      ['BitmapAnd', 240, 0, 2, 'bitmap set operation', null], ['BitmapOr', 15, 0, 1, 'bitmap set operation', null],
    ]) {
      expect(run('cardinality', doc({ 'Node Type': type, 'Plan Rows': estimated, 'Actual Rows': actual, 'Actual Loops': loops }))[0])
        .toMatchObject({ status, factor });
    }
  });

  it('multiplies inclusive per-loop work, preserving zero, fractional row averages and timing-off plans', () => {
    expect(run('loop-work', doc({ 'Node Type': 'Index Scan', 'Actual Rows': 2.5, 'Actual Loops': 8, 'Actual Total Time': 0.125 })))
      .toEqual([{ ...root, nodeType: 'Index Scan', rowsPerLoop: 2.5, approximateTuples: 20, actualLoops: 8, msPerLoop: 0.125, inclusiveMs: 1 }]);
    expect(run('loop-work', doc({ 'Node Type': 'Seq Scan', 'Actual Rows': 0, 'Actual Loops': 0 }))[0]).toMatchObject({ approximateTuples: 0, inclusiveMs: null });
    expect(run('loop-work', doc({ 'Node Type': 'BitmapOr', 'Actual Rows': 0, 'Actual Loops': 1 }))[0]).toMatchObject({ approximateTuples: null });
  });

  it('keeps each discarded-row reason separate and never assumes loops default to one', () => {
    expect(run('discarded', doc(joined)).map(row => [row.reason, row.approximateDiscarded])).toEqual([['Filter', 2], ['Join Filter', 4]]);
    expect(run('discarded', doc({ 'Node Type': 'Bitmap Heap Scan', 'Rows Removed by Index Recheck': 0 }))[0])
      .toMatchObject({ reason: 'Index Recheck', perLoop: 0, loops: null, approximateDiscarded: null });
    expect(run('discarded', doc(scan('t')))).toEqual([]);
  });

  it('restricts join input roles to the physical sides and distinguishes an output filter', () => {
    expect(run('join-inputs', doc(joined))).toEqual([{ ...root, nodeType: 'Hash Join', joinType: 'Left', hashCondition: '(i.product = p.id)',
      mergeCondition: null, joinFilter: null, outputFilter: '(p.state IS NOT NULL)',
      inputs: [{ role: 'Outer', path: '0.0', nodeType: 'Seq Scan' }, { role: 'Inner', path: '0.1', nodeType: 'Hash' }] }]);
  });

  it('extracts incremental sort group memory and disk separately from ordinary sort and worker measurements', () => {
    const full = { 'Group Count': 4, 'Sort Methods Used': ['quicksort'], 'Sort Space Memory': { 'Average Sort Space Used': 12, 'Peak Sort Space Used': 16 } };
    const prefix = { 'Group Count': 3, 'Sort Methods Used': ['external merge'], 'Sort Space Disk': { 'Average Sort Space Used': 18, 'Peak Sort Space Used': 25 } };
    const [inc, sort] = run('sorts', [...doc({ 'Node Type': 'Incremental Sort', 'Sort Key': ['x', 'y'], 'Presorted Key': ['x'], 'Full-sort Groups': full,
      Workers: [{ 'Worker Number': 3, 'Pre-sorted Groups': prefix }] }), ...doc({ 'Node Type': 'Sort', 'Sort Method': 'top-N heapsort', 'Sort Space Type': 'Memory', 'Sort Space Used': 29 })]);
    expect(inc).toMatchObject({ presortedKeys: ['x'], measurements: [
      { worker: null, fullSortGroups: { count: 4, memory: { averageKiB: 12, peakKiB: 16 }, disk: null }, presortedGroups: null },
      { worker: 3, fullSortGroups: null, presortedGroups: { count: 3, memory: null, disk: { averageKiB: 18, peakKiB: 25 } } },
    ] });
    expect(sort.measurements[0]).toMatchObject({ method: 'top-N heapsort', spaceType: 'Memory', spaceKiB: 29 });
  });

  it('handles hash build and hash aggregate measurements while excluding sorted aggregates', () => {
    const hashes = run('hash-batches', [...doc(joined), ...doc({ 'Node Type': 'Aggregate', Strategy: 'Mixed', 'Planned Partitions': 8,
      'HashAgg Batches': 5, 'Peak Memory Usage': 70, 'Disk Usage': 220 }), ...doc({ 'Node Type': 'Aggregate', Strategy: 'Sorted' })]);
    expect(hashes).toHaveLength(2);
    expect(hashes[0].measurements[0]).toMatchObject({ batches: 4, originalBatches: 1, diskKiB: null });
    expect(hashes[1]).toMatchObject({ plannedPartitions: 8, measurements: [{ batches: 5, originalBatches: null, peakMemoryKiB: 70, diskKiB: 220 }] });
  });

  it('reads inclusive root buffers once and distinguishes omitted, zero-only and positive counters', () => {
    const [report] = run('buffers', doc({ ...joined, 'Shared Hit Blocks': 12, 'Shared Read Blocks': 4, 'Temp Written Blocks': 3,
      Plans: [scan('items', { 'Shared Hit Blocks': 10, 'Shared Read Blocks': 4 })] }, { Planning: { 'Shared Hit Blocks': 0, 'Shared Read Blocks': 0 } }));
    expect(report).toMatchObject({ planning: { sharedHitPercent: null, counters: { 'Shared Hit Blocks': 0 } },
      execution: { sharedHitPercent: 75, counters: { 'Shared Hit Blocks': 12, 'Local Hit Blocks': null, 'Temp Written Blocks': 3 } } });
    expect(run('buffers', doc(scan('t')))).toEqual([{ statement: 1, planning: null, execution: null }]);
    expect(run('buffers', doc(scan('t', { 'Shared Hit Blocks': 2 })))[0].execution.sharedHitPercent).toBeNull();
  });

  it('keeps gather launch statistics distinct from child-specific worker totals', () => {
    const [gather, child] = run('parallel-workers', doc({ 'Node Type': 'Gather Merge', 'Workers Planned': 4, 'Workers Launched': 2, Plans: [
      scan('t', { Workers: [{ 'Worker Number': 1, 'Actual Rows': 5, 'Actual Loops': 2 }, { 'Worker Number': 3 }] }),
    ] }));
    expect(gather).toMatchObject({ launchShortfall: 2, workers: null });
    expect(child).toMatchObject({ planned: null, launched: null, workers: [{ worker: 1, approximateTuples: 10 }, { worker: 3, approximateTuples: null }] });
    expect(run('parallel-workers', doc({ 'Node Type': 'Gather', 'Workers Planned': 2 }))[0].launchShortfall).toBeNull();
  });

  it('counts only listed members, marks unknown loops separately and preserves absent removal instrumentation', () => {
    expect(run('pruned-branches', doc({ 'Node Type': 'Merge Append', Plans: [
      scan('old', { 'Parent Relationship': 'Member', 'Actual Loops': 0 }), scan('new', { 'Parent Relationship': 'Member' }),
      scan('init', { 'Parent Relationship': 'InitPlan', 'Actual Loops': 0 }),
    ] }))).toEqual([{ ...root, nodeType: 'Merge Append', removedAtInitialization: null, listedMembers: 2, zeroLoopMembers: ['0.0'], unmeasuredMembers: ['0.1'] }]);
  });

  it('reports memoize lookup rates by participant and preserves an unavailable denominator', () => {
    const result = run('memoize', doc({ 'Node Type': 'Memoize', 'Cache Key': 'a.id', 'Cache Mode': 'binary', 'Cache Hits': 3, 'Cache Misses': 1,
      Workers: [{ 'Worker Number': 2, 'Cache Hits': 0, 'Cache Misses': 0, 'Cache Evictions': 0 }] }));
    expect(result[0]).toMatchObject({ key: 'a.id', mode: 'binary', measurements: [
      { worker: null, hitPercent: 75, evictions: null, overflows: null }, { worker: 2, hitPercent: null, evictions: 0 },
    ] });
  });

  it('calculates WAL per record without adding descendant or worker counters', () => {
    const [write, read, missing] = run('wal', [...doc({ ...joined, 'WAL Records': 5, 'WAL Bytes': 1500, 'WAL FPI': 1,
      Plans: [scan('t', { 'WAL Records': 4, 'WAL Bytes': 900 })] }), ...doc(scan('t', { 'WAL Records': 0, 'WAL Bytes': 0, 'WAL FPI': 0 })), ...doc(scan('t'))]);
    expect(write).toEqual({ statement: 1, records: 5, bytes: 1500, fullPageImages: 1, bytesPerRecord: 300 });
    expect(read).toMatchObject({ records: 0, bytesPerRecord: null });
    expect(missing).toMatchObject({ records: null, bytes: null });
  });

  it('reports per-call trigger means while distinguishing timing-off and unreported triggers', () => {
    const [measured, absent, empty] = run('trigger-time', [...doc(scan('t'), { Triggers: [
      { 'Trigger Name': 'refresh', Relation: 't', Calls: 4, Time: 0.8 }, { 'Trigger Name': 'fk', 'Constraint Name': 'fk_order', Calls: 1 },
    ] }), ...doc(scan('x')), ...doc(scan('x'), { Triggers: [] })]);
    expect(measured.triggers).toMatchObject([{ name: 'refresh', calls: 4, meanMsPerCall: 0.2 }, { name: 'fk', constraint: 'fk_order', meanMsPerCall: null }]);
    expect(absent.triggers).toBeNull();
    expect(empty.triggers).toEqual([]);
  });

  it('reads historical flat and nested JIT generation times, keeping child phases out of the reported total', () => {
    const [old, current, untimed, absent] = run('jit', [...doc(scan('t'), { JIT: { Functions: 2, Options: { Expressions: true, Inlining: false },
      Timing: { Generation: 3.5, Total: 6 } } }), ...doc(scan('t'), { JIT: { Timing: { Generation: { Deform: 1, Total: 3 }, Emission: 2, Total: 5 } } }),
      ...doc(scan('t'), { JIT: { Functions: 4 } }), ...doc(scan('t'))]);
    expect(old.jit).toMatchObject({ enabledOptions: ['Expressions'], timing: { generationMs: 3.5, deformMs: null, totalMs: 6 } });
    expect(current.jit.timing).toMatchObject({ generationMs: 3, deformMs: 1, emissionMs: 2, totalMs: 5 });
    expect(untimed.jit.timing).toBeNull();
    expect(absent.jit).toBeNull();
  });

  it('traces named subplans to their parent and preserves loops from repeated executions', () => {
    expect(run('subplans', doc(joined))).toMatchObject([{ path: '0.2', role: 'InitPlan', parent: '0', name: 'InitPlan 1', approximateTuples: 2, inclusiveMs: 0.07 }]);
    expect(run('subplans', doc({ 'Node Type': 'Result', Plans: [scan('x', { 'Parent Relationship': 'SubPlan' })] }))[0])
      .toMatchObject({ path: '0.0', role: 'SubPlan', actualLoops: null });
  });

  it('compares physical positions and preserves missing versus zero estimates and structural changes', () => {
    const before = [...doc({ 'Node Type': 'Limit', Plans: [scan('x', { 'Plan Rows': 0 })] }), ...doc(scan('z'))];
    const after = doc({ 'Node Type': 'Append', Plans: [scan('x'), scan('new')] });
    expect(run('diff', { before, after })).toMatchObject([
      { statement: 1, path: '0', change: 'changed', differences: [{ field: 'nodeType', before: 'Limit', after: 'Append' }] },
      { statement: 1, path: '0.0', differences: [{ field: 'estimatedRows', before: 0, after: null }] },
      { change: 'removed', node: { statement: 2, path: '0', relation: 'z' } }, { change: 'added', node: { path: '0.1', relation: 'new' } },
    ]);
    expect(run('diff', { before, after: before })).toEqual([]);
  });

  it('rejects malformed trees, invalid metrics and unsupported expansions with named errors', () => {
    for (const bad of [{ Plan: scan('x') }, [], Array(65).fill({ Plan: scan('x') })]) expect(() => run('tree', bad)).toThrow(/1–64 statements/);
    expect(() => run('tree', [{}])).toThrow(/Plan object/);
    expect(() => run('tree', doc({ 'Node Type': '   ' }))).toThrow(/Node Type/);
    expect(() => run('tree', doc({ 'Node Type': 'Append', Plans: [null] }))).toThrow(/Plans/);
    expect(() => run('loop-work', doc(scan('t', { 'Actual Loops': 0.5 })))).toThrow(/Actual Loops/);
    expect(() => run('loop-work', doc(scan('t', { 'Actual Loops': 2, 'Actual Rows': Number.MAX_SAFE_INTEGER })))).toThrow(/Row visits/);
    expect(() => run('buffers', doc(scan('t', { 'Shared Read Blocks': -1 })))).toThrow(/Shared Read Blocks/);
    expect(() => run('trigger-time', doc(scan('t'), { Triggers: {} }))).toThrow(/Triggers/);
    expect(() => run('jit', doc(scan('t'), { JIT: { Options: { Inlining: 'no' } } }))).toThrow(/Inlining/);
    expect(() => run('sorts', doc({ 'Node Type': 'Sort', 'Sort Key': 'x' }))).toThrow(/Sort Key/);
    expect(() => run('parallel-workers', doc(scan('t', { Workers: [{ 'Worker Number': 0 }, { 'Worker Number': 0 }] })))).toThrow(/distinct Worker Number/);
    expect(() => run('diff', { before: [] })).toThrow(/before and after/);
    const entry = { ...definitions.get('pg-plan-tree'), sourceLimit: 512 * 1024 };
    const wide = (n, name) => JSON.stringify(doc({ 'Node Type': 'Append', Plans: Array(n).fill({ 'Node Type': name }) }));
    expect(() => execute(entry, wide(2048, 'Result'))).toThrow(/2048 plan nodes/);
    expect(() => execute(entry, wide(1800, 'Index Only Scan'))).toThrow(/256 KiB/);
  });
});
