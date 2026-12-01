import { fail } from './model.js';
import { array, records } from './record-formats.js';

export function integer(value, low, high, name) {
  if (!Number.isSafeInteger(value) || value < low || value > high) fail(`${name} must be an integer from ${low} to ${high}.`);
  return value;
}

export function graph(value) {
  const rows = records(value, 'Task manifest');
  if (rows.length > 128) fail('Use up to 128 tasks per manifest.');
  const ids = rows.map(row => row.id);
  if (ids.some(id => typeof id !== 'string' || !id.trim() || id.length > 96 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(id))) {
    fail('Task IDs must be nonempty single-line strings of at most 96 characters.');
  }
  if (new Set(ids).size !== ids.length) fail('Task IDs must be unique.');
  const deps = new Map(), children = new Map(ids.map(id => [id, []])), duration = new Map();
  for (const row of rows) {
    const parents = row.dependsOn === undefined ? [] : array(row.dependsOn, 'dependsOn');
    if (new Set(parents).size !== parents.length) fail(`Duplicate prerequisites on ${row.id}.`);
    for (const parent of parents) {
      if (typeof parent !== 'string') fail('Prerequisite IDs must be strings.');
      if (!children.has(parent)) fail(`Unknown prerequisite on ${row.id}: ${parent}.`);
      children.get(parent).push(row.id);
    }
    deps.set(row.id, parents);
    duration.set(row.id, integer(row.duration === undefined ? 1 : row.duration, 1, 86400, 'Task duration in seconds'));
  }
  return { rows, ids, deps, children, duration };
}

// DFS keeps the active stack so a back edge yields an actual closed walk.
export function traverse(g) {
  const order = [], stack = [], active = new Set(), done = new Set();
  function visit(id) {
    if (done.has(id)) return null;
    if (active.has(id)) return [...stack.slice(stack.indexOf(id)), id];
    active.add(id);
    stack.push(id);
    for (const parent of g.deps.get(id)) {
      const cycle = visit(parent);
      if (cycle) return cycle;
    }
    stack.pop();
    active.delete(id);
    done.add(id);
    order.push(id);
    return null;
  }
  for (const id of g.ids) {
    const cycle = visit(id);
    if (cycle) return { cycle, order: [] };
  }
  return { cycle: null, order };
}

export function requireDag(g) {
  const { cycle, order } = traverse(g);
  if (cycle) fail('Task dependency cycle: ' + cycle.join(' → '));
  return order;
}

export function selected(g, raw, name, min = 1) {
  const ids = array(raw, name);
  if (ids.length < min || new Set(ids).size !== ids.length || ids.some(id => !g.deps.has(id))) {
    fail(`${name} must contain distinct, known task IDs (minimum ${min}).`);
  }
  return ids;
}

// A multi-source breadth-first walk supplies both the shortest distance and one path.
export function walk(edges, seeds, stop = new Set()) {
  const reached = new Map(seeds.map(id => [id, { depth: 0, via: null }]));
  const queue = [...seeds];
  for (let index = 0; index < queue.length; index++) {
    const id = queue[index];
    if (stop.has(id)) continue;
    for (const next of edges.get(id)) {
      if (reached.has(next)) continue;
      reached.set(next, { depth: reached.get(id).depth + 1, via: id });
      queue.push(next);
    }
  }
  return reached;
}

export function timings(g, order, durations = g.duration) {
  const starts = new Map(), finishes = new Map(), predecessor = new Map();
  let elapsed = 0;
  for (const id of order) {
    let start = 0;
    for (const dep of g.deps.get(id)) {
      if (finishes.get(dep) > start) {
        start = finishes.get(dep);
        predecessor.set(id, dep);
      }
    }
    starts.set(id, start);
    const finish = start + durations.get(id);
    finishes.set(id, finish);
    elapsed = Math.max(elapsed, finish);
  }
  return { starts, finishes, predecessor, elapsed };
}

export function simulateWorkers(g, count) {
  const waiting = new Set(g.ids), finished = new Set();
  const workers = Array(count).fill(null), assignments = [];
  let now = 0;
  while (finished.size < g.ids.length) {
    for (let worker = 0; worker < workers.length; worker++) {
      if (workers[worker]?.finish === now) {
        finished.add(workers[worker].task);
        workers[worker] = null;
      }
    }
    for (const id of waiting) {
      const slot = workers.indexOf(null);
      if (slot === -1) break;
      if (!g.deps.get(id).every(dep => finished.has(dep))) continue;
      const run = { task: id, worker: slot + 1, start: now, finish: now + g.duration.get(id) };
      workers[slot] = run;
      assignments.push(run);
      waiting.delete(id);
    }
    const running = workers.filter(Boolean);
    if (running.length) now = Math.min(...running.map(run => run.finish));
  }
  return { elapsedSeconds: now, assignments };
}
