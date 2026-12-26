import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { DualModePostgresAdapter, DualModeRedisAdapter, reconnectDelay } from '../src/02-api-security-db/adapters/dual-mode-adapters.js';
import { CircuitBreaker } from '../src/04-devops-reliability/resilience/circuit-breaker.js';
import { ConfigError, loadRuntimeConfig } from '../src/platform/config.js';
import { isDatabaseUnavailable } from '../src/storage/postgres-errors.js';
import { readStorageSettings } from '../src/storage/settings.js';
import { startTcpProxy } from './support/tcp-proxy.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const elapsed = async (work: () => Promise<unknown>) => { const start = performance.now(); await work(); return performance.now() - start; };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('storage settings', () => {
  it('reads the pool limits and key prefix', () => {
    expect(readStorageSettings({}).settings).toEqual({ postgres: { poolMax: 10, connectTimeoutMs: 3000, statementTimeoutMs: 3000 }, redis: { keyPrefix: '' } });
    expect(loadRuntimeConfig({ PG_POOL_MAX: '25', PG_CONNECT_TIMEOUT_MS: '500', PG_STATEMENT_TIMEOUT_MS: '9000', REDIS_KEY_PREFIX: 'staging:' }).storage)
      .toEqual({ postgres: { poolMax: 25, connectTimeoutMs: 500, statementTimeoutMs: 9000 }, redis: { keyPrefix: 'staging:' } });
  });

  it('reports every bad value at startup, together with other settings', () => {
    let problems: string[] = [];
    try { loadRuntimeConfig({ PORT: 'x', PG_POOL_MAX: '1', PG_CONNECT_TIMEOUT_MS: '-5', PG_STATEMENT_TIMEOUT_MS: '3s', REDIS_KEY_PREFIX: 'a b' }); }
    catch (error) { problems = (error as ConfigError).problems; }
    for (const name of ['PORT', 'PG_POOL_MAX', 'PG_CONNECT_TIMEOUT_MS', 'PG_STATEMENT_TIMEOUT_MS', 'REDIS_KEY_PREFIX']) expect(problems.join('\n')).toContain(name);
    expect(problems).toHaveLength(5);
  });
});

describe('telling an unreachable database from a rejected statement', () => {
  const failure = (message: string, code?: string) => Object.assign(new Error(message), code ? { code } : {});
  it.each([
    [failure('connect ECONNREFUSED', 'ECONNREFUSED')], [failure('getaddrinfo', 'ENOTFOUND')], [failure('terminating connection', '57P01')],
    [failure('starting up', '57P03')], [failure('too many clients', '53300')], [failure('connection failure', '08006')],
    [failure('Connection terminated due to connection timeout')], [failure('Connection terminated unexpectedly')], [failure('Query read timeout')], [failure('timeout expired')],
  ])('counts %s', error => expect(isDatabaseUnavailable(error)).toBe(true));
  it.each([
    [failure('no such table', '42P01')], [failure('duplicate key', '23505')], [failure('serialization failure', '40001')], [failure('statement timeout', '57014')],
    [failure('timeout exceeded when trying to connect')], [failure('Account not found')], ['a string'],
  ])('does not count %s', error => expect(isDatabaseUnavailable(error)).toBe(false));

  it('keeps the breaker closed through errors that do not count', async () => {
    const breaker = new CircuitBreaker(2, 1000, 1, isDatabaseUnavailable);
    const fail = (error: Error) => breaker.execute(() => Promise.reject(error)).catch(() => {});
    const refused = failure('refused', 'ECONNREFUSED');
    for (const error of [refused, failure('duplicate key', '23505'), refused]) await fail(error);
    expect(breaker.getState()).toBe('CLOSED');
    await fail(refused);
    expect(breaker.getState()).toBe('OPEN');
  });
});

