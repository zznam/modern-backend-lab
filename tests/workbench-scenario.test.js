import { expect, it } from 'vitest';
import { scenarioOverrides, scenarioUrl } from '../public/workbench-scenario.js';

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
