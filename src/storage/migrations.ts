export interface Migration { readonly version: number; readonly name: string; readonly sql: string }

/**
 * Every change to the database schema, oldest first. Never edit or remove one that has been
 * released: databases have already run it, and the runner refuses to start when it differs. Add a
 * new one instead. All pending migrations run in one transaction, so statements that PostgreSQL
 * does not allow there, such as CREATE INDEX CONCURRENTLY, cannot be used.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'accounts',
    // IF NOT EXISTS and ON CONFLICT adopt databases created before migrations were recorded.
    sql: `
      CREATE TABLE IF NOT EXISTS accounts (
        id VARCHAR(50) PRIMARY KEY,
        name VARCHAR(50) NOT NULL,
        balance NUMERIC NOT NULL,
        version INT NOT NULL DEFAULT 1
      );
      INSERT INTO accounts (id, name, balance, version) VALUES
        ('acc_alice', 'Alice', 1000, 1), ('acc_bob', 'Bob', 500, 1)
      ON CONFLICT (id) DO NOTHING;
    `,
  },
];
