import { fail, parseJson, tool } from './model.js';
import { at, bitmapSet, derived, isObject, loopWork, measuredLoops, nodesOf, number, objectField,
  objectList, parsePlans, participants, product, readStatements, text, textList, workersOf } from './postgres-plan-reader.js';
import { example, nested, parallel, plan } from './postgres-plan-examples.js';

const report = (id, title, description, sample, run) =>
  tool('pg-plan-' + id, title, description, sample, source => run(parsePlans(source)));
const nodeReport = (id, title, description, sample, run) => report(id, title, description, sample, plans => run(nodesOf(plans)));
const count = (node, key) => number(node, key, true);

function relations(nodes) {
  const groups = new Map();
  for (const item of nodes) {
    const { node, statement } = item;
    const relation = text(node, 'Relation Name');
    if (!relation) continue;
    const schema = text(node, 'Schema');
    const key = JSON.stringify([statement, schema, relation]);
    if (!groups.has(key)) groups.set(key, { statement, schema, relation, uses: [] });
    groups.get(key).uses.push({ path: item.path, nodeType: item.type, alias: text(node, 'Alias'), index: text(node, 'Index Name') });
  }
  return [...groups.values()];
}

function cardinality(item) {
  const node = item.node;
  const estimate = number(node, 'Plan Rows'), observed = number(node, 'Actual Rows'), loops = measuredLoops(node);
  let status, factor = null;
  if (bitmapSet(item.type)) status = 'bitmap set operation';
  else if (loops === 0) status = 'not executed';
  else if (estimate === null || observed === null || loops === null) status = 'missing metrics';
  else if (estimate === observed) { status = 'equal'; factor = 1; }
  else if (estimate === 0) status = 'zero estimate';
  else if (observed === 0) status = 'zero observed rows';
  else {
    status = observed > estimate ? 'underestimate' : 'overestimate';
    factor = derived(Math.max(estimate, observed) / Math.min(estimate, observed), 'Cardinality error factor');
  }
  return { ...at(item), estimatePerLoop: estimate, observedPerLoop: observed, loops, status, factor };
}

function joinInputs(item) {
  return { ...at(item), joinType: text(item.node, 'Join Type'), hashCondition: text(item.node, 'Hash Cond'),
    mergeCondition: text(item.node, 'Merge Cond'), joinFilter: text(item.node, 'Join Filter'), outputFilter: text(item.node, 'Filter'),
    inputs: item.children.flatMap((node, i) => {
      const role = text(node, 'Parent Relationship');
      return role === 'Outer' || role === 'Inner' ? [{ role, path: item.path + '.' + i, nodeType: node['Node Type'] }] : [];
    }) };
}

function sortGroups(node, label) {
  const group = objectField(node, label);
  if (!group) return null;
  function space(kind) {
    const data = objectField(group, 'Sort Space ' + kind);
    return data ? { averageKiB: number(data, 'Average Sort Space Used'), peakKiB: number(data, 'Peak Sort Space Used') } : null;
  }
  return { count: count(group, 'Group Count'), methods: textList(group, 'Sort Methods Used'), memory: space('Memory'), disk: space('Disk') };
}

function sortReport(item) {
  return { ...at(item), keys: textList(item.node, 'Sort Key'), presortedKeys: textList(item.node, 'Presorted Key'),
    measurements: participants(item.node).map(({ id, record }) => ({
      worker: id, method: text(record, 'Sort Method'), spaceType: text(record, 'Sort Space Type'), spaceKiB: number(record, 'Sort Space Used'),
      fullSortGroups: sortGroups(record, 'Full-sort Groups'), presortedGroups: sortGroups(record, 'Pre-sorted Groups'),
    })) };
}

function buffers(node) {
  if (!node) return null;
  const counters = {};
  for (const scope of ['Shared', 'Local', 'Temp']) {
    const actions = scope === 'Temp' ? ['Read', 'Written'] : ['Hit', 'Read', 'Dirtied', 'Written'];
    for (const action of actions) {
      const key = scope + ' ' + action + ' Blocks';
      counters[key] = count(node, key);
    }
  }
  if (Object.values(counters).every(value => value === null)) return null;
  const hits = counters['Shared Hit Blocks'], reads = counters['Shared Read Blocks'];
  const hitPercent = hits === null || reads === null || hits + reads === 0 ? null : 100 * (hits / (hits + reads));
  return { counters, sharedHitPercent: hitPercent };
}

