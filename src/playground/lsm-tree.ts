import { action, defineLab, intField, reject, textField, rule } from './model.js';

interface Entry { key: string; value: string | null; sequence: number }
interface Run { id: number; entries: Entry[] }
interface Tree {
  sequence: number;
  nextRunId: number;
  active: Entry[];
  frozen: Entry[] | null;
  runs: Run[];
}
const MEMTABLE_KEYS = 8;
const MAX_RUNS = 8;

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// The order also holds while a frozen table waits behind newer writes.
function sources(s: Tree) {
  return [
    { name: 'active memtable', entries: s.active },
    ...(s.frozen ? [{ name: 'frozen memtable', entries: s.frozen }] : []),
    ...s.runs.map(run => ({ name: `run ${run.id}`, entries: run.entries })),
  ];
}

function newest(tables: Entry[][]) {
  const found = new Map<string, Entry>();
  for (const entries of tables) {
    for (const entry of entries) {
      if (!found.has(entry.key)) found.set(entry.key, entry);
    }
  }
  return [...found.values()].sort((a, b) => compare(a.key, b.key));
}

function append(s: Tree, key: string, value: string | null) {
  const index = s.active.findIndex(entry => entry.key === key);
  if (index < 0 && s.active.length >= MEMTABLE_KEYS) reject('The active memtable holds eight keys. Freeze it to accept a new key.');
  const entry = { key, value, sequence: ++s.sequence };
  if (index < 0) s.active.push(entry);
  else s.active[index] = entry;
  return `Recorded ${value === null ? 'a tombstone' : 'a value'} for ${key} at sequence ${entry.sequence} in the active memtable.`;
}

