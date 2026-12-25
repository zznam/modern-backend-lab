import { action, choiceField, defineLab, intField, reject, textField, type Lab, rule } from './model.js';

interface Account { name: string; cents: number }
interface Ledger {
  committed: Account[];
  pending: Account[] | null;
  savepoints: { name: string; rows: Account[] }[];
}

function transaction(state: Ledger) {
  return state.pending ?? reject('Begin a transaction first.');
}

function savepointPosition(state: Ledger, name: string) {
  const index = state.savepoints.findIndex(point => point.name === name);
  return index >= 0 ? index : reject('No active savepoint has that name.');
}

const accountName = textField('account', 'Account name', 'stock');
const checkpoint = textField('name', 'Savepoint name', 'before-edit');
const ledgerAction = action<Ledger>;
const ledger = defineLab<Ledger>({
  id: 'ledger-transactions', area: 'Data management', title: 'Ledger transactions',
  description: 'Stage account changes, roll back to nested savepoints, and inspect which balances become durable on commit.',
  initial: () => ({ committed: [{ name: 'stock', cents: 1000 }], pending: null, savepoints: [] }),
  invariants: [
    rule('Committed rows change only when a transaction ends', (s, before) =>
      s.pending === null || JSON.stringify(s.committed) === JSON.stringify(before.committed)),
    rule('Savepoints exist only inside a transaction', s => s.pending !== null || s.savepoints.length === 0),
  ],
  actions: [
    ledgerAction('begin', 'Begin transaction', 'Open a private working copy of the committed balances.', [], state => {
      if (state.pending) reject('A transaction is already open.');
      state.pending = structuredClone(state.committed);
      return 'Opened a working copy of the committed accounts.';
    }),
    ledgerAction('insert', 'Open account', 'Insert a uniquely named account into the current transaction.', [
      textField('account', 'New account name', 'reserve'), intField('cents', 'Opening cents', 500, 0, 100000),
    ], (state, args) => {
      const rows = transaction(state);
      const name = String(args.account);
      if (rows.some(row => row.name === name)) reject('That account already exists.');
      if (rows.length >= 12) reject('This ledger supports up to 12 accounts.');
      rows.push({ name, cents: Number(args.cents) });
      return `Staged the new account ${name}.`;
    }),
    ledgerAction('adjust', 'Adjust balance', 'Apply a signed change while enforcing a nonnegative balance.', [
      accountName, intField('delta', 'Signed change in cents', -100, -100000, 100000),
    ], (state, args) => {
      const row = transaction(state).find(item => item.name === args.account) ?? reject('Account does not exist.');
      const next = row.cents + Number(args.delta);
      if (next < 0) reject('The adjustment would overdraw the account.');
      row.cents = next;
      return `Staged ${next} cents in ${row.name}.`;
    }),
    ledgerAction('delete', 'Close account', 'Remove a selected account from the transaction’s working copy.', [accountName], (state, args) => {
      const rows = transaction(state);
      const index = rows.findIndex(row => row.name === args.account);
      if (index < 0) reject('Account does not exist.');
      rows.splice(index, 1);
      return `Staged removal of ${args.account}.`;
    }),
    ledgerAction('savepoint', 'Create savepoint', 'Name a recoverable position in the current transaction.', [checkpoint], (state, args) => {
      const rows = transaction(state);
      const name = String(args.name);
      if (state.savepoints.some(point => point.name === name)) reject('Choose a new savepoint name.');
      if (state.savepoints.length >= 4) reject('Release a savepoint before creating a fifth.');
      state.savepoints.push({ name, rows: structuredClone(rows) });
      return `Captured the working balances at ${name}.`;
    }),
    ledgerAction('rollback-to', 'Roll back to savepoint', 'Restore the checkpoint and discard younger savepoints.', [checkpoint], (state, args) => {
      transaction(state);
      const index = savepointPosition(state, String(args.name));
      state.pending = structuredClone(state.savepoints[index].rows);
      state.savepoints.splice(index + 1);
      return `Restored ${args.name}. This savepoint remains active.`;
    }),
    ledgerAction('release', 'Release savepoint', 'Remove a checkpoint and its descendants while retaining staged changes.', [checkpoint], (state, args) => {
      transaction(state);
      const index = savepointPosition(state, String(args.name));
      state.savepoints.splice(index);
      return `Released ${args.name} and its younger savepoints.`;
    }),
    ledgerAction('commit', 'Commit transaction', 'Publish the complete working set and close the transaction.', [], state => {
      state.committed = transaction(state);
      state.pending = null;
      state.savepoints = [];
      return `Committed ${state.committed.length} account balances.`;
    }),
    ledgerAction('rollback', 'Abort transaction', 'Discard every change since the transaction began.', [], state => {
      transaction(state);
      state.pending = null;
      state.savepoints = [];
      return 'Discarded all staged account changes.';
    }),
  ],
  example: [{ action: 'begin' }, { action: 'insert' }, { action: 'savepoint' }, { action: 'adjust' }, { action: 'rollback-to' }, { action: 'commit' }],
});