function parallelReport(nodes) {
  return nodes.filter(({ type, node }) => ['Gather', 'Gather Merge'].includes(type) || Object.hasOwn(node, 'Workers')).map(item => {
    const planned = count(item.node, 'Workers Planned'), launched = count(item.node, 'Workers Launched');
    const details = workersOf(item.node);
    return { ...at(item), planned, launched, launchShortfall: planned === null || launched === null ? null : planned - launched,
      workers: details?.map(({ id, record }) => ({ worker: id, ...loopWork(record, item.type) })) ?? null };
  });
}

function hashReport(item) {
  const build = item.type === 'Hash';
  return { ...at(item), strategy: text(item.node, 'Strategy'), plannedPartitions: count(item.node, 'Planned Partitions'),
    measurements: participants(item.node).map(({ id, record }) => ({
      worker: id, batches: count(record, build ? 'Hash Batches' : 'HashAgg Batches'), originalBatches: count(record, 'Original Hash Batches'),
      buckets: count(record, 'Hash Buckets'), originalBuckets: count(record, 'Original Hash Buckets'),
      peakMemoryKiB: number(record, 'Peak Memory Usage'), diskKiB: number(record, 'Disk Usage'),
    })) };
}

function pruning(item) {
  const members = item.children.flatMap((node, i) => text(node, 'Parent Relationship') === 'Member'
    ? [{ path: item.path + '.' + i, loops: measuredLoops(node) }] : []);
  return { ...at(item), removedAtInitialization: count(item.node, 'Subplans Removed'), listedMembers: members.length,
    zeroLoopMembers: members.filter(member => member.loops === 0).map(member => member.path),
    unmeasuredMembers: members.filter(member => member.loops === null).map(member => member.path) };
}

function memoize(item) {
  return { ...at(item), key: text(item.node, 'Cache Key'), mode: text(item.node, 'Cache Mode'),
    measurements: participants(item.node).map(({ id, record }) => {
      const hits = count(record, 'Cache Hits'), misses = count(record, 'Cache Misses');
      return { worker: id, hits, misses, hitPercent: hits === null || misses === null || hits + misses === 0 ? null : 100 * (hits / (hits + misses)),
        evictions: count(record, 'Cache Evictions'), overflows: count(record, 'Cache Overflows'), peakMemoryKiB: number(record, 'Peak Memory Usage') };
    }) };
}

function triggers({ statement, raw }) {
  const entries = objectList(raw, 'Triggers');
  return { statement, triggers: entries?.map(trigger => {
    const calls = count(trigger, 'Calls'), totalMs = number(trigger, 'Time');
    return { name: text(trigger, 'Trigger Name'), constraint: text(trigger, 'Constraint Name'), relation: text(trigger, 'Relation'),
      calls, totalMs, meanMsPerCall: calls && totalMs !== null ? totalMs / calls : null };
  }) ?? null };
}

function jit({ statement, raw }) {
  const data = objectField(raw, 'JIT');
  if (!data) return { statement, jit: null };
  const options = objectField(data, 'Options');
  const enabled = options ? Object.entries(options).filter(([key, value]) => {
    if (typeof value !== 'boolean') fail('JIT option ' + key + ' must be boolean.');
    return value;
  }).map(([key]) => key) : null;
  const info = objectField(data, 'Timing');
  let timing = null;
  if (info) {
    const generation = info.Generation;
    timing = { generationMs: isObject(generation) ? number(generation, 'Total') : number(info, 'Generation'),
      deformMs: isObject(generation) ? number(generation, 'Deform') : null, inliningMs: number(info, 'Inlining'),
      optimizationMs: number(info, 'Optimization'), emissionMs: number(info, 'Emission'), totalMs: number(info, 'Total') };
  }
  return { statement, jit: { functions: count(data, 'Functions'), enabledOptions: enabled, timing } };
}

function positionalSnapshot(value) {
  const result = new Map();
  for (const item of nodesOf(readStatements(value))) {
    const node = item.node;
    const key = item.statement + '/' + item.path;
    result.set(key, { ...at(item), parentRole: text(node, 'Parent Relationship'), schema: text(node, 'Schema'), relation: text(node, 'Relation Name'),
      alias: text(node, 'Alias'), index: text(node, 'Index Name'), estimatedRows: number(node, 'Plan Rows'), totalCost: number(node, 'Total Cost') });
  }
  return result;
}

function compare(source) {
  const value = parseJson(source);
  if (!isObject(value) || !Object.hasOwn(value, 'before') || !Object.hasOwn(value, 'after')) fail('Provide before and after EXPLAIN arrays.');
  const before = positionalSnapshot(value.before), after = positionalSnapshot(value.after);
  const changes = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const left = before.get(key), right = after.get(key);
    if (!left || !right) changes.push({ change: left ? 'removed' : 'added', node: left ?? right });
    else {
      const differences = Object.keys(left).filter(field => left[field] !== right[field])
        .map(field => ({ field, before: left[field], after: right[field] }));
      if (differences.length) changes.push({ statement: left.statement, path: left.path, change: 'changed', differences });
    }
  }
  return changes;
}

