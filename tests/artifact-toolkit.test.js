import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { catalog, findTool } from '../public/artifact-tools/catalog.js';
import { execute, limits, parseJson } from '../public/artifact-tools/model.js';

describe('artifact tool catalog', () => {
  it('publishes 231 individually addressable tools and runs every published example', () => {
    expect(catalog).toHaveLength(231);
    expect(new Set(catalog.map(entry => entry.id)).size).toBe(catalog.length);
    expect(new Set(catalog.map(entry => entry.title)).size).toBe(catalog.length);
    for (const [group, count] of [['Structured records', 35], ['API contracts', 35], ['Observability', 35],
      ['npm lockfiles', 18], ['Kubernetes manifests', 18], ['Build graphs', 18],
      ['PostgreSQL query plans', 18], ['HTTP archives', 18], ['LCOV coverage', 18], ['Terraform plans', 18]]) {
      expect(catalog.filter(entry => entry.group === group), group).toHaveLength(count);
    }
    for (const entry of catalog) {
      expect(entry.id).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(entry).not.toHaveProperty('run');
      const output = execute(findTool(entry.id), entry.example, entry.parameter?.example);
      expect(typeof output, entry.id).toBe('string');
      if (entry.format === 'json') expect(() => JSON.parse(output), entry.id).not.toThrow();
    }
  });
  it('enforces UTF-8 budgets and rejects inputs that lose numeric precision or exceed the nesting bound', () => {
    const entry = findTool('json-pointer-read');
    expect(() => execute(entry, 'é'.repeat(limits.source / 2 + 1))).toThrow(/32 KiB/);
    expect(() => execute(entry, '{}', 'x'.repeat(limits.parameter + 1))).toThrow(/4 KiB/);
    expect(() => execute({ run: () => 'x'.repeat(limits.output + 1), format: 'text' }, '')).toThrow(/256 KiB/);
    const reused = { message: 'é'.repeat(4096) };
    expect(() => execute({ run: () => Array(1000).fill(reused), format: 'json' }, '')).toThrow(/256 KiB/);
    expect(() => parseJson('1e400')).toThrow();
    expect(() => parseJson('9007199254740993')).toThrow();
    expect(() => parseJson('['.repeat(65) + '1' + ']'.repeat(65))).toThrow(/nesting/);
  });
});

describe('local artifact command line', () => {
  const script = fileURLToPath(new URL('../src/scripts/artifact-tools.mjs', import.meta.url));
  const cli = (args, input = '') => spawnSync(process.execPath, [script, ...args], { input, encoding: 'utf8' });
  it('lists and describes tools, runs published examples, and reads real data from stdin', () => {
    expect(cli(['list']).stdout.trim().split('\n')).toHaveLength(catalog.length);
    const entry = JSON.parse(cli(['describe', 'json-pointer-read']).stdout);
    expect(cli(['example', entry.id]).stdout).toBe(execute(findTool(entry.id), entry.example, entry.parameter.example));
    const result = cli(['run', entry.id, '/item/0'], '{"item":[false]}');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('false');
  });
  it('discovers collections and combines search terms across the ID and metadata', () => {
    expect(cli(['groups']).stdout.trim().split('\n')).toContain('Build graphs\t18');
    const rows = cli(['list', 'build GRAPHS']).stdout.trim().split('\n');
    expect(rows).toHaveLength(18);
    const search = cli(['search', 'CRITICAL-path', 'graphs']).stdout.trim().split('\n');
    expect(search.some(row => row.startsWith('build-graph-critical-path\t'))).toBe(true);
    expect(search.every(row => rows.includes(row))).toBe(true);
    expect(cli(['search', 'unmatchable-string']).stdout).toBe('');
  });
  it.each([
    ['pg-plan-loop-work', JSON.stringify([{ Plan: { 'Node Type': 'Index Scan', 'Actual Rows': 3,
      'Actual Loops': 4, 'Actual Total Time': 0.5 } }]),
    expect.arrayContaining([expect.objectContaining({ approximateTuples: 12, inclusiveMs: 2 })])],
    ['har-concurrency', JSON.stringify({ log: { version: '1.2', entries: [] } }), { peak: 0, spans: [] }],
    ['lcov-summary', 'TN:unit\nSF:src/cart.js\nDA:3,7\nDA:5,0\nend_of_record\n',
      expect.objectContaining({ lines: { found: 2, hit: 1, percent: 50 } })],
  ])('reads %s input through stdin', (id, input, expected) => {
    const result = cli(['run', id], input);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(expected);
  });
  it('reads the project lockfile and enforces the advertised manifest byte limit', () => {
    const lock = readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8');
    const result = cli(['run', 'lockfile-dependency-locations', '.'], lock);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toContainEqual(expect.objectContaining({
      name: 'express', installedPath: 'node_modules/express', version: JSON.parse(lock).packages['node_modules/express'].version,
    }));
    const id = 'kube-service-routes';
    const limit = JSON.parse(cli(['describe', id]).stdout).sourceLimit;
    expect(limit).toBe(512 * 1024);
    const atLimit = '[]'.padEnd(limit);
    expect(cli(['run', id], atLimit).status).toBe(0);
    expect(cli(['run', id], atLimit + ' ').stderr).toContain('512 KiB');
    expect(() => execute(findTool(id), '界'.repeat(Math.ceil(limit / 3)))).toThrow(/512 KiB/);
  });
  it('reports argument, data, and encoding errors on stderr with a failing exit status', () => {
    for (const [args, input] of [
      [['list', 'unlisted group'], ''], [['search'], ''],
      [['run', 'no-such-tool'], ''], [['run', 'json-pointer-read'], '{}'],
      [['run', 'json-pointer-read', '/'], 'broken'], [['run', 'json-pointer-read', ''], Buffer.from([255])],
    ]) {
      const result = cli(args, input);
      expect(result.status).toBe(1);
      expect(result.stderr.trim()).not.toBe('');
      expect(result.stdout).toBe('');
    }
  });
});
