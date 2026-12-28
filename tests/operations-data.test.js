import { expect, it } from 'vitest';
import { mergeRuns, parseEvent, validSnapshot } from '../public/operations-data.js';

const run = {
  experimentId: 'event-loop', outcome: 'ok', correlationId: 'sample',
  durationMs: 5, finishedAt: '2026-01-01T12:00:00.000Z',
};

it('keeps the newest ten runs across replay and snapshots without collapsing reused correlation IDs', () => {
  const entries = Array.from({ length: 12 }, (_, i) => ({
    ...run, finishedAt: new Date(Date.parse(run.finishedAt) + i * 1000).toISOString(),
  }));
  const history = entries.slice(0, 11).reverse();
  expect(mergeRuns([entries[11], { ...entries[10] }, entries[0]], history)).toEqual(entries.slice(2).reverse());
  expect(mergeRuns([run], [{ ...run, correlationId: 'other' }])).toHaveLength(2);
});

it('ignores broken events and uses the time of the job transition on replay', () => {
  expect(parseEvent('run', '{')).toBeNull();
  expect(parseEvent('run', '{}')).toBeNull();
  expect(parseEvent('job', 'null')).toBeNull();
  const job = {
    experimentId: 'event-loop', status: 'running',
    createdAt: '2026-01-01T12:00:00.000Z', startedAt: '2026-01-01T12:01:00.000Z',
  };
  expect(parseEvent('job', JSON.stringify(job)).at).toBe(job.startedAt);
  expect(parseEvent('run', JSON.stringify(run)).at).toBe(run.finishedAt);
});

it('rejects unusable snapshots before replacing the last good reading', () => {
  expect(validSnapshot('load', { status: 'READY', load: {} })).toBe(false);
  expect(validSnapshot('history', { runs: [run] })).toBe(true);
  expect(validSnapshot('history', { runs: [{ ...run, durationMs: null }] })).toBe(false);
  expect(validSnapshot('slo', { windows: [], latency: {} })).toBe(false);
  expect(validSnapshot('slo', null)).toBe(false);
});
