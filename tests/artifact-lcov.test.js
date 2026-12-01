import { describe, expect, it } from 'vitest';
import { execute } from '../public/artifact-tools/model.js';
import { lcovTools } from '../public/artifact-tools/lcov.js';

const tools = new Map(lcovTools.map(t => [t.id.slice(5), t]));
const start = 'lib/core/a.js', clean = 'lib/clean.js', edge = 'lib/edge.js';
const record = (test, file, ...details) => ['TN:' + test, 'SF:' + file, ...details, 'end_of_record'].join('\n');
const trace = [
  record('A', start, 'VER:abc', 'FN:1,4,accept(item,id)', 'FNDA:1,accept(item,id)', 'DA:1,2,abc123', 'DA:2,0', 'DA:3,0', 'DA:4,0', 'DA:7,3',
    'BRDA:1,0,yes,1', 'BRDA:1,0,no,0', 'BRDA:3,e0,retry(x,y),-'),
  record('A', clean, 'DA:8,4'), record('A', start, 'DA:1,2,abc123', 'BRDA:1,0,no,-'),
  record('B', start, 'VER:abc', 'FN:1,accept(item,id)', 'FNDA:0,accept(item,id)', 'DA:1,1,abc123', 'DA:2,2', 'DA:3,0',
    'DA:4,0', 'DA:6,0', 'DA:7,0', 'BRDA:1,0,yes,0', 'BRDA:1,0,no,0'),
  record('B', edge, 'DA:8,0', 'DA:9,1'),
].join('\n').replaceAll('\n', '\r\n');
const pair = { before: 'A', after: 'B' };
const frac = (hit, found) => ({ found, hit, percent: found === 0 ? null : hit * 100 / found });
function run(id, source = trace, parameter) {
  const def = tools.get(id);
  const result = execute(def, source, parameter === undefined ? '' : JSON.stringify(parameter));
  return def.format === 'json' ? JSON.parse(result) : result;
}

