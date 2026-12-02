import { describe, expect, it } from 'vitest';
import { bufferPool } from '../src/playground/buffer-pool.js';
import { lsmTree } from '../src/playground/lsm-tree.js';
import { replay, type Command } from '../src/playground/model.js';

const cmd = (action: string, args?: Command['args']): Command => ({ action, args });
const on = (action: string, page: string) => cmd(action, { page });
const put = (key: string, value: string) => cmd('put', { key, value });
const seal = [cmd('freeze'), cmd('flush')];

it.each([lsmTree, bufferPool])('$id has nine operations, all exercised by its deterministic guide', lab => {
  const ids = lab.actions.map(op => op.id);
  const run = replay(lab, lab.example);
  expect(ids).toHaveLength(9);
  expect(new Set(ids)).toEqual(new Set(run.steps.map(step => step.action)));
  expect(new Set(ids).size).toBe(9);
  expect(run).toEqual(replay(lab, lab.example));
});

describe('LSM tree', () => {
  it('retains a partial compaction tombstone, then removes it and the old disk value together', () => {
    const { steps, state } = replay(lsmTree, lsmTree.example);
    expect(steps[9].observation).toContain('Output records: 2. Tombstones purged: 0');
    expect(steps[10].observation).toContain('deleted at sequence 3 in run 4');
    expect(steps[11].observation).toBe('Newest first: run 4 #3 tombstone → run 1 #1 "red".');
    expect(steps[12].observation).toContain('[["pear","green"]]');
    expect(steps[13].observation).toContain('Input records: 3. Output records: 1. Tombstones purged: 1');
    expect(steps[14].observation).toBe('Physical entries: 1. Visible values: 1. Latest tombstones: 0. Shadowed versions: 0.');
    expect(state).toMatchObject({ runs: [{ id: 5, entries: [{ key: 'pear', value: 'green', sequence: 2 }] }] });
    expect(replay(lsmTree, [...lsmTree.example, cmd('get')]).steps.at(-1)?.observation).toContain('absent');
  });

  it('reads the newest layer while a flush is pending, collapses same-table updates, and supports special keys', () => {
    const setup = [put('__proto__', 'first'), put('__proto__', 'second'), cmd('freeze'), put('__proto__', 'third')];
    const { steps } = replay(lsmTree, [
      ...setup, cmd('get', { key: '__proto__' }), cmd('key-history', { key: '__proto__' }), cmd('flush'),
      cmd('delete', { key: '__proto__' }), cmd('storage-debt'), cmd('get', { key: '__proto__' }),
      cmd('scan', { from: '__proto__', through: '__proto__' }), put('__proto__', 'fourth'),
      cmd('scan', { from: '__proto__', through: '__proto__' }),
    ]);
    expect(steps[2].state).toMatchObject({ frozen: [{ key: '__proto__', value: 'second', sequence: 2 }] });
    expect(steps[4].observation).toContain('value "third" at sequence 3 in active memtable. Tables consulted: 1');
    expect(steps[5].observation).toContain('active memtable #3 "third" → frozen memtable #2 "second"');
    expect(steps[6].state).toMatchObject({ frozen: null, active: [{ value: 'third' }], runs: [{ entries: [{ value: 'second' }] }] });
    expect(steps[8].observation).toContain('Physical entries: 2. Visible values: 0. Latest tombstones: 1. Shadowed versions: 1');
    expect(steps[9].observation).toContain('deleted at sequence 4');
    expect(steps[10].observation).toBe('Visible keys: 0. Rows: [].');
    expect(steps[12].observation).toContain('[["__proto__","fourth"]]');
  });

  it('flushes sorted runs and scans inclusive boundaries in deterministic key order', () => {
    const setup = [put('z', '9'), put('aa', 'old'), put('a', '1'), ...seal, put('b', '2'), put('aa', 'new'), cmd('freeze')];
    const { steps } = replay(lsmTree, [...setup, cmd('scan', { from: 'aa', through: 'z' }), cmd('get', { key: 'b' }),
      cmd('get', { key: 'a' }), cmd('get', { key: 'no-key' })]);
    expect(steps[4].state).toMatchObject({ runs: [{ entries: [{ key: 'a' }, { key: 'aa' }, { key: 'z' }] }] });
    expect(steps[8].observation).toContain('[["aa","new"],["b","2"],["z","9"]]');
    expect(steps[9].observation).toContain('in frozen memtable. Tables consulted: 2.');
    expect(steps[10].observation).toContain('in run 1. Tables consulted: 3.');
    expect(steps[11].observation).toContain('absent. Tables consulted: 3');
    expect(() => replay(lsmTree, [cmd('scan', { from: 'z', through: 'Z' })])).toThrow(/first key/);
  });

  it('purges a sole all-tombstone run while preserving newer active and frozen writes', () => {
    const { steps, state } = replay(lsmTree, [cmd('delete'), ...seal, cmd('put'), cmd('freeze'), put('pear', 'green'),
      cmd('compact', { count: 1 }), cmd('get'), cmd('scan')]);
    expect(steps[6].observation).toContain('Output records: 0. Tombstones purged: 1');
    expect(steps[7].observation).toContain('value "red" at sequence 2 in frozen memtable');
    expect(state).toMatchObject({ runs: [], active: [{ key: 'pear' }], frozen: [{ key: 'apple' }] });
    expect(steps[8].observation).toContain('[["apple","red"],["pear","green"]]');
  });

  it('enforces memory and disk limits while allowing updates and successful retries after compaction', () => {
    const full = Array.from({ length: 8 }, (_, i) => put('k' + i, 'v'));
    expect(() => replay(lsmTree, [...full, put('ninth', 'x')])).toThrow(/eight keys/);
    expect(replay(lsmTree, [...full, put('k7', 'updated')]).state).toMatchObject({ sequence: 9 });
    expect(() => replay(lsmTree, [cmd('freeze')])).toThrow(/Write a key/);
    expect(() => replay(lsmTree, [cmd('flush')])).toThrow(/Freeze a memtable/);
    expect(() => replay(lsmTree, [cmd('put'), cmd('freeze'), cmd('put'), cmd('freeze')])).toThrow(/waiting frozen/);
    expect(() => replay(lsmTree, [cmd('compact')])).toThrow(/Available disk runs: 0/);
    expect(() => replay(lsmTree, [cmd('put'), ...seal, cmd('compact', { count: 1 })])).toThrow(/containing tombstones/);
    const disk = full.flatMap(write => [write, ...seal]);
    const waiting = [...disk, put('ninth', 'x'), cmd('freeze')];
    expect(() => replay(lsmTree, [...waiting, cmd('flush')])).toThrow(/Eight disk runs/);
    expect(replay(lsmTree, [...waiting, cmd('compact', { count: 8 }), cmd('flush'), cmd('storage-debt')])
      .steps.at(-1)?.observation).toContain('Physical entries: 9. Visible values: 9.');
  });
});

