import { describe, expect, it } from 'vitest';
import { replay, type Command } from '../src/playground/model.js';
import { streamLabs } from '../src/playground/streams.js';

const cmd = (action: string, args?: Record<string, string | number>): Command => ({ action, args });
const [queue, log, workflow, windows] = streamLabs;

describe('messaging and workflow labs', () => {
  it.each(streamLabs)('$title has nine distinct operations and a reproducible example', lab => {
    expect(new Set(lab.actions.map(a => a.id)).size).toBe(9);
    expect(lab.actions).toHaveLength(9);
    const result = replay(lab, lab.example);
    expect(result.steps).toHaveLength(lab.example.length);
    expect(result.state).not.toEqual(lab.initial());
    expect(replay(lab, lab.example)).toEqual(result);
  });
});

describe('leased work queue', () => {
  it('dispatches highest priority, keeps stable tie order and acknowledges the selected job', () => {
    const result = replay(queue, [cmd('enqueue'), cmd('enqueue', { job: 'urgent', priority: 5 }),
      cmd('enqueue', { job: 'later', priority: 5 }), cmd('lease'), cmd('ack', { job: 'urgent' }), cmd('lease')]);
    expect(result.state).toMatchObject({ jobs: [
      { id: 'invoice-7', status: 'ready' }, { id: 'urgent', status: 'done' }, { id: 'later', status: 'leased' },
    ] });
    expect(result.steps[3].observation).toContain('urgent');
  });

  it('extends an active lease, expires exactly at deadline and fences stale receipts', () => {
    const history = [cmd('enqueue'), cmd('lease'), cmd('extend'), cmd('tick', { ticks: 4 })];
    expect(replay(queue, history).state).toMatchObject({ clock: 4, jobs: [{ status: 'leased', leaseUntil: 5 }] });
    const reissue = [...history, cmd('tick', { ticks: 1 }), cmd('lease')];
    expect(replay(queue, reissue).state).toMatchObject({ jobs: [{ receipt: 2, attempts: 2, status: 'leased' }] });
    expect(() => replay(queue, [...reissue, cmd('ack')])).toThrow(/receipt/);
  });

  it('delays failed attempts, exhausts the attempt budget, and redrives under a fresh receipt', () => {
    const history = [cmd('enqueue'), cmd('lease'), cmd('retry'), cmd('tick'), cmd('lease'),
      cmd('retry', { receipt: 2, delay: 0 }), cmd('lease'), cmd('retry', { receipt: 3 })];
    expect(replay(queue, history).state).toMatchObject({ jobs: [{ status: 'dead', attempts: 3 }] });
    expect(() => replay(queue, [...history.slice(0, 3), cmd('lease')])).toThrow(/ready/);
    expect(replay(queue, [...history, cmd('redrive'), cmd('lease')]).state).toMatchObject({ jobs: [{ status: 'leased', receipt: 4, attempts: 1 }] });
  });

  it('quarantines and withdraws a redriven job without reusing its ID', () => {
    const history = [cmd('enqueue'), cmd('lease'), cmd('dead-letter'), cmd('redrive'), cmd('cancel')];
    expect(replay(queue, history).state).toMatchObject({ jobs: [{ status: 'cancelled' }] });
    expect(() => replay(queue, [...history, cmd('enqueue')])).toThrow(/new job ID/);
    expect(() => replay(queue, [cmd('enqueue'), cmd('lease'), cmd('cancel')])).toThrow(/ready or delayed/);
  });
});