describe('LCOV artifact tools', () => {
  it('offers 18 individually executable examples', () => {
    expect(tools.size).toBe(18);
    for (const def of tools.values()) expect(execute(def, def.example, def.parameter?.example)).toBeTruthy();
  });
  it('computes weighted aggregate coverage over distinct instrumented sites and preserves an empty denominator', () => {
    expect(run('summary')).toEqual({ lines: frac(5, 9), functions: frac(1, 1), branches: frac(1, 3) });
    expect(run('summary', '\uFEFF# compiler header\nSF:./empty.js\nend_of_record\n')).toEqual({
      lines: frac(0, 0), functions: frac(0, 0), branches: frac(0, 0),
    });
  });
  it('rolls up files in each immediate directory including drive roots and pathless filenames', () => {
    const dirs = run('directories');
    expect(dirs).toMatchObject([
      { directory: 'lib', files: 2, lines: frac(2, 3) },
      { directory: 'lib/core', files: 1, lines: frac(3, 6) },
    ]);
    const paths = ['main.c', 'C:\\run.c', '/run.c'];
    expect(run('directories', paths.map(path => record('', path, 'DA:10,0')).join('\n')).map(d => d.directory)).toEqual(['.', '/', 'C:\\']);
  });
  it('tracks test-specific coverage without duplicating repeated source denominators', () => {
    expect(run('test-reach')).toMatchObject([
      { test: 'A', files: 2, lines: frac(3, 6) }, { test: 'B', files: 2, lines: frac(3, 8) },
    ]);
  });
  it('splits uncovered ranges at absent or covered lines', () => {
    expect(run('uncovered-ranges')).toEqual([
      { file: start, start: 3, end: 4 }, { file: start, start: 6, end: 6 }, { file: edge, start: 8, end: 8 },
    ]);
  });
  it('ranks merged hot lines, drops misses and breaks ties predictably', () => {
    expect(run('hot-lines', trace, 3)).toEqual([
      { file: start, line: 1, hits: 5 }, { file: clean, line: 8, hits: 4 }, { file: start, line: 7, hits: 3 },
    ]);
    expect(run('hot-lines', [record('', 'b', 'DA:1,2'), record('', 'a', 'DA:3,2', 'DA:2,2')].join('\n'), 1)).toEqual([{ file: 'a', line: 2, hits: 2 }]);
  });
  it('distinguishes fully unevaluated branches from a measured zero across repeat runs, including expression names', () => {
    expect(run('branch-gaps')).toEqual([
      { file: start, line: 1, block: '0', hit: 1, untaken: ['no'], unevaluated: [] },
      { file: start, line: 3, block: 'e0', hit: 0, untaken: [], unevaluated: ['retry(x,y)'] },
    ]);
  });
  it('preserves fallthrough, unreachable and alternate branch locations, excluding unreachable outcomes from BRF and BRH', () => {
    const input = record('A', 'a', 'BRDA:7,f0,0,3', 'BRDA:7,U0,0,0', 'BRDA:7,fU0,0,2', 'BRDA:7,e1^8,guard,-', 'BRF:2', 'BRH:1');
    expect(run('summary', input).branches).toEqual(frac(1, 2));
    expect(run('branch-gaps', input)).toEqual([{ file: 'a', line: 7, block: 'e1^8', hit: 0, untaken: [], unevaluated: ['guard'] }]);
    const normalized = run('normalize', input);
    for (const detail of ['BRDA:7,f0,0,3', 'BRDA:7,U0,0,0', 'BRDA:7,fU0,0,2', 'BRDA:7,e1^8,guard,-']) expect(normalized).toContain(detail);
    expect(run('summary-audit', normalized)).toEqual([]);
  });
  it('reports inclusive instrumented function bodies, preserving missing legacy ends and modern groups', () => {
    expect(run('function-bodies')).toEqual([{ file: start, start: 1, end: 4, called: true,
      aliases: [{ name: 'accept(item,id)', hits: 1 }], bodyLines: frac(2, 4) }]);
    expect(run('function-bodies', record('', 'f', 'FN:7,func', 'FNDA:0,func'))[0]).toMatchObject({ start: 7, end: null, bodyLines: null });
    const aliases = [record('one', 'f', 'FNL:11,7,9', 'FNA:11,0,alias,b', 'FNA:11,1,alias-a', 'DA:6,1', 'DA:8,0'),
      record('two', 'f', 'FNL:2,7,9', 'FNA:2,2,alias,b')].join('\n');
    expect(run('summary', aliases).functions).toEqual(frac(1, 1));
    expect(run('function-bodies', aliases)).toEqual([{ file: 'f', start: 7, end: 9, called: true, bodyLines: frac(0, 1),
      aliases: [{ name: 'alias,b', hits: 2 }, { name: 'alias-a', hits: 1 }] }]);
    expect(run('normalize', run('normalize', aliases))).toBe(run('normalize', aliases));
  });
  it('evaluates each requested file gate, with unmeasured metrics explicit and thresholds unrounded', () => {
    const reports = run('file-gates', trace, { lines: 50, branches: 33.34 });
    expect(reports.find(r => r.file === start)).toEqual({ file: start, passed: false, checks: [
      { metric: 'lines', minimum: 50, actual: 50, status: 'pass' },
      { metric: 'branches', minimum: 33.34, actual: 100 / 3, status: 'fail' },
    ] });
    expect(reports.find(r => r.file === clean).checks[1].status).toBe('unmeasured');
    expect(run('file-gates', trace, { lines: 50 }).every(file => file.passed)).toBe(true);
  });
  it('normalizes duplicate test records while preserving known-zero, unknown branches, version, checksum and test identities', () => {
    const text = run('normalize');
    expect(text.split('end_of_record')).toHaveLength(5);
    expect(text).toContain('DA:1,4,abc123');
    expect(text).toContain('BRDA:1,0,no,0');
    expect(text).toContain('BRDA:3,e0,retry(x,y),-');
    expect(text).toContain('VER:abc');
    expect(run('normalize', text)).toBe(text);
    expect(run('test-reach', text)).toEqual(run('test-reach'));
  });
  it('extracts a reusable named trace and supports unnamed tests', () => {
    const text = run('test-extract', trace, 'A');
    expect(run('test-reach', text)).toHaveLength(1);
    expect(run('summary', text).lines).toEqual(frac(3, 6));
    expect(run('test-extract', record('', 'app', 'DA:4,1'), '')).toContain('TN:\nSF:app');
  });
  it('attributes unique reached lines to exactly one distinct test', () => {
    expect(run('exclusive-lines')).toEqual([
      { test: 'A', file: clean, line: 8 }, { test: 'A', file: start, line: 7 },
      { test: 'B', file: start, line: 2 }, { test: 'B', file: edge, line: 9 },
    ]);
  });
  it('computes overlap only over reached file and line pairs', () => {
    expect(run('test-overlap', trace, pair)).toEqual({ shared: 1, onlyBefore: 2, onlyAfter: 2, union: 5, jaccard: 0.2 });
    const empty = [record('A', 'a', 'DA:1,0'), record('B', 'a', 'DA:1,0')].join('\n');
    expect(run('test-overlap', empty, pair).jaccard).toBeNull();
  });
  it('matches changed lines exactly, excluding untracked positions from the denominator', () => {
    expect(run('changed-lines', trace, { [start]: [1, 3, 5], 'src/other': [4] })).toEqual({
      coverage: frac(1, 2), changes: [
        { file: start, line: 1, status: 'hit' }, { file: start, line: 3, status: 'missed' },
        { file: start, line: 5, status: 'untracked' }, { file: 'src/other', line: 4, status: 'untracked' },
      ],
    });
  });
  it('distinguishes coverage regressions from instrumentation changes between a baseline and a candidate', () => {
    expect(run('baseline-diff', trace, pair)).toEqual([
      { file: clean, line: 8, change: 'removed instrumentation', beforeHits: 4, afterHits: null },
      { file: start, line: 2, change: 'gained coverage', beforeHits: 0, afterHits: 2 },
      { file: start, line: 6, change: 'added instrumentation', beforeHits: null, afterHits: 0 },
      { file: start, line: 7, change: 'lost coverage', beforeHits: 3, afterHits: 0 },
      { file: edge, line: 8, change: 'added instrumentation', beforeHits: null, afterHits: 0 },
      { file: edge, line: 9, change: 'added instrumentation', beforeHits: null, afterHits: 1 },
    ]);
  });
  it('rounds a target up to an achievable number of covered lines', () => {
    expect(run('target-gap', trace, 80)).toEqual({ ...frac(5, 9), targetPercent: 80, requiredHit: 8, additionalLines: 3 });
    expect(run('target-gap', trace, 33.34).additionalLines).toBe(0);
    const full = record('', 'a', ...Array.from({ length: 1000 }, (_, i) => 'DA:' + (i + 1) + ',0'));
    expect(run('target-gap', full, 14.2).additionalLines).toBe(142);
  });
  it('greedily retains observed reach with deterministic ties and explicit redundant tests', () => {
    const withRedundancy = trace + '\n' + record('C', start, 'DA:1,3');
    expect(run('suite-cover', withRedundancy)).toEqual({ coveredLines: 5, selection: [
      { test: 'A', addedLines: 3 }, { test: 'B', addedLines: 2 },
    ], remaining: ['C'] });
  });
  it('applies half-open histogram buckets to the summed line hits', () => {
    expect(run('hit-histogram', trace, [0, 2, 4])).toEqual([
      { min: 0, below: 2, lines: 5 }, { min: 2, below: 4, lines: 2 }, { min: 4, below: null, lines: 2 },
    ]);
  });
  it('audits each original section and lets normalization regenerate stale summary values', () => {
    const stale = [record('A', 'a', 'DA:1,2', 'LF:0', 'LH:2'), record('A', 'a', 'DA:1,0', 'LH:0')].join('\n');
    expect(run('summary-audit', stale)).toEqual([
      { record: 1, test: 'A', file: 'a', metric: 'LF', declared: 0, actual: 1 },
      { record: 1, test: 'A', file: 'a', metric: 'LH', declared: 2, actual: 1 },
    ]);
    expect(() => run('summary', stale)).toThrow(/summary disagrees/);
    expect(run('summary-audit', run('normalize', stale))).toEqual([]);
  });

  it.each([
    ['', /No SF/], ['TN:n\nDA:1,0', /requires an open SF/], ['SF:file\nDA:1,0', /Missing end_of_record/],
    ['SF:file\nSF:two', /before another SF/], [record('n', 'f', 'DA:0,0'), /DA line/],
    [record('n', 'f', 'DA:1,-2'), /Malformed DA/], [record('n', 'f', 'DA:1,9007199254740992'), /DA count/],
    [record('n', 'f', 'DA:1,9007199254740991', 'DA:1,1'), /safe integer/], [record('n', 'f', 'BRDA:10,0,0,?'), /Malformed BRDA/],
    [record('n', 'f', 'DA:1,0,aa', 'DA:1,1,bb'), /checksums/], [record('n', 'f', 'FNDA:1,missing'), /Missing FN declaration/],
    [record('n', 'f', 'FN:1,unknown'), /Missing FNDA/], [record('n', 'f', 'FNL:1,3', 'FNA:2,0,other'), /Define FNL/],
    [record('n', 'f', 'FNL:1,3'), /at least one FNA/], [record('n', 'f', 'FNL:0,1', 'FN:1,a'), /function formats/],
    [record('n', 'f', 'MCDC:10,2,f,0,0,enable'), /Unsupported LCOV tag MCDC/],
    [record('n', 'f', 'FNL:0,1', 'FNA:0,1,a', 'FNL:1,1', 'FNA:1,2,b'), /same source line/],
    [[record('A', 'f', 'VER:one'), record('B', 'f', 'VER:two')].join('\n'), /source versions/],
  ])('rejects unsupported or ambiguous records %#', (source, message) => {
    expect(() => run('summary', source)).toThrow(message);
  });

  it.each([
    ['file-gates', []], ['file-gates', { bad: 5 }], ['file-gates', { lines: 50.123 }], ['hot-lines', 0],
    ['test-extract', 'outside'], ['changed-lines', { [start]: [1, 1] }], ['test-overlap', { before: 'A', after: 'A' }],
    ['baseline-diff', { before: 'A' }], ['hit-histogram', [0, 3, 2]], ['hit-histogram', [1, 3]], ['target-gap', 101],
  ])('%s rejects unusable report options %#', (id, option) => {
    expect(() => run(id, trace, option)).toThrow();
  });

  it('checks both source versions and shared line checksums before comparing named runs', () => {
    const base = record('A', 'f', 'VER:one', 'DA:1,3,v1');
    expect(() => run('baseline-diff', base + '\n' + record('B', 'f', 'VER:two', 'DA:1,0,v2'), pair)).toThrow(/version/);
    expect(() => run('baseline-diff', base + '\n' + record('B', 'f', 'DA:1,0,v2'), pair)).toThrow(/checksum/);
  });
  it('recognizes CRLF, persistent TN headers and prototype-like paths, branch names and function names', () => {
    const input = record('__proto__', 'constructor', 'FN:1,__proto__', 'FNDA:1,__proto__', 'BRDA:1,0,constructor,-', 'DA:1,2') +
      '\r\nSF:__proto__\r\nDA:2,0\r\nend_of_record';
    expect(run('test-reach', input)).toMatchObject([{ test: '__proto__', files: 2, lines: frac(1, 2) }]);
    expect(run('test-reach', input + '\n' + record('', 'plain', 'DA:1,0'))).toMatchObject([
      { test: '', files: 1, lines: frac(0, 1) }, { test: '__proto__', files: 2, lines: frac(1, 2) },
    ]);
  });
  it('bounds test names, number of original records and growth of serialized reports', () => {
    const manyNames = Array.from({ length: 129 }, (_, i) => record('t' + i, 'f', 'DA:1,0')).join('\n');
    expect(() => run('summary', manyNames)).toThrow(/128 test names/);
    const manyRecords = 'SF:f\nend_of_record\n'.repeat(2049);
    expect(() => execute({ ...tools.get('summary'), sourceLimit: 512 * 1024 }, manyRecords)).toThrow(/2,048 source records/);
    const longPath = 'x'.repeat(1000);
    const cases = Array.from({ length: 500 }, (_, i) => 'DA:' + (i * 2 + 1) + ',0');
    expect(() => run('uncovered-ranges', record('', longPath, ...cases))).toThrow(/256 KiB/);
  });
});