describe('buffer pool', () => {
  it('writes back and evicts the guide pages, preserving their latest persisted values', () => {
    const { steps, state } = replay(bufferPool, bufferPool.example);
    expect(steps[4].observation).toContain('disk "pending", memory "paid", pin count 1, dirty');
    expect(steps[5].state).toMatchObject({ frames: [{ page: 'orders', pins: 1, dirty: false }], writebacks: 1 });
    expect(steps[12].observation).toContain('FIFO. Unpinned eviction order: ["orders","stock"]');
    expect(steps[13].observation).toContain('Evicted orders without a disk write');
    expect(steps[14].observation).toContain('Evicted stock after writing its dirty value');
    expect(steps[15].observation).toBe('stock: disk "7", no resident frame.');
    expect(state).toMatchObject({ disk: [{ page: 'orders', value: 'paid' }, { page: 'stock', value: '7' }],
      frames: [], hits: 1, pageReads: 2, writebacks: 2, capacity: 1 });
  });

  it.each([['LRU', 'b'], ['FIFO', 'a']])('replaces the correct unpinned victim under %s', (policy, victim) => {
    const setup = ['a', 'b', 'c'].map(page => on('allocate', page));
    const { steps, state } = replay(bufferPool, [...setup, on('pin', 'a'), on('unpin', 'a'), on('pin', 'b'),
      on('unpin', 'b'), on('pin', 'a'), on('unpin', 'a'), on('inspect', 'b'), cmd('set-policy', { policy }), on('pin', 'c')]);
    expect(steps.at(-1)?.observation).toContain('Evicted ' + victim + ' without a disk write');
    expect(state).toMatchObject({ hits: 1, pageReads: 3, writebacks: 0,
      frames: [{ page: victim === 'a' ? 'b' : 'a', pins: 0 }, { page: 'c', pins: 1 }] });
  });

  it('requires the last pin to be released and persists a dirty automatic victim before reloading it', () => {
    const start = [on('allocate', '__proto__'), on('allocate', 'constructor'), cmd('set-capacity'),
      on('pin', '__proto__'), on('pin', '__proto__'), cmd('write', { page: '__proto__', value: 'persisted' }), on('unpin', '__proto__')];
    expect(() => replay(bufferPool, [...start, on('pin', 'constructor')])).toThrow(/All frames are pinned/);
    expect(() => replay(bufferPool, [...start, on('evict', '__proto__')])).toThrow(/still pinned. Pin count: 1/);
    const { steps, state } = replay(bufferPool, [...start, on('unpin', '__proto__'), on('pin', 'constructor'),
      on('unpin', 'constructor'), on('pin', '__proto__'), on('flush', '__proto__')]);
    expect(steps[8].observation).toContain('Evicted __proto__ after writing its dirty value to disk');
    expect(steps.at(-1)?.observation).toContain('already clean');
    expect(state).toMatchObject({ frames: [{ page: '__proto__', value: 'persisted', pins: 1, dirty: false }],
      hits: 1, pageReads: 3, writebacks: 1 });
  });

  it('shrinks in policy order, preserving pinned frames and writing each dirty victim once', () => {
    const setup = [cmd('set-capacity', { frames: 3 }), ...['a', 'b', 'c'].map(page => on('allocate', page)),
      on('pin', 'a'), cmd('write', { page: 'a', value: 'new-a' }), on('unpin', 'a'),
      on('pin', 'b'), on('pin', 'c'), cmd('write', { page: 'c', value: 'new-c' })];
    expect(() => replay(bufferPool, [...setup, cmd('set-capacity')])).toThrow(/smaller than the number of pinned/);
    const session = bufferPool.start();
    for (const command of setup) session.apply(command);
    const before = session.apply(on('inspect', 'a')).state;
    expect(() => session.apply(cmd('set-capacity'))).toThrow(/smaller than the number of pinned/);
    expect(session.apply(on('inspect', 'a')).state).toEqual(before);
    const { steps, state } = replay(bufferPool, [...setup, on('unpin', 'c'), cmd('set-capacity')]);
    expect(steps.at(-1)?.observation).toContain('Evicted a after writing its dirty value to disk. Evicted c');
    expect(state).toMatchObject({ frames: [{ page: 'b', pins: 1 }], capacity: 1, writebacks: 2,
      disk: [{ value: 'new-a' }, { value: 'pending' }, { value: 'new-c' }] });
  });

  it('enforces allocation, frame, pin and write ownership limits', () => {
    expect(() => replay(bufferPool, [cmd('pin')])).toThrow(/Allocate page/);
    expect(() => replay(bufferPool, [cmd('allocate'), cmd('flush')])).toThrow(/no resident frame/);
    expect(() => replay(bufferPool, [cmd('allocate'), cmd('allocate')])).toThrow(/new page ID/);
    expect(() => replay(bufferPool, Array.from({ length: 13 }, (_, i) => on('allocate', String(i))))).toThrow(/twelve pages/);
    expect(() => replay(bufferPool, [cmd('set-capacity', { frames: 7 })])).toThrow(/capacity/i);
    expect(() => replay(bufferPool, [cmd('allocate'), ...Array.from({ length: 9 }, () => cmd('pin'))])).toThrow(/eight pins/);
    const released = [cmd('allocate'), cmd('pin'), cmd('unpin')];
    expect(() => replay(bufferPool, [...released, cmd('write')])).toThrow(/Pin the page/);
    expect(() => replay(bufferPool, [...released, cmd('unpin')])).toThrow(/already unpinned/);
  });
});
