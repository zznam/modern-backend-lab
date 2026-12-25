import { randomUUID } from 'node:crypto';
import pg from 'pg';

/** A schema of its own in the test database, so live suites can run beside each other. */
export async function createSchema(name: string, databaseUrl = process.env.TEST_DATABASE_URL!) {
  const schema = `${name}_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 2, options: `-c search_path=${schema}` });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(databaseUrl);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return {
    /** Unqualified table names in its queries refer to this schema. */
    admin,
    url: url.toString(),
    async drop() { try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); } },
  };
}
