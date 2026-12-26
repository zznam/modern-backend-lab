import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { cpuProfiler } from '../src/platform/cpu-profile.js';
import { loadRuntimeConfig } from '../src/platform/config.js';

function namedProfileWork() {
  const until = performance.now() + 100;
  while (performance.now() < until) { /* intentional CPU sample */ }
}

test('profiles named work, ignores concurrent triggers and rotates only lab files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mbl-test-'));
  try {
    const other = join(dir, 'other.cpuprofile');
    await writeFile(other, 'keep');
    const capture = cpuProfiler(dir, 200);
    const result = capture();
    expect(await capture()).toBeUndefined();
    await delay(25);
    namedProfileWork();
    const first = (await result)!;
    const profile = JSON.parse(await readFile(first, 'utf8'));
    expect(profile.nodes.some((node: {callFrame: {functionName: string}}) =>
      node.callFrame.functionName === 'namedProfileWork')).toBe(true);
    for (let i = 0; i < 3; i++) await capture();
    expect(await readdir(dir)).toHaveLength(4);
    expect(await readFile(other, 'utf8')).toBe('keep');
    await expect(readFile(first)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rejects relative profile directories', () => {
  expect(loadRuntimeConfig({}).profileDir).toBe('/tmp');
  expect(() => loadRuntimeConfig({ PROFILE_DIR: 'local' })).toThrow('PROFILE_DIR');
});