type Column = 'region' | 'tier';
interface Customer { id: number; region: string; tier: string; deleted: boolean }
interface FieldIndex { column: Column; cursor: number; ready: boolean; visible: boolean; entries: { value: string; ids: number[] }[] }
interface Plan { column: Column; value: string; method: 'table scan' | 'index lookup'; estimatedMatches: number }
interface Planner {
  rows: Customer[];
  indexes: FieldIndex[];
  stats: { column: Column; value: string; count: number }[] | null;
  lastPlan: Plan | null;
  lastExecution: { method: Plan['method']; ids: number[]; examined: number } | null;
}

const columns: Column[] = ['region', 'tier'];
const columnField = choiceField('column', 'Indexed column', 'region', columns);
const filterFields = [columnField, textField('value', 'Equality filter value', 'west')];

function indexFor(state: Planner, column: Column) {
  return state.indexes.find(index => index.column === column) ?? reject('Create an index on this column first.');
}

function addEntry(index: FieldIndex, row: Customer) {
  const value = row[index.column];
  const entry = index.entries.find(item => item.value === value);
  if (entry) entry.ids.push(row.id);
  else index.entries.push({ value, ids: [row.id] });
}

function planQuery(state: Planner, column: Column, value: string): Plan {
  const active = state.rows.filter(row => !row.deleted).length;
  const estimatedMatches = state.stats
    ? state.stats.find(stat => stat.column === column && stat.value === value)?.count ?? 0
    : Math.ceil(active / 2);
  const available = state.indexes.some(index => index.column === column && index.ready && index.visible);
  // One index probe costs two row visits in this teaching model.
  return { column, value, estimatedMatches, method: available && estimatedMatches + 2 < state.rows.length ? 'index lookup' : 'table scan' };
}

