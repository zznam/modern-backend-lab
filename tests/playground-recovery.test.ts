import { describe, expect, it } from 'vitest';
import { replay, type Command } from '../src/playground/model.js';
import { recoveryLabs } from '../src/playground/recovery.js';

const [recovery, page] = recoveryLabs;
const cmd = (action: string, args?: Command['args']): Command => ({ action, args });
const row = (value: string, key = 'invoice-7') => ({ key, value });

describe('point-in-time recovery', () => {
  it('replays the guided recovery before an accidental deletion and never rewrites its base', () => {
    const { steps, state } = replay(recovery, recovery.example);
    expect(steps[4].state).toMatchObject({ primary: [], localWal: [{ lsn: 3, value: null }] });
    expect(state).toMatchObject({
      primary: null, lastLsn: 3, localWal: [],
      backups: [{ name: 'morning', lsn: 1, rows: [row('pending')] }],
      copy: { base: 'morning', target: 2, appliedThrough: 2, status: 'open read-only', rows: [row('paid')] },
    });
    expect(() => replay(recovery, [...recovery.example, cmd('put-row')])).toThrow(/disk is offline/);
    expect(() => replay(recovery, [...recovery.example, cmd('prepare-restore', { target: 3 })])).toThrow(/missing WAL at LSN 3/);
    expect(() => replay(recovery, [...recovery.example, cmd('replay-batch')])).toThrow(/already open/);
  });

  it('uses the newest eligible base and applies ordered batches through the inclusive target', () => {
    const setup = [
      cmd('base-backup', { name: 'empty' }), cmd('put-row'), cmd('base-backup'), cmd('put-row', { value: 'paid' }),
      cmd('delete-row'), cmd('put-row', { key: '__proto__', value: 'pending' }), cmd('archive-wal', { count: 3 }),
      cmd('prune-archive', { through: 1 }), cmd('prepare-restore', { target: 3 }), cmd('replay-batch', { count: 1 }),
    ];
    const { steps, state } = replay(recovery, [...setup, cmd('replay-batch'), cmd('open-copy')]);
    expect(steps[6].state).toMatchObject({ localWal: [{ lsn: 4 }], archive: [{ lsn: 1 }, { lsn: 2 }, { lsn: 3 }] });
    expect(steps[8].state).toMatchObject({ copy: { base: 'morning', appliedThrough: 1, rows: [row('pending')] } });
    expect(steps[9].state).toMatchObject({ copy: { appliedThrough: 2, rows: [row('paid')] } });
    expect(state).toMatchObject({ primary: [row('pending', '__proto__')], copy: { appliedThrough: 3, rows: [], status: 'open read-only' } });
    expect(() => replay(recovery, [...setup, cmd('open-copy')])).toThrow(/Replay the remaining/);
    expect(() => replay(recovery, [...setup, cmd('prune-archive', { through: 3 }), cmd('replay-batch')])).toThrow(/missing WAL at LSN 3/);
  });

  it('can restore a base alone after loss, even when no WAL survives', () => {
    const baseAtOne = [cmd('put-row'), cmd('base-backup'), cmd('lose-primary'), cmd('prepare-restore', { target: 1 })];
    const { state } = replay(recovery, [...baseAtOne, cmd('open-copy')]);
    expect(state).toMatchObject({ archive: [], copy: { status: 'open read-only', appliedThrough: 1, rows: [row('pending')] } });
    expect(() => replay(recovery, [...baseAtOne, cmd('replay-batch')])).toThrow(/already reached/);
  });

  it('rejects nonexistent targets, missing bases, duplicate backup names and missing WAL ranges', () => {
    expect(() => replay(recovery, [cmd('prepare-restore')])).toThrow(/beyond the latest/);
    expect(() => replay(recovery, [cmd('put-row'), cmd('base-backup'), cmd('prepare-restore', { target: 0 })])).toThrow(/No base backup/);
    expect(() => replay(recovery, [cmd('base-backup'), cmd('base-backup')])).toThrow(/unique backup name/);
    expect(() => replay(recovery, [cmd('archive-wal')])).toThrow(/no pending WAL/);
    expect(() => replay(recovery, [cmd('delete-row')])).toThrow(/No primary row/);
    expect(() => replay(recovery, [cmd('open-copy')])).toThrow(/Prepare a restore/);
    expect(() => replay(recovery, [cmd('prune-archive')])).toThrow(/No archived records/);
    expect(() => replay(recovery, [
      cmd('base-backup'), cmd('put-row'), cmd('put-row'), cmd('archive-wal'), cmd('prune-archive'), cmd('prepare-restore'),
    ])).toThrow(/missing WAL at LSN 1/);
  });
});

