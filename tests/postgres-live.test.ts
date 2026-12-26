import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { runIsolationAnomalies } from '../src/02-api-security-db/rdbms-acid/isolation-anomalies.js';
import { DualModePostgresAdapter } from '../src/02-api-security-db/adapters/dual-mode-adapters.js';

// Point this at a disposable database: these tests reset the seeded lab accounts.
describe.skipIf(!process.env.TEST_DATABASE_URL)('Live PostgreSQL transaction guarantees', () => {
  let db: DualModePostgresAdapter;
  beforeAll(async () => {
    db = new DualModePostgresAdapter(process.env.TEST_DATABASE_URL);
    await db.initSchema();
    expect((await db.healthCheck()).status).toBe('CONNECTED');
  });
  beforeEach(async () => {
    await db.query("UPDATE accounts SET balance = CASE id WHEN 'acc_alice' THEN 1000 ELSE 500 END, version = 1 WHERE id IN ('acc_alice', 'acc_bob')");
  });
  afterAll(async () => { await db?.close(); });

  async function balances() {
    const result = await db.query("SELECT id, balance FROM accounts WHERE id IN ('acc_alice', 'acc_bob') ORDER BY id");
    return result.rows.map(row => Number(row.balance));
  }
  it('commits both sides of a real transfer', async () => {
    const result = await db.executeAtomicTransfer('acc_alice', 'acc_bob', 100);
    expect(result).toMatchObject({ success: true, mode: 'LIVE_DATABASE', balances: { acc_alice: 900, acc_bob: 600 } });
    expect(await balances()).toEqual([900, 600]);
  });
  it.each([1, 2])('rolls back a crash at step %s on the live database', async step => {
    expect(await db.executeAtomicTransfer('acc_alice', 'acc_bob', 100, step)).toMatchObject({ success: false, rolledBack: true, mode: 'LIVE_DATABASE' });
    expect(await balances()).toEqual([1000, 500]);
  });
  it('does not debit the sender if the recipient is absent', async () => {
    expect((await db.executeAtomicTransfer('acc_alice', 'missing', 100)).success).toBe(false);
    expect(await balances()).toEqual([1000, 500]);
  });
  it('rejects insufficient funds without changing either account', async () => {
    expect((await db.executeAtomicTransfer('acc_alice', 'acc_bob', 2000)).success).toBe(false);
    expect(await balances()).toEqual([1000, 500]);
  });
  it('handles reciprocal concurrent transfers without lost money or deadlock', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, index) => index % 2
      ? db.executeAtomicTransfer('acc_bob', 'acc_alice', 10)
      : db.executeAtomicTransfer('acc_alice', 'acc_bob', 10)));
    expect(results.every(result => result.success)).toBe(true);
    expect(await balances()).toEqual([1000, 500]);
  });
  it('does not hide a SQL error behind a fallback result', async () => {
    await expect(db.query('SELECT * FROM table_that_does_not_exist')).rejects.toThrow();
  });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('Isolation anomalies on live PostgreSQL', () => {
  let pool: pg.Pool;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 }); });
  afterAll(async () => { await pool?.end(); });
  // Other test files run the same lab at the same time, so poll: their tables go away, a leaked one stays.
  const leftovers = async () => (await pool.query("SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename LIKE 'isolation_lab_%'")).rows;

  it('observes what each level allows, and a retry succeeds after a serialization failure', async () => {
    expect(await runIsolationAnomalies(pool)).toEqual([
      { level: 'READ UNCOMMITTED', dirtyRead: false },
      { level: 'READ COMMITTED', dirtyRead: false, nonRepeatableRead: true, phantomRead: true, writeSkew: { allowed: true, errorCode: null, retry: null, doctorsOnCall: 0 } },
      { level: 'REPEATABLE READ', dirtyRead: false, nonRepeatableRead: false, phantomRead: false, writeSkew: { allowed: true, errorCode: null, retry: null, doctorsOnCall: 0 } },
      { level: 'SERIALIZABLE', dirtyRead: false, nonRepeatableRead: false, phantomRead: false,
        writeSkew: { allowed: false, errorCode: '40001', retry: 'committed: Bob stays on call, because Alice has left', doctorsOnCall: 1 } },
    ]);
    await expect.poll(leftovers, { timeout: 10000 }).toEqual([]);
  });
  it('keeps concurrent runs apart', async () => {
    const runs = await Promise.all([1, 2, 3].map(() => runIsolationAnomalies(pool)));
    expect(runs[1]).toEqual(runs[0]);
    expect(runs[2]).toEqual(runs[0]);
    await expect.poll(leftovers, { timeout: 10000 }).toEqual([]);
  });
  it('drops its table and returns both connections after a failure', async () => {
    let queries = 0;
    const failing = new Proxy(pool, { get(target, key) {
      if (key !== 'connect') { const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value; }
      return async () => {
        const client = await target.connect();
        const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        const release = client.release.bind(client);
        client.query = ((...args: unknown[]) => ++queries === 12 ? Promise.reject(new Error('connection reset')) : query(...args)) as typeof client.query;
        client.release = (error?: Error | boolean) => { client.query = query as typeof client.query; release(error); };
        return client;
      };
    } });
    await expect(runIsolationAnomalies(failing)).rejects.toThrow('connection reset');
    await expect.poll(leftovers, { timeout: 10000 }).toEqual([]);
    expect(pool.idleCount).toBe(pool.totalCount);
  });
});
