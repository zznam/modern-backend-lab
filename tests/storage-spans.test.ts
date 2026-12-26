import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DualModePostgresAdapter, DualModeRedisAdapter } from '../src/02-api-security-db/adapters/dual-mode-adapters.js';
import { loadRuntimeConfig } from '../src/platform/config.js';
import { SpanKind, SpanStatus, type SpanRecord } from '../src/platform/otlp-exporter.js';
import { describeSql, MAX_CHILDREN, withActiveSpan, type ActiveSpan } from '../src/platform/storage-spans.js';

const DATABASE = process.env.TEST_DATABASE_URL;
const REDIS = process.env.TEST_REDIS_URL;
const settings = { connectTimeoutMs: 5000, statementTimeoutMs: 5000, poolMax: 1 };
const span = (spanId: string): ActiveSpan => ({ traceId: 'a'.repeat(32), spanId, children: [] });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('the name of a statement', () => {
  it.each([
    ['BEGIN', 'BEGIN', undefined],
    ['SELECT id, balance FROM accounts WHERE id IN ($1, $2) ORDER BY id FOR UPDATE', 'SELECT', 'accounts'],
    ["SELECT 'from secrets' AS note, id FROM accounts", 'SELECT', 'accounts'],
    ["SELECT 'it''s from bob'", 'SELECT', undefined],
    ['SELECT pg_sleep(1)', 'SELECT', undefined],
    ['SELECT extract(epoch FROM now()) FROM orders', 'SELECT', 'orders'],
    ["INSERT INTO outbox (topic) VALUES ('into alice')", 'INSERT', 'outbox'],
    ['UPDATE public.orders SET status = $1', 'UPDATE', 'public.orders'],
    ['DELETE FROM outbox WHERE id IN (SELECT id FROM other)', 'DELETE', 'outbox'],
    ['INSERT INTO outbox(topic) VALUES ($1)', 'INSERT', 'outbox'],
    ['SELECT n FROM generate_series(1, 3) AS n', 'SELECT', undefined],
    ['CREATE TABLE IF NOT EXISTS lab_x (id text)', 'CREATE', 'lab_x'],
    ['TRUNCATE lab_x', 'TRUNCATE', 'lab_x'],
    ['TRUNCATE isolation_lab_ddd2027e2c9fa8c8', 'TRUNCATE', 'isolation_lab'],
    ['  /* from alice */ select 1 -- from bob', 'SELECT', undefined],
    ["SET lock_timeout = '1s'", 'SET', undefined],
    ['', 'UNKNOWN', undefined],
  ])('%s', (sql, operation, table) => { expect(describeSql(sql)).toEqual({ operation, table }); });
});