it('waits longer between attempts to reconnect, up to two seconds', () => {
  expect([1, 2, 3, 5, 6, 500].map(attempt => reconnectDelay(attempt, () => 1))).toEqual([100, 200, 400, 1600, 2000, 2000]);
  expect([1, 500].map(attempt => reconnectDelay(attempt, () => 0))).toEqual([50, 1000]);
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('a PostgreSQL outage', () => {
  it('fails at once while the database is frozen, then recovers without a restart', async () => {
    const proxy = await startTcpProxy(process.env.TEST_DATABASE_URL!, 5432);
    cleanups.push(() => proxy.close());
    const db = new DualModePostgresAdapter(proxy.url, { poolMax: 4, connectTimeoutMs: 800, statementTimeoutMs: 1000 });
    cleanups.push(() => db.close());
    await db.query('SELECT 1');
    proxy.set('freeze');
    const attempt = () => expect(db.query('SELECT 1')).rejects.toThrow();
    // The first one may only find that its idle connection was cut.
    for (let index = 0; index < 4; index++) await attempt();
    for (let index = 0; index < 5; index++) expect(await elapsed(attempt)).toBeLessThan(10);
    await expect(db.executeAtomicTransfer('acc_alice', 'acc_bob', 1)).rejects.toThrow('PostgreSQL is configured but unavailable');
    expect((await db.healthCheck()).status).toBe('DISCONNECTED');
    proxy.set('forward');
    await expect.poll(async () => (await db.healthCheck()).status, { timeout: 5000 }).toBe('CONNECTED');
    expect((await db.query('SELECT 7 AS n')).rows).toEqual([{ n: 7 }]);
  });

  it('reports a full pool as unavailable without opening the breaker', async () => {
    const db = new DualModePostgresAdapter(process.env.TEST_DATABASE_URL, { poolMax: 2, connectTimeoutMs: 1000, statementTimeoutMs: 8000 });
    cleanups.push(() => db.close());
    // The limit also covers opening these two connections, which can take a while on a busy machine.
    const busy = [db.query('SELECT pg_sleep(3)'), db.query('SELECT pg_sleep(3)')];
    await Promise.all(Array.from({ length: 5 }, () => expect(db.query('SELECT 1')).rejects.toThrow('PostgreSQL is configured but unavailable')));
    await Promise.all(busy);
    expect((await db.query('SELECT 1 AS n')).rows).toEqual([{ n: 1 }]);
  });

  it('cancels a slow statement on the server and keeps serving', async () => {
    const db = new DualModePostgresAdapter(process.env.TEST_DATABASE_URL, { poolMax: 2, connectTimeoutMs: 2000, statementTimeoutMs: 100 });
    cleanups.push(() => db.close());
    for (let index = 0; index < 4; index++) await expect(db.query('SELECT pg_sleep(2)')).rejects.toMatchObject({ code: '57014' });
    expect((await db.query('SELECT 1 AS n')).rows).toEqual([{ n: 1 }]);
  });
});

describe.skipIf(!process.env.TEST_REDIS_URL)('a Redis outage', () => {
  const connect = async () => {
    const proxy = await startTcpProxy(process.env.TEST_REDIS_URL!, 6379);
    cleanups.push(() => proxy.close());
    const prefix = `connections:${randomUUID()}:`;
    const redis = new DualModeRedisAdapter(proxy.url, { keyPrefix: prefix });
    cleanups.push(() => redis.close());
    return { proxy, redis, prefix };
  };

  it('reconnects by itself, without any command asking for it', async () => {
    const { proxy, redis } = await connect();
    await redis.set('before', 1, 30);
    proxy.set('refuse');
    await expect.poll(proxy.connections).toBe(0);
    expect(await elapsed(() => expect(redis.get('before')).rejects.toThrow('unavailable'))).toBeLessThan(50);
    await sleep(500);
    proxy.set('forward');
    // Nothing touches the adapter here: the proxy sees the new connection arrive.
    await expect.poll(proxy.connections, { timeout: 5000 }).toBeGreaterThan(0);
    await expect.poll(() => redis.get('before').catch(() => null), { timeout: 2000 }).toBe(1);
  });

  it('connects in the background when Redis was down at startup', async () => {
    const { proxy, redis } = await connect();
    proxy.set('refuse');
    expect(await redis.connect()).toBe(false);
    proxy.set('forward');
    await expect.poll(proxy.connections, { timeout: 5000 }).toBeGreaterThan(0);
    await expect.poll(async () => (await redis.healthCheck()).status).toBe('CONNECTED');
  });

  it('does not send a cut-off command again after reconnecting', async () => {
    const { proxy, redis } = await connect();
    // Counts first, then keeps the server busy for a while. Its clock stands still inside a script.
    const slowIncrement = "redis.call('INCR', KEYS[1]) local n = 0 for i = 1, 30000000 do n = n + i % 7 end return n";
    await redis.connect();
    const cut = expect(redis.evalScript(slowIncrement, ['count'], [])).rejects.toThrow();
    await sleep(100);
    proxy.set('forward');
    await cut;
    await expect.poll(async () => (await redis.healthCheck()).status, { timeout: 5000 }).toBe('CONNECTED');
    expect(await redis.get('count')).toBe(1);
  });

  it('keeps commands fast while another connection waits on a stream', async () => {
    const { proxy, redis, prefix } = await connect();
    const reader = await redis.openBlockingConnection();
    const waiting = reader.xread('BLOCK', 2500, 'STREAMS', 'events', '$');
    await sleep(50);
    expect(await elapsed(() => redis.get('anything'))).toBeLessThan(500);
    // Longer than the two-second limit for ordinary commands.
    expect(await waiting).toBeNull();
    const next = reader.xread('BLOCK', 5000, 'STREAMS', 'events', '$');
    await sleep(50);
    await redis.evalScript("return redis.call('XADD', KEYS[1], '*', 'n', '1')", ['events'], []);
    expect((await next)?.[0]?.[0]).toBe(`${prefix}events`);

    const last = expect(reader.xread('BLOCK', 0, 'STREAMS', 'events', '$')).rejects.toThrow();
    await sleep(50);
    await redis.close();
    await last;
    await expect.poll(proxy.connections).toBe(0);
    await expect(redis.get('anything')).rejects.toThrow('unavailable');
    await sleep(300);
    expect(proxy.connections()).toBe(0);
  });

  it('keeps two environments apart on one server', async () => {
    const [a, b] = ['a:', 'b:'].map(name => new DualModeRedisAdapter(process.env.TEST_REDIS_URL, { keyPrefix: `connections:${randomUUID()}:${name}` }));
    cleanups.push(() => a.close(), () => b.close());
    await a.set('key', 'from a', 30);
    expect(await b.get('key')).toBeNull();
    expect((await a.acquireDistributedLock('job')).acquired).toBe(true);
    expect((await b.acquireDistributedLock('job')).acquired).toBe(true);
    expect(await a.evalScript("return redis.call('GET', KEYS[1])", ['key'], [])).toBe('"from a"');
  });

  it('stops retrying after it is closed during an outage', async () => {
    const { proxy, redis } = await connect();
    await redis.connect();
    proxy.set('refuse');
    await sleep(100);
    await redis.close();
    proxy.set('forward');
    await sleep(2300);
    expect(proxy.connections()).toBe(0);
  });
});
