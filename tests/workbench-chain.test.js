import { expect, it } from 'vitest';
import { chainFragment, inputsFor, readChain } from '../public/workbench-chain.js';
import { ticks } from '../public/sweep-chart.js';

it('round-trips a chain through its link and leaves out inputs that a link replaces', () => {
  const steps = [{ id: 'a', inputs: { x: 1e-8, y: 0 }, from: {} }, { id: 'b', inputs: { x: 4, y: 2 }, from: { x: 0 } }];
  const query = new URL('https://example.test/' + chainFragment(steps)).hash.split('?')[1];
  expect(readChain(query)).toEqual([steps[0], { id: 'b', inputs: { y: 2 }, from: { x: 0 } }]);
});

it.each(['', 'steps=', 'steps=[]', 'steps={}', 'steps=[["a"]]', 'steps=[["a",{"x":"1"},{}]]', 'steps=[["a",{},null]]', 'steps=[[1,{},{}]]',
  'steps=' + JSON.stringify(Array(9).fill(['a', {}, {}])), 'steps=' + 'x'.repeat(8192)])('rejects an unreadable link: %.40s', query => {
  expect(() => readChain(query)).toThrow(/chain link/);
});

it('offers only inputs with exactly the same unit', () => {
  const catalog = [{ id: 'a', inputs: [{ key: 'x', unit: 'GiB' }, { key: 'y', unit: 'MiB' }] }];
  expect(inputsFor(catalog, 'GiB').map(([tool, input]) => [tool.id, input.key])).toEqual([['a', 'x']]);
});

it('places round chart ticks inside the range', () => {
  expect(ticks(0, 80)).toEqual([0, 20, 40, 60, 80]);
  expect(ticks(-1, 1, 4)).toEqual([-1, -0.5, 0, 0.5, 1]);
  for (const [low, high] of [[1e-9, 3e-9], [5, 5.1], [1, 1e12]]) {
    const list = ticks(low, high);
    expect(list.length).toBeGreaterThan(1);
    expect(list.every(tick => tick >= low && tick <= high * 1.000001)).toBe(true);
  }
});
