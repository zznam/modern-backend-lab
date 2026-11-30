import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { catalog, findTool } from '../public/artifact-tools/catalog.js';
import { execute, limits, parseJson } from '../public/artifact-tools/model.js';

describe('artifact tool catalog', () => {
  it('publishes 105 individually addressable tools and runs every published example', () => {
    expect(catalog).toHaveLength(105);
    expect(new Set(catalog.map(entry => entry.id)).size).toBe(105);
    expect(new Set(catalog.map(entry => entry.title)).size).toBe(105);
    for (const group of ['Structured records', 'API contracts', 'Observability']) {
      expect(catalog.filter(entry => entry.group === group)).toHaveLength(35);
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
    expect(cli(['list']).stdout.trim().split('\n')).toHaveLength(105);
    const entry = JSON.parse(cli(['describe', 'json-pointer-read']).stdout);
    expect(cli(['example', entry.id]).stdout).toBe(execute(findTool(entry.id), entry.example, entry.parameter.example));
    const result = cli(['run', entry.id, '/item/0'], '{"item":[false]}');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('false');
  });
  it('reports argument, data, and encoding errors on stderr with a failing exit status', () => {
    for (const [args, input] of [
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
