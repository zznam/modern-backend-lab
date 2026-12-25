import { describe, expect, it } from 'vitest';
import { sharedSteps, stateDifferences } from '../public/state-diff.js';

describe('state comparison', () => {
  it('names nested paths and marks a side that lacks one', () => {
    expect(stateDifferences(
      { clock: 1, jobs: [{ id: 'a', status: 'done' }], last: null, same: [] },
      { clock: 1, jobs: [{ id: 'a', status: 'ready' }, { id: 'b', status: 'ready' }], last: '', same: [] },
    )).toEqual([
      { path: 'jobs[0].status', left: '"done"', right: '"ready"' },
      { path: 'last', left: 'null', right: '""' },
      { path: 'jobs[1].id', left: null, right: '"b"' },
      { path: 'jobs[1].status', left: null, right: '"ready"' },
    ]);
  });
  it('distinguishes empty, absent and populated collections', () => {
    expect(stateDifferences({ jobs: [] }, { jobs: {} })).toHaveLength(1);
    expect(stateDifferences({ jobs: [] }, {})).toEqual([{ path: 'jobs', left: '[]', right: null }]);
    expect(stateDifferences({}, {})).toEqual([]);
  });
  it('finds where two timelines part, ignoring input order and omitted inputs', () => {
    const start = { action: 'put', args: { key: 'a', value: 'b' } };
    expect(sharedSteps([start, { action: 'get' }], [{ action: 'put', args: { value: 'b', key: 'a' } }, { action: 'get', args: {} }])).toBe(2);
    expect(sharedSteps([start], [start, start])).toBe(1);
    expect(sharedSteps([start], [{ action: 'put', args: { key: 'z', value: 'b' } }])).toBe(0);
    expect(sharedSteps([], [start])).toBe(0);
  });
});
