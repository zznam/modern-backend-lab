import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

const rows = readFileSync('docs/threat-model.md', 'utf8').split('\n').filter(line => line.startsWith('| ') && !/^\| (?:---|Threat )/.test(line))
  .map(line => line.slice(2, -2).split(' | '));

it('gives every threat a known status and a reason', () => {
  expect(rows.length).toBeGreaterThan(30);
  for (const row of rows) {
    expect(row, row[0]).toHaveLength(3);
    expect(['handled', 'open', 'accepted'], row[0]).toContain(row[1]);
  }
});

it('links every handled threat to a test that exists and is not skipped', () => {
  for (const [threat, status, evidence] of rows) {
    if (status !== 'handled') { expect(evidence.length, threat).toBeGreaterThan(20); continue; }
    const [, name, link, title] = /^\[([^\]]+)\]\(\.\.\/([^)]+)\): `([^`]+)`$/.exec(evidence) ?? [];
    expect(link && existsSync(link), `${threat}: ${evidence}`).toBe(true);
    expect(path.basename(link), threat).toBe(name);
    const source = readFileSync(link, 'utf8');
    const at = source.indexOf(`'${title}'`);
    expect(at, `${threat}: no test "${title}" in ${name}`).toBeGreaterThan(-1);
    // `it.each(…)('title'`, `test('title'`: whatever stands before the title must run it.
    const call = source.slice(source.lastIndexOf('\n', at) + 1, at);
    expect(call, threat).toMatch(/^\s*(?:it|test)\b/);
    expect(call, threat).not.toMatch(/skip|todo/);
  }
});
