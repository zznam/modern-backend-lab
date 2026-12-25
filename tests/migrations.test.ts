import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate, pendingMigrations } from '../src/storage/migrate.js';
import { MIGRATIONS, type Migration } from '../src/storage/migrations.js';

const one: Migration = { version: 1, name: 'one', sql: 'CREATE TABLE one (id INT)' };
const two: Migration = { version: 2, name: 'two', sql: 'CREATE TABLE two (id INT)' };

describe('migration history', () => {
  it('runs everything on an empty database, in order', () => expect(pendingMigrations([], [one, two])).toEqual([one, two]));
  it('refuses a migration that was changed after it ran', () => expect(() => pendingMigrations([{ version: 1, checksum: 'different' }], [one])).toThrow('was changed after it ran'));
  it('refuses a history with a migration this build lost', () => expect(() => pendingMigrations([{ version: 1, checksum: 'x' }], [two])).toThrow('missing from this build'));
  it('refuses a migration added below one that already ran', () => expect(() => pendingMigrations([{ version: 2, checksum: 'x' }], [one, two])).toThrow('added below version 2'));
  it('refuses versions that do not increase', () => expect(() => pendingMigrations([], [two, one])).toThrow('must increase'));
  it('lists the released migrations in order', () => expect(MIGRATIONS.map(({ version }) => version)).toEqual(MIGRATIONS.map((_, index) => index + 1)));
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('migrations on live PostgreSQL', () => {
  let admin: pg.Pool;
  let schema: string;
  let url: string;
  const schemas: string[] = [];
  beforeAll(() => { admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 }); });
  beforeEach(async () => {
    schema = `migrations_${randomUUID().replaceAll('-', '')}`;
    schemas.push(schema);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const parsed = new URL(process.env.TEST_DATABASE_URL!);
    parsed.searchParams.set('options', `-c search_path=${schema}`);
    url = parsed.toString();
  });
  afterAll(async () => {
    for (const name of schemas) await admin.query(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
    await admin.end();
  });
  const tables = async () => (await admin.query('SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY 1', [schema])).rows.map(row => row.tablename);
  const history = async () => (await admin.query(`SELECT version, name FROM ${schema}.schema_migrations ORDER BY version`)).rows;

  it('applies each migration once when ten runners start together', async () => {
    // Not repeatable on purpose: running it twice would fail or count twice.
    const counting: Migration = { version: 3, name: 'count', sql: 'INSERT INTO two SELECT count(*) FROM two; SELECT pg_sleep(0.1)' };
    const runs = await Promise.all(Array.from({ length: 10 }, () => migrate(url, { migrations: [one, two, counting] })));
    expect(runs.map(ran => ran.length).sort()).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 3]);
    expect(await history()).toEqual([{ version: 1, name: 'one' }, { version: 2, name: 'two' }, { version: 3, name: 'count' }]);
    expect((await admin.query(`SELECT id FROM ${schema}.two`)).rows).toEqual([{ id: 0 }]);
  });

  it('runs only what is new, and accepts a database that is ahead of this build', async () => {
    await migrate(url, { migrations: [one] });
    expect(await migrate(url, { migrations: [one, two] })).toEqual([two]);
    expect(await migrate(url, { migrations: [one] })).toEqual([]);
  });

  it('refuses to continue after an old migration was edited, and changes nothing', async () => {
    await migrate(url, { migrations: [one] });
    await expect(migrate(url, { migrations: [{ ...one, sql: one.sql + ' ' }, two] })).rejects.toThrow('was changed after it ran');
    expect(await tables()).toEqual(['one', 'schema_migrations']);
  });

  it('leaves the schema as it was when a migration fails', async () => {
    await migrate(url, { migrations: [one] });
    const broken: Migration = { version: 3, name: 'broken', sql: 'CREATE TABLE three (id INT); ALTER TABLE one ADD COLUMN extra INT; SELECT * FROM nowhere' };
    await expect(migrate(url, { migrations: [one, two, broken] })).rejects.toThrow('nowhere');
    expect(await tables()).toEqual(['one', 'schema_migrations']);
    expect(await history()).toEqual([{ version: 1, name: 'one' }]);
    expect((await admin.query('SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2', [schema, 'one'])).rows).toEqual([{ column_name: 'id' }]);
  });

  it('adopts a database from before migrations, keeping its balances', async () => {
    await admin.query(`CREATE TABLE ${schema}.accounts (id VARCHAR(50) PRIMARY KEY, name VARCHAR(50) NOT NULL, balance NUMERIC NOT NULL, version INT NOT NULL DEFAULT 1)`);
    await admin.query(`INSERT INTO ${schema}.accounts VALUES ('acc_alice', 'Alice', 42, 7)`);
    await migrate(url);
    expect((await admin.query(`SELECT id, balance::int, version FROM ${schema}.accounts ORDER BY id`)).rows)
      .toEqual([{ id: 'acc_alice', balance: 42, version: 7 }, { id: 'acc_bob', balance: 500, version: 1 }]);
  });

  it('runs as a command, reports failure with its exit code, and stops a server with a changed history', async () => {
    const run = (script: string, env: Record<string, string>) => promisify(execFile)(process.execPath, ['--import', 'tsx', script], { env: { ...process.env, NODE_ENV: 'test', ...env }, timeout: 30_000 });
    expect((await run('src/storage/migrate-cli.ts', { DATABASE_URL: url })).stdout).toContain('Applied migration 1 (accounts)');
    expect((await run('src/storage/migrate-cli.ts', { DATABASE_URL: url })).stdout).toContain('up to date');
    await admin.query(`UPDATE ${schema}.schema_migrations SET checksum = 'edited'`);
    await expect(run('src/storage/migrate-cli.ts', { DATABASE_URL: url })).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('nothing was changed') });
    await expect(run('src/server.ts', { DATABASE_URL: url, REDIS_URL: '', PORT: '0' })).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('was changed after it ran') });
  }, 90_000);
});