describe('partitioned event log', () => {
  it('adds partitions to existing subscriptions and keeps groups and partition offsets independent', () => {
    const history = [cmd('append'), cmd('create-group'), cmd('create-group', { group: 'tail', start: 'latest' }),
      cmd('add-partition'), cmd('append', { partition: 1 }), cmd('poll', { partition: 1, group: 'tail' })];
    expect(replay(log, history).state).toMatchObject({
      partitions: [{ next: 1 }, { next: 1 }],
      groups: [
        { name: 'analytics', cursors: [{ position: 0 }, { position: 0 }] },
        { name: 'tail', cursors: [{ position: 1 }, { position: 1, committed: 0 }] },
      ],
    });
  });

  it('re-delivers uncommitted batches after restart and retains committed offsets', () => {
    const history = [cmd('append'), cmd('append'), cmd('create-group'), cmd('poll', { limit: 1 }),
      cmd('commit'), cmd('poll'), cmd('restart')];
    expect(replay(log, history).state).toMatchObject({ groups: [{ cursors: [{ committed: 1, position: 1 }] }] });
    expect(replay(log, [...history, cmd('poll')]).steps.at(-1)?.observation).toContain('offsets 1');
  });

  it('detects expired positions and supports seeking to the retention floor', () => {
    const history = [cmd('create-group'), cmd('append'), cmd('append'), cmd('trim')];
    expect(() => replay(log, [...history, cmd('poll')])).toThrow(/Position expired/);
    expect(() => replay(log, [...history, cmd('seek', { offset: 4 })])).toThrow(/between offsets 1 and 2/);
    expect(replay(log, [...history, cmd('seek', { offset: 1 }), cmd('poll')]).state).toMatchObject({
      partitions: [{ floor: 1, records: [{ offset: 1 }] }], groups: [{ cursors: [{ position: 2 }] }],
    });
  });

  it('compacts versions without renumbering later offsets', () => {
    const result = replay(log, [cmd('create-group'), cmd('append'), cmd('append', { key: 'other' }),
      cmd('append', { value: 'updated' }), cmd('compact'), cmd('poll'), cmd('append')]);
    expect(result.steps[5].observation).toContain('offsets 1, 2');
    expect(result.state).toMatchObject({ partitions: [{ next: 4, records: [{ offset: 1 }, { offset: 2, value: 'updated' }, { offset: 3 }] }] });
  });
});

describe('workflow DAG', () => {
  const twoTasks = [cmd('register'), cmd('register', { task: 'load' }), cmd('depend')];
  it('blocks downstream dispatch on failure, then releases it after a successful retry', () => {
    const failure = [...twoTasks, cmd('dispatch'), cmd('fail')];
    expect(() => replay(workflow, [...failure, cmd('dispatch')])).toThrow(/eligible/);
    const result = replay(workflow, [...failure, cmd('retry'), cmd('dispatch'), cmd('complete'), cmd('dispatch')]);
    expect(result.state).toMatchObject({ tasks: [{ status: 'succeeded', attempts: 2 }, { status: 'running', attempts: 1 }] });
  });

  it('rejects cycles and late dependency edits', () => {
    expect(() => replay(workflow, [...twoTasks, cmd('depend', { task: 'extract', upstream: 'load' })])).toThrow(/cycle/);
    expect(() => replay(workflow, [...twoTasks, cmd('dispatch'), cmd('depend', { task: 'extract' })])).toThrow(/before/);
  });

  it('skips optional prerequisites and invalidates prior work transitively', () => {
    const history = [cmd('register', { kind: 'optional' }), cmd('register', { task: 'load' }), cmd('depend'),
      cmd('register', { task: 'report' }), cmd('depend', { task: 'report', upstream: 'load' }),
      cmd('skip'), cmd('dispatch'), cmd('complete', { task: 'load' }), cmd('dispatch')];
    expect(() => replay(workflow, [...history, cmd('invalidate')])).toThrow(/running descendants/);
    expect(replay(workflow, [...history, cmd('complete', { task: 'report' }), cmd('invalidate')]).state).toMatchObject({
      tasks: [{ status: 'waiting', attempts: 0 }, { status: 'waiting', attempts: 1 }, { status: 'waiting', attempts: 1 }],
    });
    expect(() => replay(workflow, [cmd('register'), cmd('skip')])).toThrow(/optional/);
  });

  it('respects a reduced pool while active attempts drain', () => {
    const history = [cmd('resize'), cmd('register'), cmd('register', { task: 'second' }),
      cmd('register', { task: 'third' }), cmd('dispatch'), cmd('resize', { slots: 1 }), cmd('complete')];
    expect(() => replay(workflow, [...history, cmd('dispatch')])).toThrow(/slot/);
    expect(replay(workflow, [...history, cmd('complete', { task: 'second' }), cmd('dispatch')]).state).toMatchObject({
      capacity: 1, tasks: [{ status: 'succeeded' }, { status: 'succeeded' }, { status: 'running' }],
    });
  });

  it('keeps a required dependency ordered across an optional intermediate task', () => {
    const setup = [cmd('resize'), cmd('register'), cmd('register', { task: 'load', kind: 'optional' }), cmd('depend'),
      cmd('register', { task: 'publish' }), cmd('depend', { task: 'publish', upstream: 'load' })];
    expect(() => replay(workflow, [...setup, cmd('skip', { task: 'load' })])).toThrow(/prerequisites/);
    const running = [...setup, cmd('dispatch')];
    expect(() => replay(workflow, [...running, cmd('skip', { task: 'load' })])).toThrow(/prerequisites/);
    const result = replay(workflow, [...running, cmd('complete'), cmd('skip', { task: 'load' }), cmd('dispatch')]);
    expect(result.state).toMatchObject({ tasks: [{ status: 'succeeded' }, { status: 'skipped' }, { status: 'running' }] });
  });
});

