/**
 * Dual-Mode Database & Cache Adapters
 * Provides seamless dual-mode execution:
 * 1. Real PostgreSQL (via 'pg' Pool) when DATABASE_URL is set; uses an in-memory ACID store only when unconfigured.
 * 2. Real Redis (via 'ioredis') when REDIS_URL is set; uses an in-memory Redis simulator only when unconfigured.
 */
import pg from 'pg';
import { Redis } from 'ioredis';
import crypto from 'node:crypto';
import { RedisEngineSimulator } from '../polyglot-storage/polyglot-manager.js';
import { AcidSimulator } from '../rdbms-acid/acid-transactions.js';
import { runIsolationAnomalies, type LevelResult } from '../rdbms-acid/isolation-anomalies.js';
import { CircuitBreaker, CircuitOpenError } from '../../04-devops-reliability/resilience/circuit-breaker.js';
import { migrate, MigrationHistoryError } from '../../storage/migrate.js';
import { DatabaseUnavailableError, isDatabaseUnavailable, isPoolExhausted } from '../../storage/postgres-errors.js';
import { traceCommands, traceStatements } from '../../platform/storage-spans.js';
import { readStorageSettings, type StorageSettings } from '../../storage/settings.js';

export interface AdapterHealthStatus {
  service: 'PostgreSQL' | 'Redis';
  mode: 'LIVE_DATABASE' | 'IN_MEMORY_FALLBACK';
  status: 'CONNECTED' | 'DISCONNECTED' | 'FALLBACK_READY';
  endpoint?: string;
  latencyMs?: number;
  error?: string;
}

function safeEndpoint(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch { return 'invalid-endpoint'; }
}

// Expected teaching outcomes are returned as rollback results. SQL/connection
// failures must still reject so callers cannot report an unavailable lab as run.
class TransferRejectedError extends Error {}

// ========================================================
// 1. DUAL-MODE POSTGRESQL ADAPTER
// ========================================================
export class DualModePostgresAdapter {
  private pool: pg.Pool | null = null;
  private inMemoryFallback: AcidSimulator;
  private databaseUrl?: string;
  /** Opens after three connection failures, so calls fail at once instead of each waiting for a timeout. */
  private readonly breaker = new CircuitBreaker(3, 1000, 1, isDatabaseUnavailable);
  private schemaReady = false;
  private migrating: Promise<void> | null = null;
  private readonly connectTimeoutMs: number;

  constructor(databaseUrl?: string, settings: StorageSettings['postgres'] = readStorageSettings().settings.postgres) {
    this.databaseUrl = databaseUrl || process.env.DATABASE_URL;
    this.connectTimeoutMs = settings.connectTimeoutMs;
    this.inMemoryFallback = new AcidSimulator();

    if (this.databaseUrl) {
      try {
        this.pool = new pg.Pool({
          connectionString: this.databaseUrl,
          connectionTimeoutMillis: settings.connectTimeoutMs,
          statement_timeout: settings.statementTimeoutMs,
          // The server cancels a slow statement first. This one fires only when no answer arrives at all.
          query_timeout: settings.statementTimeoutMs + 1000,
          max: settings.poolMax,
        });

        // The pool reports errors of idle connections only. One that dies while a transaction holds it
        // emits its own event, and without a listener that would end the process.
        this.pool.on('error', () => {});
        this.pool.on('connect', client => client.on('error', () => {}));
        traceStatements(this.pool);
      } catch {
        this.pool = null;
      }
    }
  }

  public getMode(): 'LIVE_DATABASE' | 'IN_MEMORY_FALLBACK' {
    return this.databaseUrl ? 'LIVE_DATABASE' : 'IN_MEMORY_FALLBACK';
  }

  /** Runs work on the pool unless the database is known to be down. */
  private async guarded<T>(work: (pool: pg.Pool) => Promise<T>): Promise<T> {
    const pool = this.pool;
    if (!pool) throw new DatabaseUnavailableError();
    try { return (await this.breaker.execute(() => work(pool))).result; }
    catch (error) { throw error instanceof CircuitOpenError || isDatabaseUnavailable(error) || isPoolExhausted(error) ? new DatabaseUnavailableError(error) : error; }
  }

  /**
   * Runs pending migrations. An unreachable database leaves the service unready, and the next health
   * check tries again. A migration history that does not match this build is thrown: no retry can fix it.
   */
  public initSchema(): Promise<void> {
    // Health checks repeat while one replica waits for another to finish; they share this attempt.
    this.migrating ??= this.runMigrations().finally(() => { this.migrating = null; });
    return this.migrating;
  }

  private async runMigrations(): Promise<void> {
    if (!this.databaseUrl) return;
    try {
      await this.guarded(() => migrate(this.databaseUrl!, { connectTimeoutMs: this.connectTimeoutMs }));
      this.schemaReady = true;
    } catch (error) {
      this.schemaReady = false;
      if (error instanceof MigrationHistoryError) throw error;
    }
  }