describe('slotted data page', () => {
  it('packs the guide’s updated tuple and reclaims payload and directory space separately', () => {
    const { steps, state } = replay(page, page.example);
    expect(steps[4].observation).toContain('Fragmented: 18 bytes');
    expect(steps[5].observation).toContain('Recovered 18 fragmented bytes');
    expect(steps[6].observation).toContain('returned 4 directory bytes');
    expect(state).toEqual({ insertReserve: 0, payloadStart: 114, slots: [{ bytes: 14, offset: 114, value: 'invoice-7:paid' }] });
    expect(steps[7].observation).toBe('Slot 1 points to offset 114: invoice-7:paid');
  });

  it('reuses vacant slots, stores UTF-8 byte sizes and keeps live IDs when trimming and compacting', () => {
    const commands = [
      cmd('insert', { value: 'à🐈' }), cmd('insert', { value: 'ignored' }), cmd('insert', { value: 'invoice-3' }),
      cmd('delete', { slot: 2 }), cmd('trim-directory'), cmd('insert', { value: 'invoice-2' }),
      cmd('scan-prefix'), cmd('compact'), cmd('read-slot', { slot: 2 }), cmd('scan-prefix', { prefix: 'missing' }),
    ];
    const { steps } = replay(page, commands);
    expect(steps[0].state).toMatchObject({ slots: [{ offset: 122, bytes: 6, value: 'à🐈' }] });
    expect(steps[4].observation).toContain('Trimmed 0');
    expect(steps[5].state).toMatchObject({ slots: [{ value: 'à🐈' }, { value: 'invoice-2' }, { value: 'invoice-3' }] });
    expect(steps[6].observation).toBe('Matched slot 2 (invoice-2), slot 3 (invoice-3).');
    expect(steps[8].observation).toBe('Slot 2 points to offset 113: invoice-2');
    expect(steps[9].observation).toContain('No live tuple');
    expect(() => replay(page, [...commands.slice(0, 4), cmd('read-slot', { slot: 2 })])).toThrow(/no live tuple/);
  });

  it('distinguishes fragmented from exhausted space, compacting only when requested', () => {
    const fragmented = [cmd('insert', { value: 'a'.repeat(55) }), cmd('insert', { value: 'b'.repeat(55) }), cmd('delete')];
    const { steps, state } = replay(page, [...fragmented, cmd('inspect-space'), cmd('compact'), cmd('insert', { value: 'c'.repeat(57) })]);
    expect(steps[3].observation).toBe('Header and directory: 16 bytes. Contiguous: 2 bytes. Fragmented: 55 bytes. Maximum insert payload now: 2 bytes.');
    expect(state).toMatchObject({ payloadStart: 16, slots: [{ bytes: 57, offset: 16 }, { bytes: 55, offset: 73 }] });
    expect(() => replay(page, [...fragmented, cmd('insert')])).toThrow(/fragmented/);
    expect(() => replay(page, [...fragmented, cmd('insert', { value: 'c'.repeat(58) })])).toThrow(/insufficient free space/);
  });

  it('enforces the insert reserve after accounting for slot overhead and permits updates to spend it', () => {
    const setup = [cmd('insert', { value: 'a'.repeat(48) }), cmd('set-reserve', { bytes: 64 })];
    const { steps } = replay(page, [...setup, cmd('inspect-space'), cmd('update', { value: 'b'.repeat(64) }),
      cmd('update', { value: 'x' }), cmd('inspect-space'), cmd('set-reserve', { bytes: 0 }), cmd('compact'), cmd('insert')]);
    expect(steps[2].observation).toContain('Maximum insert payload now: 0 bytes.');
    expect(steps[3].state).toMatchObject({ slots: [{ bytes: 64, offset: 16 }] });
    expect(steps[4].state).toMatchObject({ slots: [{ bytes: 1, offset: 16 }] });
    expect(steps[5].observation).toContain('Fragmented: 111 bytes');
    expect(steps[8].state).toMatchObject({ slots: [{ value: 'x' }, { value: 'invoice-7' }] });
    expect(() => replay(page, [...setup, cmd('insert', { value: 'z' })])).toThrow(/reserved for updates/);
  });
});

it.each(recoveryLabs)('$id publishes nine distinct actions with a replayable example', lab => {
  expect(new Set(lab.actions.map(action => action.id)).size).toBe(9);
  expect(replay(lab, lab.example).steps).toHaveLength(lab.example.length);
});
