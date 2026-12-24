import crypto from 'node:crypto';
import type pg from 'pg';
import type { LabResult } from '../../05-advanced-systems/lab-result.js';

export const ISOLATION_LEVELS = ['READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE'] as const;
type Level = typeof ISOLATION_LEVELS[number] | 'READ UNCOMMITTED';
export interface LevelResult {
  level: Level; dirtyRead: boolean;
  nonRepeatableRead?: boolean; phantomRead?: boolean;
  writeSkew?: { allowed: boolean; errorCode: string | null; retry: string | null; doctorsOnCall: number };
}
const SERIALIZATION_FAILURE = '40001';

/**
 * Interleaves two real transactions per anomaly and reports what PostgreSQL allowed. Two connections
 * cannot share a TEMPORARY table, so each run creates a uniquely named table and drops it at the end.
 */
export async function runIsolationAnomalies(pool: pg.Pool): Promise<LevelResult[]> {
  const table = `isolation_lab_${crypto.randomBytes(8).toString('hex')}`;
  const first = await pool.connect();
  let second: pg.PoolClient | undefined;
  let failure: Error | undefined;
  try {
    second = await pool.connect();
    const a = first;
    const b = second;
    await a.query(`CREATE UNLOGGED TABLE ${table} (id text PRIMARY KEY, value int NOT NULL)`);
    const reset = async () => { await a.query(`TRUNCATE ${table}`); await a.query(`INSERT INTO ${table} VALUES ('alice', 1), ('bob', 1)`); };
    const begin = (client: pg.PoolClient, level: Level) => client.query(`BEGIN ISOLATION LEVEL ${level}`);
    const read = async (client: pg.PoolClient) => Number((await client.query(`SELECT value FROM ${table} WHERE id = 'alice'`)).rows[0].value);
    const total = async (client: pg.PoolClient) => Number((await client.query(`SELECT count(*) AS n FROM ${table} WHERE value = 1`)).rows[0].n);

    async function dirtyRead(level: Level) {
      await reset();
      await a.query('BEGIN');
      await a.query(`UPDATE ${table} SET value = 99 WHERE id = 'alice'`);
      await begin(b, level);
      const seen = await read(b);
      await b.query('COMMIT');
      await a.query('ROLLBACK');
      return seen === 99;
    }
    /** Reads twice in one transaction while another one commits a change in between. */
    async function changesBetweenReads(level: Level, readAgain: typeof read, change: string) {
      await reset();
      await begin(a, level);
      const before = await readAgain(a);
      await b.query(change);
      const after = await readAgain(a);
      await a.query('COMMIT');
      return before !== after;
    }
    /** Both doctors see two on call and sign off. Each one alone is fine; together nobody is left. */
    async function signOff(client: pg.PoolClient, doctor: string, onCall: number) {
      if (onCall < 2) return false;
      await client.query(`UPDATE ${table} SET value = 0 WHERE id = $1`, [doctor]);
      return true;
    }
    async function writeSkew(level: Level) {
      await reset();
      await begin(a, level);
      await begin(b, level);
      const [seenByA, seenByB] = [await total(a), await total(b)];
      await signOff(a, 'alice', seenByA);
      let errorCode: string | null = null;
      let retry: string | null = null;
      await signOff(b, 'bob', seenByB);
      await a.query('COMMIT');
      try { await b.query('COMMIT'); } catch (error) {
        errorCode = (error as { code?: string }).code ?? null;
        if (errorCode !== SERIALIZATION_FAILURE) throw error;
        await b.query('ROLLBACK');
        await begin(b, level);
        const left = await signOff(b, 'bob', await total(b));
        await b.query('COMMIT');
        retry = left ? 'committed: Bob signed off' : 'committed: Bob stays on call, because Alice has left';
      }
      return { allowed: errorCode === null, errorCode, retry, doctorsOnCall: await total(a) };
    }

    const results: LevelResult[] = [{ level: 'READ UNCOMMITTED', dirtyRead: await dirtyRead('READ UNCOMMITTED') }];
    for (const level of ISOLATION_LEVELS) {
      results.push({
        level,
        dirtyRead: await dirtyRead(level),
        nonRepeatableRead: await changesBetweenReads(level, read, `UPDATE ${table} SET value = 2 WHERE id = 'alice'`),
        phantomRead: await changesBetweenReads(level, total, `INSERT INTO ${table} VALUES ('carol', 1)`),
        writeSkew: await writeSkew(level),
      });
    }
    return results;
  } catch (error) {
    failure = error as Error;
    throw error;
  } finally {
    // After a failure a transaction may still be open. Closing the connection rolls it back.
    second?.release(failure);
    if (failure) {
      first.release(failure);
      await pool.query(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined);
    } else {
      try { await first.query(`DROP TABLE ${table}`); } finally { first.release(); }
    }
  }
}

export function describeIsolation(levels: LevelResult[]) {
  const byLevel = (level: Level) => levels.find(result => result.level === level)!;
  const seen = (value: boolean | undefined) => value ? 'happens' : 'prevented';
  const serializable = byLevel('SERIALIZABLE').writeSkew!;
  return {
    model: 'Measured with interleaved transactions on two connections to the configured PostgreSQL. Other databases use the same level names for different guarantees.',
    summary: `PostgreSQL never showed uncommitted data, even at Read Uncommitted. Write skew ${byLevel('REPEATABLE READ').writeSkew!.allowed ? 'was committed' : 'was refused'} at Repeatable Read and ${serializable.allowed ? 'was committed' : `failed with error ${serializable.errorCode}`} at Serializable.`,
    metrics: ISOLATION_LEVELS.map(level => {
      const result = byLevel(level);
      const count = [result.dirtyRead, result.nonRepeatableRead, result.phantomRead, result.writeSkew!.allowed].filter(Boolean).length;
      return { label: level, value: `${count} of 4 anomalies`, hint: result.writeSkew!.allowed ? `Write skew left ${result.writeSkew!.doctorsOnCall} doctors on call` : 'The losing transaction must be retried' };
    }),
    steps: ISOLATION_LEVELS.map(level => {
      const result = byLevel(level);
      return {
        title: level,
        detail: `Dirty read: ${seen(result.dirtyRead)}. Non-repeatable read: ${seen(result.nonRepeatableRead)}. Phantom read: ${seen(result.phantomRead)}. Write skew: ${seen(result.writeSkew!.allowed)}.${result.writeSkew!.retry ? ` Retry ${result.writeSkew!.retry}.` : ''}`,
        state: result.writeSkew!.allowed ? 'warning' as const : 'ok' as const,
      };
    }),
    isolationMode: 'LIVE_DATABASE', isolationLevels: levels,
  } satisfies LabResult & Record<string, unknown>;
}