  public async query(text: string, params: any[] = []): Promise<pg.QueryResult<any> | { rows: any[]; rowCount: number }> {
    if (this.databaseUrl) return this.guarded(pool => pool.query(text, params));

    // In-memory simulation fallback
    return {
      rows: [
        this.inMemoryFallback.getAccount('acc_alice'),
        this.inMemoryFallback.getAccount('acc_bob'),
      ].filter(Boolean),
      rowCount: 2,
    };
  }

  /** Commits what `work` did, or rolls all of it back if it throws. Only for a live database. */
  public async transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    return this.guarded(async pool => {
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query('BEGIN');
        const result = await work(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        // Report the original failure. A connection that cannot roll back must not be reused.
        await client.query('ROLLBACK').catch(() => { broken = true; });
        throw error;
      } finally {
        client.release(broken);
      }
    });
  }

  /** What each isolation level really allows, or null when no database is configured. */
  public async isolationAnomalies(): Promise<LevelResult[] | null> {
    return this.databaseUrl ? this.guarded(runIsolationAnomalies) : null;
  }

  public async executeAtomicTransfer(
    fromId: string,
    toId: string,
    amount: number,
    simulateCrashAtStep = 0
  ): Promise<{ success: boolean; rolledBack: boolean; balances: Record<string, number>; reason: string; mode: string }> {
    if (!Number.isFinite(amount) || amount <= 0) throw new Error('Amount must be finite and positive');
    if (fromId === toId) throw new Error('Sender and recipient must differ');
    if (this.databaseUrl) return this.guarded(pool => this.transferLive(pool, fromId, toId, amount, simulateCrashAtStep));

    // In-Memory Fallback
    const simResult = await this.inMemoryFallback.executeAtomicTransfer(fromId, toId, amount, simulateCrashAtStep);
    return {
      ...simResult,
      mode: 'IN_MEMORY_FALLBACK',
    };
  }

  private async transferLive(pool: pg.Pool, fromId: string, toId: string, amount: number, simulateCrashAtStep: number) {
    const client = await pool.connect();
    let committed = false;
    let discardConnection = false;
    try {
      await client.query('BEGIN');
      // Lock both accounts in stable order to avoid reciprocal-transfer deadlocks.
      const accounts = await client.query('SELECT id, balance FROM accounts WHERE id IN ($1, $2) ORDER BY id FOR UPDATE', [fromId, toId]);
      const from = accounts.rows.find(row => row.id === fromId);
      const to = accounts.rows.find(row => row.id === toId);
      if (!from || !to) throw new TransferRejectedError('Account not found');
      if (Number(from.balance) < amount) throw new TransferRejectedError('Insufficient funds');
      await client.query('UPDATE accounts SET balance = balance - $1, version = version + 1 WHERE id = $2', [amount, fromId]);
      if (simulateCrashAtStep === 1) throw new TransferRejectedError('Simulated crash after debit');
      await client.query('UPDATE accounts SET balance = balance + $1, version = version + 1 WHERE id = $2', [amount, toId]);
      if (simulateCrashAtStep === 2) throw new TransferRejectedError('Simulated crash after credit');
      const finalBalances = await client.query('SELECT id, balance FROM accounts WHERE id IN ($1, $2)', [fromId, toId]);
      await client.query('COMMIT');
      committed = true;
      return { success: true, rolledBack: false,
        balances: Object.fromEntries(finalBalances.rows.map(row => [row.id, Number(row.balance)])),
        reason: 'PostgreSQL ACID transaction committed with ordered row locks.', mode: 'LIVE_DATABASE' };
    } catch (err) {
      // Never execute a second transfer against unrelated in-memory data after a live failure.
      if (!committed) {
        try { await client.query('ROLLBACK'); }
        catch (rollbackError) {
          discardConnection = true;
          throw rollbackError;
        }
      }
      if (!(err instanceof TransferRejectedError)) throw err;
      return { success: false, rolledBack: !committed, balances: {},
        reason: `PostgreSQL transaction failed: ${err instanceof Error ? err.message : String(err)}`, mode: 'LIVE_DATABASE' };
    } finally {
      client.release(discardConnection);
    }
  }

  /** Pool usage, or null when no live pool exists. */
  public poolStats(): { active: number; idle: number; waiting: number } | null {
    if (!this.pool) return null;
    return { active: this.pool.totalCount - this.pool.idleCount, idle: this.pool.idleCount, waiting: this.pool.waitingCount };
  }

  public async healthCheck(): Promise<AdapterHealthStatus> {
    const endpoint = this.databaseUrl ? safeEndpoint(this.databaseUrl) : undefined;

    if (!this.databaseUrl) {
      return {
        service: 'PostgreSQL',
        mode: 'IN_MEMORY_FALLBACK',
        status: 'FALLBACK_READY',
        endpoint: 'in-memory://acid-simulator',
      };
    }

    const start = performance.now();
    try {
      if (!this.schemaReady) await this.initSchema();
      if (!this.schemaReady) throw new Error('PostgreSQL schema initialization is incomplete');
      await this.guarded(pool => pool.query('SELECT 1 FROM accounts LIMIT 1'));
      return {
        service: 'PostgreSQL',
        mode: 'LIVE_DATABASE',
        status: 'CONNECTED',
        endpoint,
        latencyMs: Math.round((performance.now() - start) * 100) / 100,
      };
    } catch {
      return {
        service: 'PostgreSQL',
        mode: 'LIVE_DATABASE',
        status: 'DISCONNECTED',
        endpoint,
        error: 'Configured service is unavailable',
      };
    }
  }

  public async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
    }
  }
}