const scan = { 'Node Type': 'Seq Scan', 'Relation Name': 'orders', 'Plan Rows': 20, 'Total Cost': 45 };
export const postgresPlanTools = [
  nodeReport('tree', 'Outline the physical plan tree', 'List nodes in preorder with zero-based dot paths, parents, depth and child count. Statement numbers start at one.',
    example(nested), nodes => nodes.map(item => ({ ...at(item), parent: item.parent, depth: item.depth, childCount: item.children.length,
      role: text(item.node, 'Parent Relationship') }))),

  nodeReport('relations', 'Map relation access sites', 'Group reported relation names and schemas within each statement. Each use retains its path, access method, index and alias.',
    example(nested), relations),

  nodeReport('indexes', 'Inspect index access paths', 'Locate named index nodes and show their search conditions, scan direction and heap fetches when reported.',
    example(nested), nodes => nodes.filter(({ node }) => text(node, 'Index Name') !== null).map(item => ({
      ...at(item), index: text(item.node, 'Index Name'), relation: text(item.node, 'Relation Name'), direction: text(item.node, 'Scan Direction'),
      condition: text(item.node, 'Index Cond'), orderBy: text(item.node, 'Order By'), heapFetches: count(item.node, 'Heap Fetches'),
    }))),

  nodeReport('cardinality', 'Check row estimation error', 'Compare planner rows with observed rows per loop. The factor is the larger divided by the smaller. Zero, unexecuted and unreported cases are labeled. Early termination can lower observations.',
    example(nested), nodes => nodes.map(cardinality)),

  nodeReport('loop-work', 'Measure repeated node work', 'Multiply reported per-loop rows and inclusive milliseconds by actual loops. Rounded averages make totals approximate. Node and parallel times can overlap.',
    example(nested), nodes => nodes.map(item => ({ ...at(item), ...loopWork(item.node, item.type) }))),

  nodeReport('discarded', 'Trace rows discarded by predicates', 'Estimate discarded rows over all loops for each reported filter, join-filter and index-recheck counter. Missing counters stay unreported.',
    example(nested), nodes => nodes.flatMap(item => ['Filter', 'Join Filter', 'Index Recheck'].flatMap(reason => {
      const perLoop = number(item.node, 'Rows Removed by ' + reason);
      if (perLoop === null) return [];
      const loops = measuredLoops(item.node);
      return [{ ...at(item), reason, perLoop, loops, approximateDiscarded: product(perLoop, loops, 'Discarded rows') }];
    }))),

  nodeReport('join-inputs', 'Inspect join sides and predicates', 'Find physical joins, identify their labeled outer and inner inputs and separate join conditions from post-join filters.',
    example(nested), nodes => nodes.filter(item => ['Nested Loop', 'Hash Join', 'Merge Join'].includes(item.type)).map(joinInputs)),

  nodeReport('sorts', 'Inspect sort methods and spill space', 'Inspect ordinary and incremental sort keys, memory or disk space, group measurements and per-worker sort details. Space is in KiB.',
    example({ 'Node Type': 'Sort', 'Sort Key': ['created_at'], 'Sort Method': 'external merge', 'Sort Space Used': 560,
      'Sort Space Type': 'Disk', Plans: [scan] }), nodes => nodes.filter(item => ['Sort', 'Incremental Sort'].includes(item.type)).map(sortReport)),

  nodeReport('hash-batches', 'Inspect hash batches and memory', 'Compare original and executed hash-build batches, or inspect hash aggregate partitions, batches and disk usage. Worker records are separate from node-level instrumentation.',
    example({ 'Node Type': 'Hash', 'Hash Buckets': 8192, 'Original Hash Buckets': 4096, 'Hash Batches': 4,
      'Original Hash Batches': 1, 'Peak Memory Usage': 244, Plans: [scan] }), nodes => nodes.filter(item => item.type === 'Hash' ||
      (item.type === 'Aggregate' && ['Hashed', 'Mixed'].includes(text(item.node, 'Strategy')))).map(hashReport)),

  report('buffers', 'Separate planning and execution buffers', 'Read planning counters and the inclusive root execution counters once per statement. The shared hit percentage uses only reported hits and reads.',
    example({ ...scan, 'Shared Hit Blocks': 6, 'Shared Read Blocks': 2 }, { Planning: { 'Shared Hit Blocks': 4, 'Shared Read Blocks': 0 } }),
    plans => plans.map(({ statement, raw }) => ({ statement, planning: buffers(objectField(raw, 'Planning')), execution: buffers(raw.Plan) }))),

  nodeReport('parallel-workers', 'Check parallel worker participation', 'Inspect Gather launch shortfalls and per-node worker measurements where reported. Worker details omit leader activity and appear only with suitable instrumentation.',
    example(parallel), parallelReport),

  nodeReport('pruned-branches', 'Inspect partition pruning evidence', 'Read removed subplans on Append and Merge Append and identify listed member paths with zero loops. A zero loop count alone does not establish why a member never ran.',
    example({ 'Node Type': 'Append', 'Subplans Removed': 2, Plans: [
      { ...scan, 'Parent Relationship': 'Member', 'Actual Loops': 1 }, { ...scan, 'Relation Name': 'orders_old', 'Parent Relationship': 'Member', 'Actual Loops': 0 },
    ] }), nodes => nodes.filter(item => ['Append', 'Merge Append'].includes(item.type)).map(pruning)),

  nodeReport('memoize', 'Measure executor memoization', 'Calculate cache hit share for each Memoize node or reported worker and inspect evictions, overflows and peak memory. Missing counters remain unknown.',
    example({ 'Node Type': 'Memoize', 'Cache Key': 'o.customer_id', 'Cache Mode': 'logical', 'Cache Hits': 80,
      'Cache Misses': 20, 'Cache Evictions': 2, 'Cache Overflows': 0, 'Peak Memory Usage': 12, Plans: [nested.Plans[1]] }),
    nodes => nodes.filter(item => item.type === 'Memoize').map(memoize)),

  report('wal', 'Measure statement WAL generation', 'Read inclusive WAL counters at the plan root and compute bytes per generated record when both measurements exist. Full-page images are reported separately.',
    example({ 'Node Type': 'ModifyTable', Operation: 'Update', 'Relation Name': 'orders', 'WAL Records': 10, 'WAL FPI': 1, 'WAL Bytes': 9600, Plans: [scan] }),
    plans => plans.map(({ statement, raw }) => {
      const records = count(raw.Plan, 'WAL Records'), bytes = count(raw.Plan, 'WAL Bytes');
      return { statement, records, fullPageImages: count(raw.Plan, 'WAL FPI'), bytes,
        bytesPerRecord: records && bytes !== null ? bytes / records : null };
    })),

  report('trigger-time', 'Attribute trigger call time', 'Inspect statement trigger names, relations, call counts and mean milliseconds per call. Missing timings and empty trigger lists remain distinguishable.',
    example({ 'Node Type': 'ModifyTable', Operation: 'Update', 'Relation Name': 'orders' },
      { Triggers: [{ 'Trigger Name': 'order_modified', Relation: 'orders', Time: 0.48, Calls: 8 }] }), plans => plans.map(triggers)),

  report('jit', 'Break down JIT compilation', 'Read generated function counts, enabled options and reported phase times. Deform time is part of generation. Older numeric and newer nested generation timings are supported.',
    example(scan, { JIT: { Functions: 4, Options: { Inlining: false, Optimization: false, Expressions: true, Deforming: true },
      Timing: { Generation: { Deform: 0.02, Total: 0.3 }, Inlining: 0, Optimization: 0.1, Emission: 1.2, Total: 1.6 } } }),
    plans => plans.map(jit)),

  nodeReport('subplans', 'Locate named subplan executions', 'Trace InitPlan and SubPlan attachments to their parent node and inspect execution counts and approximate rows produced across loops.',
    example({ 'Node Type': 'Result', Plans: [{ ...scan, 'Parent Relationship': 'InitPlan', 'Subplan Name': 'InitPlan 1', 'Actual Loops': 1, 'Actual Rows': 1 }] }),
    nodes => nodes.filter(item => ['InitPlan', 'SubPlan'].includes(text(item.node, 'Parent Relationship'))).map(item => ({
      ...at(item), parent: item.parent, role: text(item.node, 'Parent Relationship'), name: text(item.node, 'Subplan Name'), ...loopWork(item.node, item.type),
    }))),

  tool('pg-plan-diff', 'Compare plan positions', 'Compare before and after EXPLAIN arrays by statement and child position. Report changes to operator, role, relation, alias, index, row estimate and cost. Reordered nodes appear as positional changes.',
    JSON.stringify({ before: plan(scan), after: plan({ ...scan, 'Node Type': 'Index Scan', 'Index Name': 'orders_open_idx', 'Total Cost': 12 }) }, null, 2), compare),
];
