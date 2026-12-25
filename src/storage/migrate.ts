import { createHash } from 'node:crypto';
import pg from 'pg';
import { MIGRATIONS, type Migration } from './migrations.js';

/** The migrations in this build do not match what the database has already run. */
export class MigrationHistoryError extends Error {}

const checksum = (migration: Migration) => createHash('sha256').update(migration.sql).digest('hex');

/** The migrations still to run, or an error if the recorded history cannot be continued. */
export function pendingMigrations(applied: ReadonlyArray<{ version: number; checksum: string }>, migrations: readonly Migration[]): Migration[] {
  for (const [index, { version }] of migrations.entries()) {
    if (!Number.isSafeInteger(version) || version <= (migrations[index - 1]?.version ?? 0)) throw new MigrationHistoryError(`Migration versions must increase (found ${version})`);
  }
  const newest = migrations.at(-1)?.version ?? 0;
  const recorded = new Map(applied.map(row => [row.version, row.checksum]));
  for (const version of recorded.keys()) {
    // Newer versions than this build knows are fine: a replica of the previous release may still be running.
    if (version <= newest && !migrations.some(migration => migration.version === version)) throw new MigrationHistoryError(`Migration ${version} ran on this database but is missing from this build`);
  }
  const latest = Math.max(0, ...recorded.keys());
  return migrations.filter(migration => {
    const known = recorded.get(migration.version);
    if (known === undefined && migration.version < latest) throw new MigrationHistoryError(`Migration ${migration.version} (${migration.name}) was added below version ${latest}, which already ran`);
    if (known !== undefined && known !== checksum(migration)) throw new MigrationHistoryError(`Migration ${migration.version} (${migration.name}) was changed after it ran. Restore it and add a new migration`);
    return known === undefined;
  });
}

/**
 * Brings the schema up to date and returns the migrations it ran. Replicas that start together take
 * turns on an advisory lock. Everything happens in one transaction, so a failure changes nothing.
 */
export async function migrate(databaseUrl: string, { connectTimeoutMs = 3000, lockTimeoutMs = 60_000, migrations = MIGRATIONS } = {}): Promise<Migration[]> {
  // Its own connection: waiting for the lock or rewriting a table may outlast the limits for ordinary queries.
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: connectTimeoutMs, lock_timeout: lockTimeoutMs });
  client.on('error', () => {});
  try {
    await client.connect();
    await client.query('BEGIN');
    // The lock belongs to the schema, so separate schemas in one database do not wait for each other.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('modern-backend-lab migrations'), hashtext(current_schema()))");
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version INT PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    const applied = await client.query<{ version: number; checksum: string }>('SELECT version, checksum FROM schema_migrations');
    const pending = pendingMigrations(applied.rows, migrations);
    for (const migration of pending) {
      await client.query(migration.sql);
      await client.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [migration.version, migration.name, checksum(migration)]);
    }
    await client.query('COMMIT');
    return pending;
  } finally {
    // Closing the connection rolls back whatever was not committed.
    await client.end().catch(() => {});
  }
}