// ========================================================
// 2. DUAL-MODE REDIS ADAPTER
// ========================================================
/** Waits longer after each failed attempt, up to 2 s, and at random so replicas do not all return at once. */
export function reconnectDelay(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(2000, 100 * 2 ** Math.min(attempt - 1, 10));
  return Math.round(ceiling / 2 + random() * ceiling / 2);
}

export class DualModeRedisAdapter {
  private client: Redis | null = null;
  private inMemoryFallback: RedisEngineSimulator;
  private redisUrl?: string;
  private connectionPromise: Promise<boolean> | null = null;
  private readonly blocking = new Set<Redis>();
  private closed = false;

  constructor(redisUrl?: string, { keyPrefix }: StorageSettings['redis'] = readStorageSettings().settings.redis) {
    this.redisUrl = redisUrl || process.env.REDIS_URL;
    this.inMemoryFallback = new RedisEngineSimulator();

    if (this.redisUrl) {
      try {
        this.client = new Redis(this.redisUrl, {
          keyPrefix,
          lazyConnect: true,
          connectTimeout: 2000,
          commandTimeout: 2000,
          // Reconnect in the background. Until then commands fail at once, and a command that was cut
          // off is rejected rather than sent again, because the server may already have run it.
          retryStrategy: reconnectDelay,
          maxRetriesPerRequest: 0,
          enableOfflineQueue: false,
        });
        // Callers see the failure on their own command; without a listener the client would log each retry.
        this.client.on('error', () => {});
        traceCommands(this.client);
      } catch {
        this.client = null;
      }
    }
  }

  public getMode(): 'LIVE_DATABASE' | 'IN_MEMORY_FALLBACK' {
    return this.redisUrl ? 'LIVE_DATABASE' : 'IN_MEMORY_FALLBACK';
  }

  /** Opens the connection if it was never opened. Returns false while a lost one is being restored. */
  public async connect(): Promise<boolean> {
    if (!this.client || this.closed) return false;
    if (this.client.status === 'ready') return true;
    if (this.connectionPromise) return this.connectionPromise;
    if (this.client.status !== 'wait') return false;
    this.connectionPromise = this.client.connect().then(() => true, () => false);
    try { return await this.connectionPromise; }
    finally { this.connectionPromise = null; }
  }

  /** Runs commands on the live server, for features with no in-memory equivalent here. Throws if it is unavailable. */
  public async live<T>(command: (client: Redis) => Promise<T>): Promise<T> {
    if (!this.client || !await this.connect()) throw new Error('Redis is configured but unavailable');
    return command(this.client);
  }

  /**
   * A separate connection for commands that wait on the server, such as `XREAD BLOCK`. On the shared
   * connection they would hold up every other command. It reconnects by itself and uses the same key
   * prefix. While it is down its commands reject, so a read loop has to pause and try again. The
   * adapter closes it at shutdown; call `disconnect()` to close it earlier.
   */
  public async openBlockingConnection(): Promise<Redis> {
    return this.live(async client => {
      const connection = client.duplicate({ commandTimeout: undefined });
      connection.on('error', () => {});
      connection.once('end', () => this.blocking.delete(connection));
      this.blocking.add(connection);
      try { await connection.connect(); }
      catch {
        connection.disconnect();
        throw new Error('Redis is configured but unavailable');
      }
      return connection;
    });
  }

  public async set(key: string, value: any, ttlSeconds?: number): Promise<void> {
    if (ttlSeconds !== undefined && (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0)) throw new Error('TTL must be a positive integer in seconds');
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new Error('Value must be JSON serializable');

    if (this.redisUrl) return this.live(async client => {
      if (ttlSeconds !== undefined) {
        await client.set(key, serialized, 'EX', ttlSeconds);
      } else {
        await client.set(key, serialized);
      }
      return;
    });

    this.inMemoryFallback.set(key, JSON.parse(serialized), ttlSeconds);
  }

