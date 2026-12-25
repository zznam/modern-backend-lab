import { action, defineLab, intField, MAX_STEPS, reject, textField, type Lab, rule } from './model.js';
import { slottedPage } from './slotted-page.js';

interface Row { key: string; value: string }
interface LogRecord { lsn: number; key: string; value: string | null }
interface Backup { name: string; lsn: number; rows: Row[] }
interface Restore {
  base: string;
  target: number;
  appliedThrough: number;
  rows: Row[];
  status: 'restoring' | 'open read-only';
}
interface Recovery {
  primary: Row[] | null;
  lastLsn: number;
  localWal: LogRecord[];
  archive: LogRecord[];
  backups: Backup[];
  copy: Restore | null;
}

function online(state: Recovery) {
  return state.primary ?? reject('The primary disk is offline. Use an archived base backup to recover a copy.');
}

function applyRecord(rows: Row[], record: LogRecord) {
  const position = rows.findIndex(row => row.key === record.key);
  if (record.value === null) {
    if (position >= 0) rows.splice(position, 1);
  } else if (position >= 0) {
    rows[position].value = record.value;
  } else {
    rows.push({ key: record.key, value: record.value });
  }
}

function commit(state: Recovery, key: string, value: string | null) {
  const rows = online(state);
  const record = { lsn: ++state.lastLsn, key, value };
  applyRecord(rows, record);
  state.localWal.push(record);
  return record.lsn;
}

function restoring(state: Recovery) {
  const copy = state.copy ?? reject('Prepare a restore from a base backup first.');
  if (copy.status !== 'restoring') reject('The recovered copy is already open. Prepare another restore to try a different target.');
  return copy;
}

// Check the entire requested range before changing any rows or advancing the replay position.
function archiveRange(state: Recovery, after: number, through: number) {
  const range: LogRecord[] = [];
  for (let lsn = after + 1; lsn <= through; lsn++) {
    const record = state.archive.find(item => item.lsn === lsn)
      ?? reject(`The archive is missing WAL at LSN ${lsn}. Choose a different recovery target or archive pending WAL.`);
    range.push(record);
  }
  return range;
}