const plannerAction = action<Planner>;
const planner = defineLab<Planner>({
  id: 'index-planner', area: 'Data management', title: 'Index builder and query planner',
  description: 'Build an equality index in batches, collect value frequencies, and compare estimated matches with the rows an execution actually examines.',
  initial: () => ({
    rows: ['east', 'east', 'east', 'east', 'east', 'east', 'west', 'north'].map((region, i) =>
      ({ id: i + 1, region, tier: i % 2 ? 'pro' : 'free', deleted: false })),
    indexes: [], stats: null, lastPlan: null, lastExecution: null,
  }),
  invariants: [
    rule('Every index entry points to a row with that value', s => s.indexes.every(index => index.entries.every(entry =>
      entry.ids.every(id => s.rows.find(row => row.id === id)?.[index.column] === entry.value)))),
    rule('A ready index covers every live row', s => s.indexes.every(index => !index.ready || s.rows.every(row =>
      row.deleted || index.entries.some(entry => entry.ids.includes(row.id))))),
  ],
  actions: [
    plannerAction('insert', 'Insert customer', 'Append a customer and maintain every finished index.', [
      textField('region', 'Region', 'west'), textField('tier', 'Tier', 'pro'),
    ], (state, args) => {
      const row = { id: state.rows.length + 1, region: String(args.region), tier: String(args.tier), deleted: false };
      state.rows.push(row);
      for (const index of state.indexes.filter(index => index.ready)) {
        addEntry(index, row);
        index.cursor = state.rows.length;
      }
      return `Inserted customer ${row.id} and updated completed indexes.`;
    }),
    plannerAction('delete', 'Delete customer', 'Mark a physical row deleted and remove its index entries.', [
      intField('id', 'Customer ID', 7, 1, 100),
    ], (state, args) => {
      const row = state.rows.find(row => row.id === args.id && !row.deleted) ?? reject('No live customer has that ID.');
      row.deleted = true;
      for (const index of state.indexes) {
        const entry = index.entries.find(item => item.value === row[index.column]);
        if (!entry) continue;
        entry.ids = entry.ids.filter(id => id !== row.id);
        if (!entry.ids.length) index.entries = index.entries.filter(item => item !== entry);
      }
      return `Deleted customer ${row.id}. Its physical slot remains in the table scan.`;
    }),
    plannerAction('create-index', 'Start building index', 'Allocate an empty index while the table stays writable.', [columnField], (state, args) => {
      const column = String(args.column) as Column;
      if (state.indexes.some(index => index.column === column)) reject('An index already exists on that column.');
      state.indexes.push({ column, cursor: 0, ready: false, visible: true, entries: [] });
      return `Allocated the ${column} index. Build the entries before running a lookup.`;
    }),
    plannerAction('build-batch', 'Build index batch', 'Index the next physical slots and publish when the build reaches the table end.', [
      columnField, intField('size', 'Rows per batch', 4, 1, 70),
    ], (state, args) => {
      const index = indexFor(state, String(args.column) as Column);
      if (index.ready) reject('This index has already finished building.');
      const end = Math.min(index.cursor + Number(args.size), state.rows.length);
      for (const row of state.rows.slice(index.cursor, end)) if (!row.deleted) addEntry(index, row);
      index.cursor = end;
      index.ready = end === state.rows.length;
      return index.ready ? 'Index build complete. The planner can use it.' : `Build cursor advanced to slot ${end}.`;
    }),
    plannerAction('analyze', 'Refresh statistics', 'Collect frequencies of live values to inform the cost estimate.', [], state => {
      const stats: NonNullable<Planner['stats']> = [];
      for (const column of columns) for (const row of state.rows.filter(row => !row.deleted)) {
        const existing = stats.find(item => item.column === column && item.value === row[column]);
        if (existing) existing.count++;
        else stats.push({ column, value: row[column], count: 1 });
      }
      state.stats = stats;
      return `Collected frequencies for ${stats.length} distinct column values.`;
    }),
    plannerAction('explain', 'Explain equality filter', 'Choose a plan using estimated matches plus a fixed cost of two row visits per index probe.', filterFields, (state, args) => {
      state.lastPlan = planQuery(state, String(args.column) as Column, String(args.value));
      return `Planner selected ${state.lastPlan.method} with ${state.lastPlan.estimatedMatches} estimated matches.`;
    }),
    plannerAction('execute', 'Execute equality filter', 'Run the current plan and record the matching IDs and number of rows examined.', filterFields, (state, args) => {
      const plan = planQuery(state, String(args.column) as Column, String(args.value));
      const ids = plan.method === 'index lookup'
        ? [...(indexFor(state, plan.column).entries.find(entry => entry.value === plan.value)?.ids ?? [])]
        : state.rows.filter(row => !row.deleted && row[plan.column] === plan.value).map(row => row.id);
      const examined = plan.method === 'index lookup' ? ids.length : state.rows.length;
      state.lastPlan = plan;
      state.lastExecution = { method: plan.method, ids, examined };
      return `${plan.method} examined ${examined} table rows and returned ${ids.length} matching IDs.`;
    }),
    plannerAction('visibility', 'Change index visibility', 'Hide a finished index from planning or make it available again.', [
      columnField, choiceField('visibility', 'Planner visibility', 'hidden', ['visible', 'hidden']),
    ], (state, args) => {
      const index = indexFor(state, String(args.column) as Column);
      if (!index.ready) reject('Finish the index build before changing its visibility.');
      const visible = args.visibility === 'visible';
      if (index.visible === visible) reject('The index already has that visibility.');
      index.visible = visible;
      return `Set the ${index.column} index to ${args.visibility}.`;
    }),
    plannerAction('drop-index', 'Drop index', 'Reclaim the entire index, including a partially built one.', [columnField], (state, args) => {
      const index = indexFor(state, String(args.column) as Column);
      state.indexes = state.indexes.filter(item => item !== index);
      return `Removed the ${index.column} index and its entries.`;
    }),
  ],
  example: [{ action: 'explain' }, { action: 'create-index' }, { action: 'build-batch' }, { action: 'build-batch' }, { action: 'analyze' }, { action: 'execute' }],
});