  public async get(key: string): Promise<any> {
    if (this.redisUrl) return this.live(async client => {
      const raw = await client.get(key);
      if (raw === null) return null;
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    });

    return this.inMemoryFallback.get(key);
  }

  public async acquireDistributedLock(
    resourceKey: string,
    ttlMs = 5000
  ): Promise<{ acquired: boolean; lockToken?: string; expiresAt?: number; mode: string }> {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('Lock TTL must be positive');
    const lockKey = `lock:${resourceKey}`;
    const lockToken = crypto.randomUUID();

    if (this.redisUrl) return this.live(async client => {
      // Single-instance lock via SET NX PX
      const result = await client.set(lockKey, lockToken, 'PX', ttlMs, 'NX');
      if (result === 'OK') {
        return {
          acquired: true,
          lockToken,
          expiresAt: Date.now() + ttlMs,
          mode: 'LIVE_DATABASE',
        };
      }
      return { acquired: false, mode: 'LIVE_DATABASE' };
    });

    const sim = this.inMemoryFallback.acquireDistributedLock(resourceKey, ttlMs);
    return {
      ...sim,
      mode: 'IN_MEMORY_FALLBACK',
    };
  }

  public async releaseDistributedLock(resourceKey: string, lockToken: string): Promise<{ released: boolean; mode: string }> {
    const lockKey = `lock:${resourceKey}`;

    if (this.redisUrl) return this.live(async client => {
      // Atomic release via Lua script (check token before DEL)
      const luaScript = `
        if redis.call("get", KEYS[1]) == ARGV[1] then
          return redis.call("del", KEYS[1])
        else
          return 0
        end
      `;
      const res = await client.eval(luaScript, 1, lockKey, lockToken);
      return { released: res === 1, mode: 'LIVE_DATABASE' };
    });

    const simReleased = this.inMemoryFallback.releaseDistributedLock(resourceKey, lockToken);
    return { released: simReleased, mode: 'IN_MEMORY_FALLBACK' };
  }

  /** True when a Redis URL is configured, whether or not the server is reachable right now. */
  public isLive(): boolean {
    return this.client !== null;
  }

  /** Runs a Lua script atomically on the live server. There is no in-memory equivalent. */
  public async evalScript(script: string, keys: string[], args: Array<string | number>): Promise<unknown> {
    if (!this.redisUrl) throw new Error('Redis is not configured');
    return this.live(client => client.eval(script, keys.length, ...keys, ...args));
  }

  public async zadd(leaderboardKey: string, score: number, member: string): Promise<void> {
    if (this.redisUrl) return this.live(async client => {
      await client.zadd(leaderboardKey, score, member);
      return;
    });

    this.inMemoryFallback.zadd(leaderboardKey, score, member);
  }

  public async zrevrange(
    leaderboardKey: string,
    topN = 5
  ): Promise<Array<{ rank: number; member: string; score: number }>> {
    if (!Number.isInteger(topN) || topN < 0) throw new Error('topN must be a nonnegative integer');
    if (topN === 0) return [];
    if (this.redisUrl) return this.live(async client => {
      const raw = await client.zrevrange(leaderboardKey, 0, topN - 1, 'WITHSCORES');
      const results: Array<{ rank: number; member: string; score: number }> = [];
      for (let i = 0; i < raw.length; i += 2) {
        results.push({
          rank: i / 2 + 1,
          member: raw[i],
          score: parseFloat(raw[i + 1]),
        });
      }
      return results;
    });

    return this.inMemoryFallback.zrevrange(leaderboardKey, topN);
  }

  public async healthCheck(): Promise<AdapterHealthStatus> {
    if (!this.redisUrl) {
      return {
        service: 'Redis',
        mode: 'IN_MEMORY_FALLBACK',
        status: 'FALLBACK_READY',
        endpoint: 'in-memory://redis-simulator',
      };
    }

    const start = performance.now();
    try {
      await this.live(client => client.ping());
      return {
        service: 'Redis',
        mode: 'LIVE_DATABASE',
        status: 'CONNECTED',
        endpoint: safeEndpoint(this.redisUrl),
        latencyMs: Math.round((performance.now() - start) * 100) / 100,
      };
    } catch {
      return {
        service: 'Redis',
        mode: 'LIVE_DATABASE',
        status: 'DISCONNECTED',
        endpoint: safeEndpoint(this.redisUrl),
        error: 'Configured service is unavailable',
      };
    }
  }

  public async close(): Promise<void> {
    this.closed = true;
    for (const connection of [...this.blocking, ...(this.client ? [this.client] : [])]) connection.disconnect();
  }
}

// Global Singletons with environment awareness
export const globalPostgresAdapter = new DualModePostgresAdapter();
export const globalRedisAdapter = new DualModeRedisAdapter();