describe.skipIf(!DATABASE || !REDIS)('spans of live storage calls', () => {
  it('gives each statement the span that asked for it, even when requests share one connection', async () => {
    const postgres = new DualModePostgresAdapter(DATABASE, settings);
    try {
      const parents = Array.from({ length: 6 }, (_, index) => span(`parent${index}`));
      await Promise.all(parents.map((parent, index) => withActiveSpan(parent, () => postgres.query(`SELECT ${index} AS n, pg_sleep(0.02)`))));
      await Promise.all(parents.map((parent, index) => withActiveSpan(parent, () => postgres.transaction(async client => { await client.query(`SELECT ${index}`); }))));
      for (const { spanId, children } of parents) {
        expect(children.map(child => child.name)).toEqual(['SELECT', 'BEGIN', 'SELECT', 'COMMIT']);
        expect(new Set(children.map(child => child.parentSpanId))).toEqual(new Set([spanId]));
      }
    } finally { await postgres.close(); }
  });

  it('records the code of a failure without its message, and nothing outside a trace', async () => {
    const postgres = new DualModePostgresAdapter(DATABASE, settings);
    const redis = new DualModeRedisAdapter(REDIS);
    const parent = span('parent');
    try {
      await postgres.query('SELECT 1');
      await withActiveSpan(parent, async () => {
        await expect(postgres.query("SELECT 'alice'::int")).rejects.toThrow('alice');
        await redis.set('customer:alice', { name: 'alice' }, 5);
        await redis.live(client => client.pipeline().get('customer:alice').del('customer:alice').exec());
        await expect(redis.live(client => client.call('lpush', 'a'))).rejects.toThrow();
      });
      await vi.waitFor(() => expect(parent.children.map(child => child.name)).toEqual(['SELECT', 'SET', 'GET', 'DEL', 'LPUSH']));
      expect(parent.children[0]).toMatchObject({ status: SpanStatus.ERROR, attributes: { 'db.system.name': 'postgresql', 'error.type': '22P02' } });
      expect(parent.children[1]).toMatchObject({ kind: SpanKind.CLIENT, status: SpanStatus.UNSET, attributes: { 'db.system.name': 'redis', 'db.operation.name': 'SET' } });
      expect(parent.children[4]).toMatchObject({ status: SpanStatus.ERROR, attributes: { 'error.type': 'ReplyError' } });
      expect(parent.children.every(child => child.endTimeUnixNano >= child.startTimeUnixNano)).toBe(true);
      expect(JSON.stringify(parent.children, (_, value) => typeof value === 'bigint' ? String(value) : value as unknown)).not.toMatch(/alice|customer/);
      // The connection is still usable, and a long lab cannot fill the queue.
      await withActiveSpan(parent, async () => { for (let i = 0; i < MAX_CHILDREN + 20; i++) await postgres.query('SELECT 1'); });
      expect(parent.children).toHaveLength(MAX_CHILDREN);
    } finally { await postgres.close(); await redis.close(); }
  });

  it('exports the request, the experiment and its SQL as one tree, without account names', async () => {
    const spans: SpanRecord[] = [];
    // The labs share one adapter, which reads its address when it is first loaded.
    vi.stubEnv('DATABASE_URL', DATABASE);
    vi.resetModules();
    const { createApp } = await import('../src/app-factory.js');
    const { OtlpTraceExporter } = await import('../src/platform/otlp-exporter.js');
    const { globalPostgresAdapter } = await import('../src/02-api-security-db/adapters/dual-mode-adapters.js');
    await globalPostgresAdapter.initSchema();
    vi.spyOn(OtlpTraceExporter.prototype, 'record').mockImplementation(record => { spans.push(record); });
    const app = createApp(loadRuntimeConfig({ NODE_ENV: 'test', DATABASE_URL: DATABASE, OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' }));
    const server = createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/experiments/run`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ experimentId: 'acid-transactions' }),
      });
      expect(response.status).toBe(200);
      const { data } = await response.json() as { data: object };
      expect(JSON.stringify(data)).toContain('LIVE_DATABASE');
      await vi.waitFor(() => expect(spans.some(item => item.kind === SpanKind.SERVER)).toBe(true));
      const request = spans.find(item => item.kind === SpanKind.SERVER)!;
      const experiment = spans.find(item => item.name === 'experiment acid-transactions')!;
      const statements = spans.filter(item => item.kind === SpanKind.CLIENT);
      expect(experiment.parentSpanId).toBe(request.spanId);
      expect(statements.map(item => item.name)).toEqual(expect.arrayContaining(['BEGIN', 'SELECT accounts', 'UPDATE accounts', 'COMMIT']));
      expect(new Set(statements.map(item => item.parentSpanId))).toEqual(new Set([experiment.spanId]));
      expect(new Set(spans.map(item => item.traceId))).toEqual(new Set([request.traceId]));
      const attributes = JSON.stringify(spans.map(item => [item.name, item.attributes]));
      expect(attributes).not.toMatch(/acc_|alice|bob/i);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await app.shutdownCoordinator.triggerShutdown('MANUAL');
    }
  });
});