interface Invoice { id: number; legacyCents?: number; amountMinor?: number | null }
interface Migration {
  phase: 'legacy' | 'expanded' | 'contracted';
  writeMode: 'legacy' | 'dual' | 'new';
  readColumn: 'legacyCents' | 'amountMinor';
  validated: boolean;
  required: boolean;
  rows: Invoice[];
}

function expanded(state: Migration) {
  if (state.phase !== 'expanded') reject('This operation requires an expanded schema.');
}

const migrationAction = action<Migration>;
const migration = defineLab<Migration>({
  id: 'schema-rollout', area: 'Data management', title: 'Expand and contract a schema',
  description: 'Rename a live invoice column across compatible writes, batched backfill, read cutover, and retirement of the original column.',
  initial: () => ({ phase: 'legacy', writeMode: 'legacy', readColumn: 'legacyCents', validated: false, required: false,
    rows: [{ id: 1, legacyCents: 125 }, { id: 2, legacyCents: 400 }, { id: 3, legacyCents: 250 }] }),
  invariants: [
    rule('No row ever loses its amount', s => s.rows.every(row => row.legacyCents != null || row.amountMinor != null)),
    rule('Reads use the new column only when every row has it', s => s.readColumn !== 'amountMinor' || s.rows.every(row => row.amountMinor != null)),
  ],
  actions: [
    migrationAction('expand', 'Add nullable column', 'Add the new amount column beside the existing one.', [], state => {
      if (state.phase !== 'legacy') reject('Start with the legacy schema to expand it.');
      state.phase = 'expanded';
      for (const row of state.rows) row.amountMinor = null;
      return 'Added amountMinor as a nullable column on every invoice.';
    }),
    migrationAction('dual-write', 'Enable dual writes', 'Have application writes populate both columns from the same input.', [], state => {
      expanded(state);
      if (state.writeMode === 'dual') reject('Dual writes are already enabled.');
      state.writeMode = 'dual';
      return 'Future inserts will populate both amount columns.';
    }),
    migrationAction('insert', 'Write application invoice', 'Insert a row through the application using the active write mode.', [
      intField('cents', 'Invoice amount in cents', 700, 0, 100000),
    ], (state, args) => {
      const cents = Number(args.cents);
      const row: Invoice = { id: state.rows.length + 1 };
      if (state.writeMode !== 'new') row.legacyCents = cents;
      if (state.phase !== 'legacy') row.amountMinor = state.writeMode === 'legacy' ? null : cents;
      state.rows.push(row);
      return `Inserted invoice ${row.id} through the ${state.writeMode} write path.`;
    }),
    migrationAction('backfill', 'Backfill batch', 'Copy a bounded batch of missing amounts in primary-key order.', [
      intField('size', 'Maximum invoices in batch', 2, 1, 20),
    ], (state, args) => {
      expanded(state);
      const missing = state.rows.filter(row => row.amountMinor === null);
      if (!missing.length) reject('All invoices already have amountMinor values.');
      const batch = missing.slice(0, Number(args.size));
      for (const row of batch) row.amountMinor = row.legacyCents!;
      return `Backfilled ${batch.length} rows. ${missing.length - batch.length} rows still need copying.`;
    }),
    migrationAction('validate', 'Validate copies', 'Verify every row has equivalent old and new amounts while dual writes protect new rows.', [], state => {
      expanded(state);
      if (state.writeMode !== 'dual') reject('Enable dual writes so future rows remain consistent.');
      const invalid = state.rows.filter(row => row.legacyCents !== row.amountMinor);
      if (invalid.length) reject(`${invalid.length} invoices still need matching amounts.`);
      state.validated = true;
      return `Validated both representations of all ${state.rows.length} invoices.`;
    }),
    migrationAction('switch-reads', 'Cut over reads', 'Move the application’s authoritative read path to the validated column.', [], state => {
      expanded(state);
      if (!state.validated) reject('Validate the copies before switching reads.');
      if (state.readColumn === 'amountMinor') reject('Readers already use amountMinor.');
      state.readColumn = 'amountMinor';
      return 'Application reads now use amountMinor.';
    }),
    migrationAction('enforce', 'Enforce required value', 'Promote the new column from nullable to required after validation.', [], state => {
      expanded(state);
      if (!state.validated) reject('Validate the data before requiring the new column.');
      if (state.required) reject('The new amount is already required.');
      state.required = true;
      return 'Enabled the required-value constraint on amountMinor.';
    }),
    migrationAction('contract', 'Retire legacy column', 'Remove the old amount and switch to new-column-only writes.', [], state => {
      expanded(state);
      if (!state.required || state.readColumn !== 'amountMinor') reject('Enforce the new constraint and switch readers before retiring the source.');
      for (const row of state.rows) delete row.legacyCents;
      state.phase = 'contracted';
      state.writeMode = 'new';
      return 'Retired legacyCents and completed the application cutover.';
    }),
    migrationAction('revert', 'Revert expanded schema', 'Return to the original read and write paths while the source column is intact.', [], state => {
      expanded(state);
      for (const row of state.rows) delete row.amountMinor;
      state.phase = 'legacy';
      state.writeMode = 'legacy';
      state.readColumn = 'legacyCents';
      state.validated = false;
      state.required = false;
      return 'Restored the legacy schema with all invoice writes preserved.';
    }),
  ],
  example: [{ action: 'expand' }, { action: 'dual-write' }, { action: 'insert' }, { action: 'backfill' }, { action: 'backfill' },
    { action: 'validate' }, { action: 'switch-reads' }, { action: 'enforce' }, { action: 'contract' }],
});