const key = textField('key', 'Row key', 'invoice-7');
const batch = intField('count', 'Maximum WAL records', 4, 1, MAX_STEPS);
const recoveryAction = action<Recovery>;
const pointInTimeRecovery = defineLab<Recovery>({
  id: 'point-in-time-recovery', area: 'Storage internals', title: 'Point-in-time recovery',
  description: 'Rebuild rows from an off-disk base backup and archived writes. Each committed change advances one log sequence number (LSN).',
  initial: () => ({ primary: [], lastLsn: 0, localWal: [], archive: [], backups: [], copy: null }),
  invariants: [
    rule('A restored copy never replays past its target', s => !s.copy || s.copy.appliedThrough <= s.copy.target),
    rule('Log records keep one order across local and archived files', s => {
      const lsns = [...s.archive, ...s.localWal].map(record => record.lsn);
      return lsns.every((lsn, i) => lsn <= s.lastLsn && (!i || lsn > lsns[i - 1]));
    }),
  ],
  actions: [
    recoveryAction('put-row', 'Commit row value', 'Insert or replace a row on the primary and append its change to the local WAL.', [
      key, textField('value', 'Row value', 'pending'),
    ], (state, args) => {
      const lsn = commit(state, String(args.key), String(args.value));
      return `Committed ${args.key} at LSN ${lsn}. The WAL record is waiting for archival.`;
    }),
    recoveryAction('delete-row', 'Commit row deletion', 'Delete a primary row and record its removal in the WAL.', [key], (state, args) => {
      if (!online(state).some(row => row.key === args.key)) reject('No primary row has that key.');
      const lsn = commit(state, String(args.key), null);
      return `Deleted ${args.key} at LSN ${lsn}. An earlier recovery target can still include this row.`;
    }),
    recoveryAction('base-backup', 'Take base backup', 'Copy a consistent snapshot of the primary rows and their LSN to backup storage.', [
      textField('name', 'Backup name', 'morning'),
    ], (state, args) => {
      const rows = online(state);
      const name = String(args.name);
      if (state.backups.some(backup => backup.name === name)) reject('Choose a unique backup name.');
      if (state.backups.length >= 8) reject('This simulation holds up to eight base backups.');
      state.backups.push({ name, lsn: state.lastLsn, rows: structuredClone(rows) });
      return `Saved ${rows.length} rows in ${name} at LSN ${state.lastLsn}.`;
    }),
    recoveryAction('archive-wal', 'Archive pending WAL', 'Move a batch of the oldest pending log records to independent archive storage.', [batch], (state, args) => {
      online(state);
      if (!state.localWal.length) reject('There are no pending WAL records.');
      const records = state.localWal.splice(0, Number(args.count));
      state.archive.push(...records);
      return `Archived WAL from LSN ${records[0].lsn} through ${records[records.length - 1].lsn}.`;
    }),
    recoveryAction('prune-archive', 'Prune archived WAL', 'Remove archived records through an inclusive LSN. Older restore targets may lose their replay chain.', [
      intField('through', 'Prune through LSN', 1, 1, MAX_STEPS),
    ], (state, args) => {
      const through = Number(args.through);
      const removed = state.archive.filter(record => record.lsn <= through).length;
      if (!removed) reject('No archived records fall within that range.');
      state.archive = state.archive.filter(record => record.lsn > through);
      return `Pruned ${removed} archived records. Base snapshots remain available.`;
    }),
    recoveryAction('lose-primary', 'Lose primary disk', 'Simulate disk loss, discarding primary rows and WAL that has not reached the archive.', [], state => {
      online(state);
      const lost = state.localWal.length;
      state.primary = null;
      state.localWal = [];
      return `Primary disk lost with ${lost} unarchived WAL records. Backups and archived WAL survived.`;
    }),
    recoveryAction('prepare-restore', 'Prepare target restore', 'Choose the newest base at or before the target, check the archive chain, and initialize a separate recovery copy.', [
      intField('target', 'Target LSN (inclusive)', 2, 0, MAX_STEPS),
    ], (state, args) => {
      const target = Number(args.target);
      if (target > state.lastLsn) reject('That target is beyond the latest committed LSN.');
      const base = state.backups.slice().reverse().find(backup => backup.lsn <= target)
        ?? reject('No base backup exists at or before this target.');
      archiveRange(state, base.lsn, target);
      state.copy = { base: base.name, target, appliedThrough: base.lsn, rows: structuredClone(base.rows), status: 'restoring' };
      return `Loaded base ${base.name} at LSN ${base.lsn}. Target LSN ${target} requires ${target - base.lsn} further records.`;
    }),
    recoveryAction('replay-batch', 'Replay archived batch', 'Apply archived changes in LSN order, stopping at the requested recovery point.', [batch], (state, args) => {
      const copy = restoring(state);
      if (copy.appliedThrough === copy.target) reject('The target is already reached. Open the recovered copy.');
      const end = Math.min(copy.target, copy.appliedThrough + Number(args.count));
      const records = archiveRange(state, copy.appliedThrough, end);
      for (const record of records) applyRecord(copy.rows, record);
      copy.appliedThrough = end;
      return `Applied ${records.length} WAL records through LSN ${end} of ${copy.target}.`;
    }),
    recoveryAction('open-copy', 'Open recovered copy', 'Make the reconstructed rows available read-only once the target LSN is reached.', [], state => {
      const copy = restoring(state);
      if (copy.appliedThrough !== copy.target) reject('Replay the remaining WAL before opening the copy.');
      copy.status = 'open read-only';
      return `Opened ${copy.rows.length} recovered rows at LSN ${copy.target} for read-only use.`;
    }),
  ],
  example: [
    { action: 'put-row' }, { action: 'base-backup' }, { action: 'put-row', args: { value: 'paid' } },
    { action: 'archive-wal' }, { action: 'delete-row' }, { action: 'lose-primary' }, { action: 'prepare-restore' },
    { action: 'replay-batch' }, { action: 'open-copy' },
  ],
});

export const recoveryLabs: Lab[] = [pointInTimeRecovery, slottedPage];
