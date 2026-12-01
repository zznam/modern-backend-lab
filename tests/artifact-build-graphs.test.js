import { describe, expect, it } from 'vitest';
import { buildGraphTools } from '../public/artifact-tools/build-graphs.js';
import { execute } from '../public/artifact-tools/model.js';

const byId = new Map(buildGraphTools.map(t => [t.id.slice('build-graph-'.length), t]));
const graph = [
  { id: 'ship', dependsOn: ['test', 'bin', 'src'], duration: 1, owner: 'release' },
  { id: 'src', duration: 2 }, { id: 'docs', duration: 4 },
  { id: 'test', dependsOn: ['src'], duration: 5 }, { id: 'bin', dependsOn: ['src'], duration: 3 },
];
function run(id, source, option) {
  const t = byId.get(id);
  const text = execute(t, JSON.stringify(source), option === undefined ? '' : JSON.stringify(option));
  return t.format === 'json' ? JSON.parse(text) : text;
}
const node = (id, dependsOn = []) => ({ id, dependsOn });

describe('build graph artifacts', () => {
  it('exposes eighteen distinct executable tools with worked examples', () => {
    expect(byId.size).toBe(18);
    for (const t of byId.values()) expect(execute(t, t.example, t.parameter?.example)).toBeTruthy();
  });

  it('provides a closed cycle witness without unrelated prefix tasks', () => {
    expect(run('cycle', [node('s', ['a']), node('a', ['b']), node('b', ['a'])])).toEqual({ cycle: ['a', 'b', 'a'] });
    expect(run('cycle', [node('v', ['v'])])).toEqual({ cycle: ['v', 'v'] });
    expect(run('cycle', graph)).toEqual({ cycle: null });
  });

  it('returns a longest dependency chain even when declarations are out of order', () => {
    expect(run('critical-path', graph)).toEqual({ path: ['src', 'test', 'ship'], durationSeconds: 8 });
    expect(run('critical-path', [])).toEqual({ path: [], durationSeconds: 0 });
    expect(run('critical-path', [node('join', ['z', 'a']), node('a'), node('z')]).path).toEqual(['z', 'join']);
  });

  it('computes earliest starts and latest finishes across disconnected components', () => {
    expect(run('slack', graph)).toEqual([
      { id: 'ship', earliestStart: 7, earliestFinish: 8, latestStart: 7, latestFinish: 8, slackSeconds: 0 },
      { id: 'src', earliestStart: 0, earliestFinish: 2, latestStart: 0, latestFinish: 2, slackSeconds: 0 },
      { id: 'docs', earliestStart: 0, earliestFinish: 4, latestStart: 4, latestFinish: 8, slackSeconds: 4 },
      { id: 'test', earliestStart: 2, earliestFinish: 7, latestStart: 2, latestFinish: 7, slackSeconds: 0 },
      { id: 'bin', earliestStart: 2, earliestFinish: 5, latestStart: 4, latestFinish: 7, slackSeconds: 2 },
    ]);
  });

  it('measures minimum affected distance across multiple changed inputs', () => {
    expect(run('affected', graph, ['src', 'bin'])).toEqual([
      { id: 'src', distance: 0 }, { id: 'bin', distance: 0 }, { id: 'ship', distance: 1 }, { id: 'test', distance: 1 },
    ]);
  });

  it('releases simultaneous completions before assigning ready work by input order', () => {
    const tasks = [node('join', ['a', 'b']), node('a'), node('b'), node('extra')];
    expect(run('workers', tasks, 2)).toEqual({ elapsedSeconds: 2, assignments: [
      { task: 'a', worker: 1, start: 0, finish: 1 }, { task: 'b', worker: 2, start: 0, finish: 1 },
      { task: 'join', worker: 1, start: 1, finish: 2 }, { task: 'extra', worker: 2, start: 1, finish: 2 },
    ] });
    expect(run('workers', graph, 1).elapsedSeconds).toBe(15);
    expect(run('workers', [], 1)).toEqual({ elapsedSeconds: 0, assignments: [] });
  });

  it('removes transitive direct requirements while preserving the other task fields', () => {
    expect(run('reduce', graph)[0]).toEqual({ ...graph[0], dependsOn: ['test', 'bin'] });
    const reduced = run('reduce', graph);
    expect(run('reduce', reduced)).toEqual(reduced);
    for (const task of graph) {
      expect(run('target-slice', reduced, [task.id]).map(v => v.id)).toEqual(run('target-slice', graph, [task.id]).map(v => v.id));
    }
  });

  it('slices multiple targets in source order including an independent target', () => {
    expect(run('target-slice', graph, ['docs', 'bin'])).toEqual([graph[1], graph[2], graph[4]]);
  });

  it('prunes at a valid cache hit but keeps a prerequisite needed through an uncached branch', () => {
    expect(run('cache-plan', graph, { targets: ['ship'], cached: ['test', 'bin'] })).toEqual({
      run: ['src', 'ship'], restore: ['test', 'bin'], skipped: ['docs'],
    });
    expect(run('cache-plan', graph, { targets: ['ship'], cached: ['ship', 'src'] })).toEqual({
      run: [], restore: ['ship'], skipped: ['src', 'docs', 'test', 'bin'],
    });
  });

  it('attributes each blocked job to all upstream failures without repeated causes', () => {
    expect(run('failure-impact', graph, ['src', 'bin'])).toEqual([
      { id: 'ship', blockedBy: ['src', 'bin'] }, { id: 'test', blockedBy: ['src'] },
    ]);
  });

  it('compares task identities, edge membership, and effective durations', () => {
    const after = [{ ...graph[0], dependsOn: ['src', 'bin', 'docs'], duration: 4 }, { ...graph[1], owner: 'frontend' },
      graph[2], graph[4], node('bench', ['bin'])];
    expect(run('compare', { before: graph, after })).toEqual({ added: ['bench'], removed: ['test'], changed: [
      { id: 'ship', addedPrerequisites: ['docs'], removedPrerequisites: ['test'], beforeSeconds: 1, afterSeconds: 4 },
    ] });
    expect(run('compare', { before: graph, after: [{ ...graph[0], dependsOn: ['bin', 'test', 'src'] }, ...graph.slice(1)] }).changed).toEqual([]);
  });

  it('computes synchronized barrier times including delays caused by unrelated long jobs', () => {
    expect(run('barriers', graph)).toEqual({ elapsedSeconds: 10, waves: [
      { wave: 1, tasks: ['src', 'docs'], start: 0, finish: 4 },
      { wave: 2, tasks: ['test', 'bin'], start: 4, finish: 9 },
      { wave: 3, tasks: ['ship'], start: 9, finish: 10 },
    ] });
  });

  it('partitions pipelines using edges in both directions', () => {
    expect(run('components', graph)).toEqual([['ship', 'src', 'test', 'bin'], ['docs']]);
  });

  it('explains the shortest dependency path and distinguishes an unrelated target', () => {
    expect(run('explain', graph, { target: 'ship', prerequisite: 'src' })).toEqual({ path: ['ship', 'src'] });
    expect(run('explain', graph, { target: 'src', prerequisite: 'ship' })).toEqual({ path: null });
  });

  it('contracts nested and branching intermediate tasks while deduplicating replacement edges', () => {
    const tasks = [node('z', ['m2', 'a']), node('m2', ['m1', 'b']), node('m1', ['a', 'b']), node('a'), node('b')];
    expect(run('contract', tasks, ['m1', 'm2'])).toEqual([node('z', ['a', 'b']), node('a'), node('b')]);
  });

  it('produces a ready frontier and lists outstanding direct inputs', () => {
    expect(run('frontier', graph, ['src', 'bin'])).toEqual({ ready: ['docs', 'test'], waiting: [{ id: 'ship', missing: ['test'] }] });
    expect(run('frontier', graph, graph.map(task => task.id))).toEqual({ ready: [], waiting: [] });
  });

  it('quotes DOT node names, represents isolated tasks, and draws prerequisites first', () => {
    const id = 'a"\\b';
    expect(run('dot', [node('isolated'), node('out', [id]), node(id)])).toBe([
      'digraph build {', '  "isolated";', '  "out";', '  ' + JSON.stringify(id) + ';', '  ' + JSON.stringify(id) + ' -> "out";', '}',
    ].join('\n'));
  });

  it('accounts for a competing critical path and a minimum duration of one second', () => {
    expect(run('speedup', graph, 9)).toEqual([
      { id: 'ship', proposedDuration: 1, elapsedSeconds: 8, savedSeconds: 0 },
      { id: 'src', proposedDuration: 1, elapsedSeconds: 7, savedSeconds: 1 },
      { id: 'docs', proposedDuration: 1, elapsedSeconds: 8, savedSeconds: 0 },
      { id: 'test', proposedDuration: 1, elapsedSeconds: 6, savedSeconds: 2 },
      { id: 'bin', proposedDuration: 1, elapsedSeconds: 8, savedSeconds: 0 },
    ]);
    const tied = [node('out', ['a', 'b']), { id: 'a', duration: 3 }, { id: 'b', duration: 3 }];
    expect(run('speedup', tied, 2).every(row => row.savedSeconds === 0)).toBe(true);
  });

  it('intersects strict ancestors and handles unrelated targets', () => {
    expect(run('shared-inputs', graph, ['ship', 'bin'])).toEqual(['src']);
    expect(run('shared-inputs', graph, ['ship', 'docs'])).toEqual([]);
  });

  it('supports prototype-named identifiers and the full permitted chain depth', () => {
    const prototypeNames = [node('__proto__'), node('constructor', ['__proto__'])];
    expect(run('critical-path', prototypeNames).path).toEqual(['__proto__', 'constructor']);
    const chain = Array.from({ length: 128 }, (_, i) => node('n' + i, i ? ['n' + (i - 1)] : []));
    expect(run('critical-path', chain.reverse()).durationSeconds).toBe(128);
  });

  it.each([
    ['critical-path', [node('a', ['b'])]], ['critical-path', [node('a'), node('a')]],
    ['cycle', [node('a', ['b', 'b']), node('b')]], ['workers', [node('s', ['s'])], 2],
    ['barriers', [node('a', ['b']), node('b', ['a'])]], ['reduce', [{ id: 'line\nbreak' }]],
    ['affected', graph, ['bad']], ['affected', graph, []], ['failure-impact', graph, ['bin', 'bin']],
    ['workers', graph, 0], ['workers', graph, 1.5], ['workers', [{ id: 'a', duration: null }], 1],
    ['target-slice', {}, ['a']], ['cache-plan', graph, { targets: ['ship'] }],
    ['contract', graph, ['nobody']], ['frontier', graph, ['test']], ['speedup', graph, -4],
    ['shared-inputs', graph, ['ship']], ['explain', graph, { target: 'ship', prerequisite: null }],
    ['dot', [node('a', [{}])]], ['compare', { before: [], after: null }],
    ['components', Array.from({ length: 129 }, (_, i) => node('n' + i))],
  ])('%s rejects invalid manifests or options %#', (id, source, option) => {
    expect(() => run(id, source, option)).toThrow();
  });
});