describe('event-time windows', () => {
  it('emits an early snapshot and a revision on retraction', () => {
    const result = replay(windows, [cmd('configure'), cmd('ingest'), cmd('preview'), cmd('retract')]);
    expect(result.steps[2].state).toMatchObject({ panes: [{ end: 20, sum: 7, publication: { revision: 1, count: 1, reason: 'early' } }] });
    expect(result.state).toMatchObject({ events: [{ status: 'retracted' }], panes: [{ sum: 0, publication: { revision: 2, sum: 0 } }] });
    expect(() => replay(windows, [cmd('ingest'), cmd('ingest')])).toThrow(/already been observed/);
  });

  it('coordinates sources, accepts late revisions in grace, and never rewinds on resume', () => {
    const result = replay(windows, [cmd('ingest'), cmd('watermark'), cmd('idle', { source: 'west' }),
      cmd('ingest', { event: 'late-valid' }), cmd('resume', { source: 'west' }), cmd('watermark', { source: 'west', time: 8 })]);
    expect(result.steps[1].state).toMatchObject({ watermark: -1, panes: [{ phase: 'open' }] });
    expect(result.steps[2].state).toMatchObject({ watermark: 10, panes: [{ phase: 'closed', publication: { reason: 'on time' } }] });
    expect(result.state).toMatchObject({ watermark: 10, panes: [{ phase: 'closed', count: 2, publication: { revision: 2, sum: 14, reason: 'late update' } }] });
  });

  it('routes beyond-grace records to the side output and backfills a final window once', () => {
    const history = [cmd('ingest'), cmd('watermark', { time: 15 }), cmd('idle', { source: 'west' }),
      cmd('ingest', { event: 'missed', value: 3 })];
    expect(replay(windows, history).state).toMatchObject({
      panes: [{ phase: 'final', sum: 7 }], events: [{ status: 'applied' }, { status: 'late' }],
    });
    const backfill = [...history, cmd('backfill', { event: 'missed' })];
    expect(replay(windows, backfill).state).toMatchObject({ panes: [{ phase: 'final', sum: 10, publication: { reason: 'backfill' } }] });
    expect(() => replay(windows, [...backfill, cmd('backfill', { event: 'missed' })])).toThrow(/unapplied/);
    expect(() => replay(windows, [...history, cmd('retract')])).toThrow(/finalized window/);
  });

  it('rejects input from idle sources and finalizes all keys on end-of-stream', () => {
    expect(() => replay(windows, [cmd('idle'), cmd('ingest')])).toThrow(/Resume the source/);
    const history = [cmd('ingest'), cmd('ingest', { event: 'reading-2', key: 'sensor-b', time: 10 }), cmd('finish')];
    expect(replay(windows, history).state).toMatchObject({
      finished: true, panes: [{ start: 0, phase: 'final' }, { start: 10, phase: 'final' }],
    });
    expect(() => replay(windows, [...history, cmd('ingest')])).toThrow(/ended/);
  });
});
