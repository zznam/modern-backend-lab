import { expect, it } from 'vitest';
import { readScenario, scenarioOverrides, scenarioUrl } from '../public/workbench-scenario.js';

const fields = [
  { key: 'ratio', label: 'Ratio', min: 0, max: 1 },
  { key: 'copies', label: 'Copies', min: 0, max: 12, integer: true },
];

it('round-trips small and zero inputs without copying unrelated URL parameters', () => {
  const values = { ratio: 1e-8, copies: 0 };
  const url = new URL(scenarioUrl(new URL('https://example.test/workbench.html?tracking=old#previous'), 'test', values));
  expect(url.search).toBe('');
  expect(Object.fromEntries(scenarioOverrides(fields, url.hash.split('?')[1]))).toEqual(values);
  expect([...scenarioOverrides(fields, 'copies=3')]).toEqual([['copies', 3]]);
});

it('keeps the current origin when sharing from a path that starts with two slashes', () => {
  const page = new URL('https://example.test//workbench.html');
  expect(new URL(scenarioUrl(page, 'test', { copies: 3 })).origin).toBe(page.origin);
});

it.each(['copies=2&copies=4', 'other=1', 'copies=3.1', 'copies=-1', 'copies=13',
  'ratio=', 'ratio=Infinity', 'ratio=0x1', 'ratio=1e900', 'ratio=garbage', 'x'.repeat(4097)])(
  'rejects an invalid scenario query', query => {
    expect(() => scenarioOverrides(fields, query)).toThrow();
  },
);

it('replays a pinned baseline and a successful comparison without sending state to the server', () => {
  const page = new URL('https://example.test/workbench.html?topic=old#previous');
  const inputs = { ratio: 1e-8, copies: 0 };
  const baseline = { ratio: 0, copies: 2 };
  for (const comparison of [
    { field: 'ratio', values: [1e-8, 0, 1, 0] },
    { field: 'copies', range: { from: 0, to: 8, points: 40 } },
  ]) {
    const url = new URL(scenarioUrl(page, 'test', inputs, { baseline, comparison }));
    expect(url.search).toBe('');
    const restored = readScenario(fields, url.hash.split('?')[1]);
    expect(Object.fromEntries(restored.overrides)).toEqual(inputs);
    expect(restored.baseline).toEqual(baseline);
    expect(restored.comparison).toEqual(comparison);
  }
});

it.each([
  '_base=', '_base=copies%3D-1', '_base=copies%3D1&_base=copies%3D2', '_vary=copies',
  '_values=1,2', '_vary=unknown&_values=1,2', '_vary=copies&_values=1,2&_range=0,2,3',
  '_vary=copies&_values=1', '_vary=copies&_values=1,2.5', '_vary=copies&_values=1,,2',
  '_vary=copies&_values=1,2,3,4,5,6,7,8,9,10,11,12,0', '_vary=copies&_range=0,13,4',
  '_vary=copies&_range=2,1,2', '_vary=copies&_range=1,2,2.5', '_vary=copies&_range=0,2,101',
  '_vary=copies&_range=0,2,4,5', '_vary=copies&_range=1,2,3&_vary=ratio',
])('rejects malformed saved comparison data %s', query => {
  expect(() => readScenario(fields, query)).toThrow();
});
