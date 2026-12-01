import { tool, parseJson, fail } from './model.js';
import { object } from './record-formats.js';
import { graph, integer, requireDag, selected, simulateWorkers, timings, traverse, walk } from './build-graph-model.js';

const sample = JSON.stringify([
  { id: 'types', duration: 2 }, { id: 'lint', duration: 3 },
  { id: 'compile', dependsOn: ['types'], duration: 6 }, { id: 'unit', dependsOn: ['compile'], duration: 4 },
  { id: 'package', dependsOn: ['types', 'compile'], duration: 1 }, { id: 'publish', dependsOn: ['unit', 'package'], duration: 2 },
], null, 2);
const cyclicSample = '[{"id":"generate","dependsOn":["compile"]},{"id":"compile","dependsOn":["generate"]}]';
const shape = ' Input is an array of up to 128 tasks with a unique id, optional dependsOn IDs, and optional integer duration in seconds (1–86400, default 1).';
const param = (label, example) => ({ parameter: { label, example: JSON.stringify(example) } });

function dagTool(id, title, description, run, options) {
  return tool('build-graph-' + id, title, description + shape, sample, (s, p) => {
    const g = graph(parseJson(s));
    return run(g, requireDag(g), p ? parseJson(p) : undefined);
  }, options);
}

function criticalPath(g, order) {
  const { finishes, predecessor, elapsed } = timings(g, order);
  const path = [];
  let current = g.ids.find(id => finishes.get(id) === elapsed);
  while (current !== undefined) {
    path.push(current);
    current = predecessor.get(current);
  }
  return { durationSeconds: elapsed, path: path.reverse() };
}

function floatTable(g, order) {
  const { starts, finishes, elapsed } = timings(g, order), latest = new Map();
  for (const id of [...order].reverse()) {
    const dependents = g.children.get(id);
    const latestFinish = dependents.length ? Math.min(...dependents.map(next => latest.get(next))) : elapsed;
    latest.set(id, latestFinish - g.duration.get(id));
  }
  return g.ids.map(id => ({
    id, earliestStart: starts.get(id), earliestFinish: finishes.get(id), latestStart: latest.get(id),
    latestFinish: latest.get(id) + g.duration.get(id), slackSeconds: latest.get(id) - starts.get(id),
  }));
}

function reduce(g, order) {
  const ancestors = new Map();
  for (const id of order) {
    const transitive = new Set();
    for (const parent of g.deps.get(id)) {
      for (const ancestor of ancestors.get(parent)) transitive.add(ancestor);
    }
    ancestors.set(id, new Set([...transitive, ...g.deps.get(id)]));
  }
  return g.rows.map(row => ({
    ...row, dependsOn: g.deps.get(row.id).filter(parent =>
      !g.deps.get(row.id).some(other => ancestors.get(other).has(parent))),
  }));
}

function incremental(g, order, p) {
  const options = object(p, 'Cache options');
  const targets = selected(g, options.targets, 'Targets');
  const cached = new Set(selected(g, options.cached, 'Cached tasks', 0));
  const needed = walk(g.deps, targets, cached);
  return {
    run: order.filter(id => needed.has(id) && !cached.has(id)),
    restore: order.filter(id => needed.has(id) && cached.has(id)),
    skipped: g.ids.filter(id => !needed.has(id)),
  };
}

function compare(source) {
  const { before, after } = object(parseJson(source));
  const left = graph(before), right = graph(after), changed = [];
  for (const id of right.ids) {
    if (!left.deps.has(id)) continue;
    const addedPrerequisites = right.deps.get(id).filter(dep => !left.deps.get(id).includes(dep));
    const removedPrerequisites = left.deps.get(id).filter(dep => !right.deps.get(id).includes(dep));
    const beforeSeconds = left.duration.get(id), afterSeconds = right.duration.get(id);
    if (addedPrerequisites.length || removedPrerequisites.length || beforeSeconds !== afterSeconds) {
      changed.push({ id, addedPrerequisites, removedPrerequisites, beforeSeconds, afterSeconds });
    }
  }
  return { added: right.ids.filter(id => !left.deps.has(id)), removed: left.ids.filter(id => !right.deps.has(id)), changed };
}