const op = action<Tree>;
const key = textField('key', 'Key', 'apple');
export const lsmTree = defineLab<Tree>({
  id: 'lsm-tree', area: 'Storage internals', title: 'Log-structured merge tree',
  description: 'Trace values and tombstones through two eight-key memtables and up to eight sorted disk runs. Each table retains its newest write per key. Readers see current values only.',
  initial: () => ({ sequence: 0, nextRunId: 1, active: [], frozen: null, runs: [] }),
  invariants: [
    rule('Freezing, flushing and compacting never change what a read returns', (s, before) => {
      const visible = (tree: typeof s) => {
        const newest = new Map<string, { value: string | null; sequence: number }>();
        for (const entry of [tree.active, tree.frozen ?? [], ...tree.runs.map(run => run.entries)].flat()) {
          if ((newest.get(entry.key)?.sequence ?? -1) < entry.sequence) newest.set(entry.key, entry);
        }
        return JSON.stringify([...newest].filter(([, entry]) => entry.value !== null).map(([key, entry]) => [key, entry.value]).sort());
      };
      return s.sequence !== before.sequence || visible(s) === visible(before);
    }),
    rule('A run holds one version of each key', s => s.runs.every(run => new Set(run.entries.map(entry => entry.key)).size === run.entries.length)),
  ],
  actions: [
    op('put', 'Put a value', 'Insert or replace one key in the active memtable. Its write sequence wins over older copies.',
      [key, textField('value', 'Value', 'red')], (s, a) => append(s, String(a.key), String(a.value))),
    op('delete', 'Write a tombstone', 'Record a deletion even if the key is absent. Older disk values stay hidden behind the tombstone.',
      [key], (s, a) => append(s, String(a.key), null)),
    op('get', 'Look up a key', 'Search the active table, the frozen table and then disk runs from newest to oldest. Stop at the first value or tombstone.',
      [key], (s, a) => {
        const tables = sources(s);
        for (const [index, table] of tables.entries()) {
          const entry = table.entries.find(item => item.key === a.key);
          if (entry) {
            const result = entry.value === null ? 'deleted' : `value ${JSON.stringify(entry.value)}`;
            return `${a.key}: ${result} at sequence ${entry.sequence} in ${table.name}. Tables consulted: ${index + 1}.`;
          }
        }
        return `${a.key}: absent. Tables consulted: ${tables.length}.`;
      }),
    op('scan', 'Scan an inclusive key range', 'Merge the newest visible versions across all tables. Sort and compare keys by UTF-16 code units.',
      [textField('from', 'First key (inclusive)', 'a'), textField('through', 'Last key (inclusive)', 'z')], (s, a) => {
        const first = String(a.from), last = String(a.through);
        if (compare(first, last) > 0) reject('The first key must sort at or before the last key.');
        const matches = newest(sources(s).map(table => table.entries))
          .filter(entry => entry.value !== null && compare(first, entry.key) <= 0 && compare(entry.key, last) <= 0);
        return `Visible keys: ${matches.length}. Rows: ${JSON.stringify(matches.map(entry => [entry.key, entry.value]))}.`;
      }),
    op('freeze', 'Freeze the active memtable', 'Seal the active table and start an empty one. Only one frozen memtable can wait for a flush.', [], s => {
      if (s.frozen) reject('Flush the waiting frozen memtable before freezing another.');
      if (!s.active.length) reject('Write a key before freezing the active memtable.');
      s.frozen = s.active;
      s.active = [];
      return `Keys in the frozen memtable: ${s.frozen.length}. New writes go into a fresh active memtable.`;
    }),
    op('flush', 'Flush the frozen memtable', 'Sort sealed entries into a new immutable disk run. Writes to the current active table stay in memory.', [], s => {
      if (!s.frozen) reject('Freeze a memtable before flushing.');
      if (s.runs.length >= MAX_RUNS) reject('Eight disk runs are present. Compact runs before flushing.');
      const run = { id: s.nextRunId++, entries: s.frozen.sort((a, b) => compare(a.key, b.key)) };
      s.runs.unshift(run);
      s.frozen = null;
      return `Flushed run ${run.id}. Sorted keys: ${run.entries.length}.`;
    }),
    op('compact', 'Compact newest disk runs', 'Merge the specified newest runs and discard shadowed versions. Keep tombstones unless the merge includes every disk run. A single remaining run can be rewritten to purge its tombstones.',
      [intField('count', 'Newest runs to merge', 2, 1, MAX_RUNS)], (s, a) => {
        const count = Number(a.count);
        if (count > s.runs.length) reject(`Selected more disk runs than are available. Available disk runs: ${s.runs.length}.`);
        const all = count === s.runs.length;
        const selected = s.runs.slice(0, count);
        const merged = newest(selected.map(run => run.entries));
        const retained = all ? merged.filter(entry => entry.value !== null) : merged;
        const dropped = merged.length - retained.length;
        if (count === 1 && !dropped) reject('Select multiple runs, or rewrite a sole run containing tombstones.');
        const result = retained.length ? [{ id: s.nextRunId++, entries: retained }] : [];
        s.runs.splice(0, count, ...result);
        const input = selected.reduce((n, run) => n + run.entries.length, 0);
        return `Runs compacted: ${count}. Input records: ${input}. Output records: ${retained.length}. Tombstones purged: ${dropped}.`;
      }),
    op('key-history', 'Inspect retained key versions', 'List the physical versions that still exist and their sources. Overwrites within a memtable and compaction can remove earlier versions.',
      [key], (s, a) => {
        const versions = sources(s).flatMap(table => table.entries.filter(entry => entry.key === a.key)
          .map(entry => `${table.name} #${entry.sequence} ${entry.value === null ? 'tombstone' : JSON.stringify(entry.value)}`));
        return versions.length ? `Newest first: ${versions.join(' → ')}.` : `No retained version of ${a.key}.`;
      }),
    op('storage-debt', 'Measure retained storage', 'Count physical entries, visible values, latest tombstones and shadowed versions across memory and disk.', [], s => {
      const tables = sources(s).map(table => table.entries);
      const retained = tables.reduce((n, entries) => n + entries.length, 0);
      const latest = newest(tables);
      const tombstones = latest.filter(entry => entry.value === null).length;
      return `Physical entries: ${retained}. Visible values: ${latest.length - tombstones}. Latest tombstones: ${tombstones}. Shadowed versions: ${retained - latest.length}.`;
    }),
  ],
  example: [
    { action: 'put' }, { action: 'freeze' }, { action: 'flush' },
    { action: 'put', args: { key: 'pear', value: 'green' } }, { action: 'freeze' }, { action: 'flush' },
    { action: 'delete' }, { action: 'freeze' }, { action: 'flush' },
    { action: 'compact' }, { action: 'get' }, { action: 'key-history' }, { action: 'scan' },
    { action: 'compact' }, { action: 'storage-debt' },
  ],
});