interface Version {
  id: number;
  key: string;
  contents: string | null;
  createdDay: number;
  retainUntil: number;
  tag: 'keep' | 'temporary';
}
interface Bucket {
  day: number;
  nextId: number;
  versions: Version[];
  lastRead: { key: string; id: number; contents: string } | null;
}

function versionFor(state: Bucket, key: string, id: number) {
  const version = id === 0
    ? state.versions.slice().reverse().find(version => version.key === key)
    : state.versions.find(version => version.id === id && version.key === key);
  return version ?? reject('No matching object version exists.');
}

function putVersion(state: Bucket, key: string, contents: string | null) {
  const version: Version = { id: state.nextId++, key, contents, createdDay: state.day, retainUntil: state.day, tag: 'keep' };
  state.versions.push(version);
  return version;
}

const keyField = textField('key', 'Object key', 'report.csv');
const idField = intField('version', 'Version ID', 1, 1, 100);
const bucketAction = action<Bucket>;
const bucket = defineLab<Bucket>({
  id: 'versioned-bucket', area: 'Data management', title: 'Versioned object bucket',
  description: 'Overwrite an object, recover older contents, inspect delete markers, and protect retained versions during lifecycle cleanup.',
  initial: () => ({ day: 0, nextId: 1, versions: [], lastRead: null }),
  invariants: [
    rule('A version under retention is never removed', (s, before) => before.versions.every(old =>
      old.retainUntil <= s.day || s.versions.some(version => version.id === old.id))),
    rule('Version IDs are never reused', (s, before) => s.versions.every(version =>
      version.id < s.nextId && (version.id >= before.nextId || before.versions.some(old => old.id === version.id)))),
  ],
  actions: [
    bucketAction('put', 'Upload version', 'Append immutable object contents under a key.', [
      keyField, textField('contents', 'Object contents', 'order,total'),
    ], (state, args) => {
      const version = putVersion(state, String(args.key), String(args.contents));
      return `Uploaded version ${version.id} as the current object.`;
    }),
    bucketAction('read', 'Read object version', 'Read the current object or retrieve older contents by version ID.', [
      keyField, intField('version', 'Version ID (0 for current)', 0, 0, 100),
    ], (state, args) => {
      const version = versionFor(state, String(args.key), Number(args.version));
      if (version.contents === null) return reject('This version is a delete marker and has no object contents.');
      state.lastRead = { key: version.key, id: version.id, contents: version.contents };
      return `Read the contents of version ${version.id}.`;
    }),
    bucketAction('delete', 'Place delete marker', 'Hide the current contents while keeping earlier versions recoverable.', [keyField], (state, args) => {
      const head = versionFor(state, String(args.key), 0);
      if (head.contents === null) reject('The key already has a current delete marker.');
      const marker = putVersion(state, head.key, null);
      return `Delete marker ${marker.id} now hides the current object.`;
    }),
    bucketAction('restore', 'Copy version to current', 'Recover an older data version by copying its contents into a new version.', [keyField, idField], (state, args) => {
      const source = versionFor(state, String(args.key), Number(args.version));
      if (source.contents === null) reject('Choose a data version to restore.');
      const current = versionFor(state, source.key, 0);
      if (current.id === source.id) reject('This version is already current.');
      const copy = putVersion(state, source.key, source.contents);
      return `Copied version ${source.id} into new current version ${copy.id}.`;
    }),
    bucketAction('retain', 'Extend version retention', 'Protect a data version against permanent removal through a future day.', [
      keyField, idField, intField('days', 'Days of protection from now', 7, 1, 365),
    ], (state, args) => {
      const version = versionFor(state, String(args.key), Number(args.version));
      if (version.contents === null) reject('Retention applies to data versions.');
      const until = state.day + Number(args.days);
      if (version.retainUntil >= until) reject('Choose an interval that extends the existing retention period.');
      version.retainUntil = until;
      return `Version ${version.id} is protected until day ${until}.`;
    }),
    bucketAction('tag', 'Set lifecycle tag', 'Mark a data version as temporary or keep it out of automated cleanup.', [
      keyField, idField, choiceField('tag', 'Lifecycle tag', 'temporary', ['keep', 'temporary']),
    ], (state, args) => {
      const version = versionFor(state, String(args.key), Number(args.version));
      if (version.contents === null) reject('Lifecycle tags apply to data versions.');
      if (version.tag === args.tag) reject('That lifecycle tag is already set.');
      version.tag = args.tag as Version['tag'];
      return `Set the lifecycle tag on version ${version.id} to ${version.tag}.`;
    }),
    bucketAction('advance', 'Advance bucket clock', 'Move simulated time forward to reach a retention or expiry boundary.', [
      intField('days', 'Days to advance', 1, 1, 365),
    ], (state, args) => {
      state.day += Number(args.days);
      return `The bucket clock is now on day ${state.day}.`;
    }),
    bucketAction('expire', 'Run lifecycle expiration', 'Remove noncurrent temporary data versions old enough since creation and past retention.', [
      intField('age', 'Minimum version age in days', 1, 0, 365),
    ], (state, args) => {
      const heads = new Map(state.versions.map(version => [version.key, version.id]));
      const expired = state.versions.filter(version => heads.get(version.key) !== version.id &&
        version.contents !== null && version.tag === 'temporary' && version.retainUntil <= state.day &&
        state.day - version.createdDay >= Number(args.age));
      const ids = new Set(expired.map(version => version.id));
      state.versions = state.versions.filter(version => !ids.has(version.id));
      return `Expired ${expired.length} eligible noncurrent versions.`;
    }),
    bucketAction('purge', 'Purge specific version', 'Permanently remove a version or delete marker after retention ends.', [keyField, idField], (state, args) => {
      const version = versionFor(state, String(args.key), Number(args.version));
      if (state.day < version.retainUntil) reject(`Retention protects this version until day ${version.retainUntil}.`);
      state.versions = state.versions.filter(item => item.id !== version.id);
      return `Permanently removed version ${version.id}.`;
    }),
  ],
  example: [{ action: 'put' }, { action: 'tag' }, { action: 'retain', args: { days: 2 } }, { action: 'delete' },
    { action: 'restore' }, { action: 'advance', args: { days: 2 } }, { action: 'expire' }, { action: 'read' }],
});

export const dataLabs: Lab[] = [ledger, planner, migration, bucket];