function barrierWaves(g, order) {
  const level = new Map();
  for (const id of order) level.set(id, 1 + Math.max(0, ...g.deps.get(id).map(dep => level.get(dep))));
  const waves = [];
  let elapsedSeconds = 0;
  for (let i = 1; i <= Math.max(0, ...level.values()); i++) {
    const tasks = g.ids.filter(id => level.get(id) === i);
    const duration = Math.max(...tasks.map(id => g.duration.get(id)));
    waves.push({ wave: i, tasks, start: elapsedSeconds, finish: elapsedSeconds + duration });
    elapsedSeconds += duration;
  }
  return { waves, elapsedSeconds };
}

function contract(g, order, p) {
  const removed = new Set(selected(g, p, 'Omitted tasks'));
  const rewritten = new Map();
  for (const id of order) {
    const parents = new Set();
    for (const parent of g.deps.get(id)) {
      if (removed.has(parent)) {
        for (const ancestor of rewritten.get(parent)) parents.add(ancestor);
      } else parents.add(parent);
    }
    rewritten.set(id, parents);
  }
  return g.rows.filter(row => !removed.has(row.id)).map(row => ({ ...row, dependsOn: [...rewritten.get(row.id)] }));
}

export const buildGraphTools = [
  tool('build-graph-cycle', 'Find a dependency cycle', 'Return one closed prerequisite chain, or null if the graph is acyclic. Inspect tasks and prerequisites in declaration order.' + shape,
    cyclicSample, s => ({ cycle: traverse(graph(parseJson(s))).cycle })),
  dagTool('critical-path', 'Find the build critical path', 'Measure the longest dependency chain with unlimited workers. Equal paths use the first declared end task and prerequisite.',
    criticalPath),
  dagTool('slack', 'Calculate task start windows', 'Compute earliest and latest start and finish times without extending the unlimited-worker build. All offsets and total slack are in seconds.',
    floatTable),
  dagTool('affected', 'Trace a change’s rebuild radius', 'Starting at the changed tasks, find all affected dependents and their shortest edge distance from a change.',
    (g, _, p) => [...walk(g.children, selected(g, p, 'Changed tasks'))].map(([id, point]) => ({ id, distance: point.depth })),
    param('Changed task IDs (JSON array)', ['compile'])),
  dagTool('workers', 'Simulate a bounded worker pool', 'Dispatch ready tasks in manifest order to the lowest free worker number. Release every task finishing at the same instant before assigning more work. Durations are nonpreemptive.',
    (g, _, p) => simulateWorkers(g, integer(p, 1, 64, 'Worker count')), param('Worker count', 2)),
  dagTool('reduce', 'Remove redundant dependency edges', 'Produce an equivalent manifest by dropping direct prerequisites already reachable through another prerequisite. Preserve task metadata and order.',
    reduce),
  dagTool('target-slice', 'Extract a target build manifest', 'Retain selected targets and every transitive prerequisite, preserving task metadata and the original declaration order.',
    (g, _, p) => {
      const needed = walk(g.deps, selected(g, p, 'Targets'));
      return g.rows.filter(row => needed.has(row.id));
    }, param('Target IDs (JSON array)', ['package'])),
  dagTool('cache-plan', 'Plan a build using cached outputs', 'Treat listed cache entries as valid complete outputs. Stop upstream traversal at each hit and list required runs in dependency order.',
    incremental, param('Targets and cached task IDs (JSON)', { targets: ['publish'], cached: ['compile'] })),
  dagTool('failure-impact', 'Attribute blocked builds to failed tasks', 'Report each otherwise healthy downstream task with the failed ancestors that block it. Independent tasks are omitted.',
    (g, _, p) => {
      const failures = selected(g, p, 'Failed tasks');
      const causes = new Map(g.ids.map(id => [id, []]));
      for (const failure of failures) {
        for (const id of walk(g.children, [failure]).keys()) causes.get(id).push(failure);
      }
      return g.ids.filter(id => !failures.includes(id) && causes.get(id).length).map(id => ({ id, blockedBy: causes.get(id) }));
    }, param('Failed task IDs (JSON array)', ['unit', 'package'])),
  tool('build-graph-compare', 'Compare build manifests', 'Compare before and after task arrays by ID. Report additions, removals, and changes to duration or prerequisite membership for tasks present in both. Ignore declaration order and extra metadata.' + shape.replace('Input is an array', 'Each manifest is an array'),
    '{"before":[{"id":"compile","duration":4}],"after":[{"id":"types"},{"id":"compile","dependsOn":["types"],"duration":3}]}', compare),
  dagTool('barriers', 'Plan barrier-separated build waves', 'Run all tasks in a dependency level concurrently, then wait for the slowest before admitting the next wave. Report wave membership and wall-clock boundaries.',
    barrierWaves),
  dagTool('components', 'Partition independent pipelines', 'Find disjoint task groups by following prerequisites and dependents in either direction. Each group can run without inputs from another group.',
    g => {
      const neighbors = new Map(g.ids.map(id => [id, [...g.deps.get(id), ...g.children.get(id)]]));
      const seen = new Set(), groups = [];
      for (const id of g.ids) {
        if (seen.has(id)) continue;
        const group = walk(neighbors, [id]);
        groups.push(g.ids.filter(task => group.has(task)));
        for (const member of group.keys()) seen.add(member);
      }
      return groups;
    }),
  dagTool('explain', 'Explain why a task requires another', 'Show a shortest prerequisite chain from the target to the requested prerequisite. A missing relationship yields a null path.',
    (g, _, p) => {
      const { target, prerequisite } = object(p, 'Dependency query');
      selected(g, [target], 'Target');
      selected(g, [prerequisite], 'Prerequisite');
      const reached = walk(g.deps, [target]);
      if (!reached.has(prerequisite)) return { path: null };
      const path = [];
      for (let id = prerequisite; id !== null; id = reached.get(id).via) path.push(id);
      return { path: path.reverse() };
    }, param('Target and prerequisite IDs (JSON)', { target: 'publish', prerequisite: 'types' })),
  dagTool('contract', 'Bypass intermediate build tasks', 'Remove selected tasks and their durations. Rewire surviving consumers to the nearest surviving prerequisites on each omitted branch, retaining task metadata.',
    contract, param('Task IDs to omit (JSON array)', ['compile'])),
  dagTool('frontier', 'Find resumable build tasks', 'From a completed task set, list unfinished tasks ready to dispatch and direct outstanding prerequisites for waiting tasks. Completion must include each prerequisite.',
    (g, _, p) => {
      const done = new Set(selected(g, p, 'Completed tasks', 0));
      for (const id of done) if (g.deps.get(id).some(dep => !done.has(dep))) fail(`Completed task ${id} has an unfinished prerequisite.`);
      const ready = [], waiting = [];
      for (const id of g.ids) {
        if (done.has(id)) continue;
        const missing = g.deps.get(id).filter(dep => !done.has(dep));
        if (missing.length) waiting.push({ id, missing });
        else ready.push(id);
      }
      return { ready, waiting };
    }, param('Completed task IDs (JSON array)', ['types'])),
  tool('build-graph-dot', 'Export a Graphviz build diagram', 'Emit a DOT digraph with edges from prerequisite to consumer. Include isolated tasks and cycles. Quote every task ID.' + shape,
    sample, s => {
      const g = graph(parseJson(s));
      const lines = g.ids.map(id => '  ' + JSON.stringify(id) + ';');
      for (const id of g.ids) {
        for (const dep of g.deps.get(id)) lines.push('  ' + JSON.stringify(dep) + ' -> ' + JSON.stringify(id) + ';');
      }
      return ['digraph build {', ...lines, '}'].join('\n');
    }, { format: 'dot' }),
  dagTool('speedup', 'Forecast task optimization savings', 'Shorten each task independently by the requested seconds, with a one-second minimum. Recompute build completion on unlimited workers and report the actual time saved.',
    (g, order, p) => {
      const reduction = integer(p, 1, 86400, 'Proposed seconds saved'), baseline = timings(g, order).elapsed;
      return g.ids.map(id => {
        const durations = new Map(g.duration);
        durations.set(id, Math.max(1, durations.get(id) - reduction));
        const elapsedSeconds = timings(g, order, durations).elapsed;
        return { id, proposedDuration: durations.get(id), elapsedSeconds, savedSeconds: baseline - elapsedSeconds };
      });
    }, param('Proposed reduction (seconds)', 3)),
  dagTool('shared-inputs', 'Find inputs shared by build targets', 'Intersect the strict prerequisite sets of at least two targets to identify reusable build inputs. Preserve manifest order.',
    (g, _, p) => {
      const targets = selected(g, p, 'Targets', 2);
      const inputs = targets.map(id => {
        const reached = walk(g.deps, [id]);
        reached.delete(id);
        return reached;
      });
      return g.ids.filter(id => inputs.every(set => set.has(id)));
    }, param('Target IDs (JSON array)', ['unit', 'package'])),
];
