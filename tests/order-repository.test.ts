import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DualModePostgresAdapter } from '../src/02-api-security-db/adapters/dual-mode-adapters.js';
import { StorageFullError } from '../src/02-api-security-db/rest-standards/idempotency.js';
import { OrderDatabase, orderStatuses, orderTag } from '../src/02-api-security-db/rest-standards/rest-controller.js';
import { createApp } from '../src/app-factory.js';
import { loadRuntimeConfig } from '../src/platform/config.js';
import type { OrderRepository } from '../src/storage/order-repository.js';
import { PostgresOrderRepository } from '../src/storage/postgres-orders.js';
import { createSchema } from './support/schema.js';
import { startTcpProxy } from './support/tcp-proxy.js';

type Schema = Awaited<ReturnType<typeof createSchema>>;
const live = !process.env.TEST_DATABASE_URL;
const mia = { customerName: '  Mia Nguyễn  ', amount: 0.29 };

const stores: Array<{ name: string; skip: boolean; open(maxStored: number): Promise<{ orders: OrderRepository; close(): Promise<unknown> }> }> = [
  { name: 'in memory', skip: false, open: async maxStored => ({ orders: new OrderDatabase(undefined, maxStored), close: async () => {} }) },
  {
    name: 'in PostgreSQL', skip: live, open: async maxStored => {
      const schema = await createSchema('orders');
      const db = new DualModePostgresAdapter(schema.url);
      await db.initSchema();
      return { orders: new PostgresOrderRepository(db, { maxStored, keyTtlHours: 24 }), close: async () => { await db.close(); await schema.drop(); } };
    },
  },
];

describe.each(stores)('orders $name', ({ skip, open }) => {
  describe.skipIf(skip)('contract', () => {
    let orders: OrderRepository;
    let close: () => Promise<unknown>;
    beforeAll(async () => { ({ orders, close } = await open(50_000)); });
    afterAll(() => close?.());

    it('starts with the same 10,000 examples', async () => {
      expect(await orders.count()).toBe(10_000);
      const { createdAt, ...first } = (await orders.getById('ord_000001'))!;
      expect(first).toEqual({ id: 'ord_000001', orderNumber: 1, customerName: 'Customer 1', currency: 'USD', amountMinor: 1150, amount: 11.5, status: 'PROCESSING' });
      expect(new Date(createdAt).toISOString()).toBe(createdAt);
      expect(await orders.getById('ord_000500')).toMatchObject({ amountMinor: 1000, status: 'PENDING' });
    });

    it('pages by offset', async () => {
      const page = await orders.getWithOffsetPagination(9_998, 5);
      expect(page.data.map(order => order.orderNumber)).toEqual([9_999, 10_000]);
      expect(page.pagination).toEqual({ offset: 9_998, limit: 5, total: 10_000, hasMore: false });
      expect((await orders.getWithOffsetPagination(0, 2, 'COMPLETED'))).toMatchObject({ data: [{ orderNumber: 2 }, { orderNumber: 6 }], pagination: { total: 2_500, hasMore: true } });
      expect((await orders.getWithOffsetPagination(Number.MAX_SAFE_INTEGER, 1)).data).toEqual([]);
    });

    it('walks a status by cursor without repeats or gaps', async () => {
      const numbers: number[] = [];
      let cursor: string | null = null;
      do {
        const { data, pagination }: Awaited<ReturnType<OrderRepository['getWithCursorPagination']>> = await orders.getWithCursorPagination(cursor, 100, 'COMPLETED');
        numbers.push(...data.map(order => order.orderNumber));
        cursor = pagination.nextCursor;
        expect(pagination.hasMore).toBe(cursor !== null);
      } while (cursor);
      expect(numbers).toEqual(Array.from({ length: 2_500 }, (_, index) => 4 * index + 2));
    });

    it('accepts cursors for rows that are filtered out or do not exist', async () => {
      const after = async (id: string) => (await orders.getWithCursorPagination(Buffer.from(id).toString('base64'), 1, 'COMPLETED')).data[0]?.orderNumber;
      expect([await after('ord_3'), await after('ord_999999999999999999999999')]).toEqual([6, undefined]);
      await expect((async () => orders.getWithCursorPagination('bm9wZQ==', 1))()).rejects.toThrow('Invalid cursor');
    });

    it.each([[0, 0], [101, 0], [1.5, 0], [1, -1]])('rejects limit %s with offset %s', async (limit, offset) => {
      await expect((async () => orders.getWithOffsetPagination(offset, limit))()).rejects.toThrow(RangeError);
    });

    it('creates an order that every read then returns, with the same ETag', async () => {
      const { order, statusCode, idempotentReplay } = await orders.createOrder(mia);
      expect({ statusCode, idempotentReplay }).toEqual({ statusCode: 201, idempotentReplay: false });
      expect(order).toMatchObject({ customerName: 'Mia Nguyễn', currency: 'USD', amountMinor: 29, amount: 0.29, status: 'PENDING' });
      const read = await orders.getById(order.id);
      expect(orderTag(read!)).toBe(orderTag(order));
      const before = Buffer.from(`ord_${order.orderNumber - 1}`).toString('base64');
      expect((await orders.getWithCursorPagination(before, 5, 'PENDING')).data).toEqual([order]);
    });

    it('keeps every currency scale and the largest amount exact', async () => {
      for (const price of [{ amountMinor: 999_999_999_999_999, currency: 'KWD' }, { amount: 1500, currency: 'JPY' }, { amount: 1.005, currency: 'KWD' }]) {
        const { order } = await orders.createOrder({ customerName: 'A', ...price });
        expect(await orders.getById(order.id)).toEqual(order);
        expect(order).toMatchObject(price);
      }
    });

    it.each([[{ customerName: ' ', amount: 1 }], [{ customerName: 'a\0b', amount: 1 }], [{ customerName: 'A' }], [{ customerName: 'A', amount: 0.001 }]])('rejects %j without storing it', async payload => {
      const before = await orders.count();
      await expect((async () => orders.createOrder(payload, 'invalid'))()).rejects.toThrow(/^422 /);
      expect(await orders.count()).toBe(before);
    });

    it('returns the first order again for the same key, even after its status changed', async () => {
      const keys = await orders.keyCount();
      const first = await orders.createOrder(mia, 'replay');
      expect((await orders.changeStatus(first.order.id, 'PROCESSING', orderTag(first.order))).kind).toBe('updated');
      // The same order written in minor units is the same request.
      const again = await orders.createOrder({ currency: 'USD', amountMinor: 29, customerName: 'Mia Nguyễn' }, 'replay');
      expect(again).toEqual({ ...first, idempotentReplay: true });
      expect(orderTag(again.order)).toBe(orderTag(first.order));
      await expect((async () => orders.createOrder({ ...mia, amount: 1 }, 'replay'))()).rejects.toThrow(/^422 .*different request payload/);
      expect(await orders.keyCount()).toBe(keys + 1);
    });

    it('allows exactly the documented status changes', async () => {
      const allowed = ['PENDING-PROCESSING', 'PENDING-CANCELLED', 'PROCESSING-COMPLETED', 'PROCESSING-CANCELLED'];
      for (const [i, from] of orderStatuses.entries()) for (const [j, to] of orderStatuses.entries()) {
        const order = (await orders.getById(`ord_${String(400 + 4 * j + i).padStart(6, '0')}`))!;
        expect(order.status).toBe(from);
        const result = await orders.changeStatus(order.id, to, orderTag(order));
        const ok = allowed.includes(`${from}-${to}`);
        expect(result).toEqual(ok ? { kind: 'updated', order: { ...order, status: to } } : { kind: 'forbidden' });
        expect((await orders.getById(order.id))?.status).toBe(ok ? to : from);
      }
    });

    it('needs the current ETag, and lets one of two writers win', async () => {
      const { order } = await orders.createOrder(mia);
      expect([await orders.changeStatus('ord_999999', 'CANCELLED', '"x"'), await orders.changeStatus(order.id, 'CANCELLED', undefined), await orders.changeStatus(order.id, 'CANCELLED', '"x"')].map(result => result.kind))
        .toEqual(['missing', 'required', 'stale']);
      const tag = `"other", ${orderTag(order)}`;
      expect((await orders.changeStatus(order.id, 'PROCESSING', tag)).kind).toBe('updated');
      // One pair may happen to run one after the other, so race many.
      await Promise.all(Array.from({ length: 40 }, async (_, index) => {
        const raced = (await orders.getById(`ord_${String(1000 + 4 * index).padStart(6, '0')}`))!;
        const results = await Promise.all((['PROCESSING', 'CANCELLED'] as const).map(async status => orders.changeStatus(raced.id, status, orderTag(raced))));
        expect(results.map(result => result.kind).sort()).toEqual(['stale', 'updated']);
        expect(results).toContainEqual({ kind: 'updated', order: await orders.getById(raced.id) });
      }));
    });

    it('does not find an ID in another form', async () => {
      expect([await orders.getById('ord_1'), await orders.getById('ord_0000001'), await orders.getById('ord_999999999999')]).toEqual([undefined, undefined, undefined]);
    });
  });

  it.skipIf(skip)('stops exactly at the limit, and still replays known keys', async () => {
    const { orders, close } = await open(10_003);
    try {
      const first = await orders.createOrder(mia, 'known');
      const results = await Promise.allSettled(Array.from({ length: 10 }, async (_, index) => orders.createOrder(mia, index % 2 ? `key-${index}` : undefined)));
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(2);
      for (const result of results) if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(StorageFullError);
      expect(await orders.count()).toBe(10_003);
      expect(await orders.createOrder(mia, 'known')).toEqual({ ...first, idempotentReplay: true });
      // A key that was refused is free again: it holds no reservation.
      expect(await orders.keyCount()).toBeLessThanOrEqual(3);
    } finally { await close(); }
  });
});

describe.skipIf(live)('orders shared by two app instances', () => {
  let schema: Schema;
  let proxy: Awaited<ReturnType<typeof startTcpProxy>>;
  const instances: Array<{ url: string; db: DualModePostgresAdapter; stop(): Promise<void> }> = [];
  const start = async (databaseUrl: string, keyWaitMs?: number) => {
    const db = new DualModePostgresAdapter(databaseUrl, { poolMax: 10, connectTimeoutMs: 2000, statementTimeoutMs: 8000 });
    await db.initSchema();
    const app = createApp(loadRuntimeConfig({ NODE_ENV: 'test', IDEMPOTENCY_TTL_HOURS: '2' }), {
      postgres: db,
      // Without this the app builds its own store, with the default wait of one second.
      ...(keyWaitMs && { orders: new PostgresOrderRepository(db, { maxStored: 50_000, keyTtlHours: 2, keyWaitMs }) }),
    });
    const server = createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { db, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, async stop() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await app.shutdownCoordinator.triggerShutdown('MANUAL');
      await db.close();
    } };
  };
  beforeAll(async () => {
    schema = await createSchema('orders_http');
    const parsed = new URL(schema.url);
    proxy = await startTcpProxy(schema.url, 5432);
    // startTcpProxy keeps the query, and with it the schema.
    expect(new URL(proxy.url).searchParams.get('options')).toBe(parsed.searchParams.get('options'));
    // Two patient instances, so a slow machine does not turn a wait into a 409, and one with the defaults.
    instances.push(await start(schema.url, 7000), await start(proxy.url, 7000), await start(schema.url));
  });
  afterAll(async () => { for (const instance of instances) await instance.stop(); await proxy?.close(); await schema?.drop(); });
  const create = (instance: number, key?: string, body: object = { customerName: 'Mia', amount: 5 }) => fetch(`${instances[instance].url}/api/v1/orders`, {
    method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(key && { 'idempotency-key': key }) },
  });
  const stored = async (name: string) => Number((await schema.admin.query('SELECT count(*) AS n FROM orders WHERE customer_name = $1', [name])).rows[0].n);

  it('creates one order from 20 simultaneous requests with one key', async () => {
    const responses = await Promise.all(Array.from({ length: 20 }, (_, index) => create(index % 2, 'burst', { customerName: 'Burst', amount: 5 })));
    const bodies = await Promise.all(responses.map(response => response.json() as Promise<{ id: string }>));
    expect(responses.map(response => response.status)).toEqual(Array(20).fill(201));
    expect(new Set(bodies.map(body => JSON.stringify(body))).size).toBe(1);
    expect(responses.filter(response => response.headers.get('x-cache') === 'IDEMPOTENT-HIT')).toHaveLength(19);
    expect(await stored('Burst')).toBe(1);
    const read = await fetch(`${instances[1].url}/api/v1/orders/${bodies[0].id}`);
    expect(read.headers.get('etag')).toBe(responses[0].headers.get('etag'));
  });

  it('answers 409 when the first request takes too long, and replays it afterwards', async () => {
    const holder = await schema.admin.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE orders IN SHARE ROW EXCLUSIVE MODE');
      const slow = create(0, 'slow', { customerName: 'Slow', amount: 5 });
      await expect.poll(async () => (await schema.admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'INSERT INTO orders%' AND state = 'active'")).rows[0].n).toBeGreaterThan(0);
      await holder.query("SELECT pg_sleep(0.2)");
      const duplicate = create(1, 'slow', { customerName: 'Slow', amount: 5 });
      await holder.query("SELECT pg_sleep(0.3)");
      await holder.query('COMMIT');
      expect([(await slow).status, (await duplicate).status]).toEqual([201, 201]);
    } finally { holder.release(); }
    expect(await stored('Slow')).toBe(1);

    await schema.admin.query("INSERT INTO order_idempotency_keys VALUES ('held', 'x', NULL, now() - interval '1 hour')");
    const other = await schema.admin.connect();
    try {
      await other.query('BEGIN');
      await other.query("SELECT 1 FROM order_idempotency_keys WHERE key = 'held' FOR UPDATE");
      const response = await create(2, 'held');
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: expect.stringContaining('already currently processing') });
    } finally { await other.query('ROLLBACK'); other.release(); }
  });

  it('leaves neither the key nor the order when the connection dies before the commit', async () => {
    await schema.admin.query(`
      CREATE FUNCTION stall() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(5); RETURN NEW; END $$;
      CREATE TRIGGER stall AFTER INSERT ON orders FOR EACH ROW WHEN (NEW.customer_name = 'Crash') EXECUTE FUNCTION stall()`);
    const doomed = create(0, 'crash', { customerName: 'Crash', amount: 5 });
    const terminate = async () => (await schema.admin.query("SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity WHERE query LIKE 'INSERT INTO orders%' AND wait_event = 'PgSleep'")).rows[0].n;
    await expect.poll(terminate).toBe(1);
    expect((await doomed).status).toBe(503);
    expect(await stored('Crash')).toBe(0);
    expect((await schema.admin.query("SELECT 1 FROM order_idempotency_keys WHERE key = 'crash'")).rowCount).toBe(0);
    await schema.admin.query('DROP TRIGGER stall ON orders');
    const retry = await create(1, 'crash', { customerName: 'Crash', amount: 5 });
    expect([retry.status, retry.headers.get('x-cache')]).toEqual([201, null]);
  });

  it('forgets a key after its lifetime, and removes expired ones', async () => {
    expect((await create(2, 'ttl')).status).toBe(201);
    const { rows } = await schema.admin.query("SELECT extract(epoch FROM expires_at - now()) / 3600 AS hours FROM order_idempotency_keys WHERE key = 'ttl'");
    expect(Number(rows[0].hours)).toBeCloseTo(2, 1);
    await schema.admin.query("UPDATE order_idempotency_keys SET expires_at = now() - interval '1 second' WHERE key IN ('ttl', 'burst')");
    const again = await create(1, 'ttl', { customerName: 'Someone else', amount: 9 });
    expect([again.status, again.headers.get('x-cache')]).toEqual([201, null]);
    expect((await schema.admin.query("SELECT 1 FROM order_idempotency_keys WHERE key = 'burst'")).rowCount).toBe(0);
  });

  it('answers 503 while the database is unreachable, still serves metrics, and recovers', async () => {
    proxy.set('refuse');
    try {
      const response = await fetch(`${instances[1].url}/api/v1/orders`, { headers: { accept: 'application/problem+json' } });
      expect([response.status, response.headers.get('retry-after')]).toEqual([503, '1']);
      expect(await response.json()).toMatchObject({ type: '/problems/dependency-unavailable' });
      expect((await create(1, 'outage')).status).toBe(503);
      const metrics = await (await fetch(`${instances[1].url}/metrics`)).text();
      expect(metrics).toMatch(/^orders_stored nan$/im);
      expect(metrics).toContain('http_requests_total');
    } finally { proxy.set('forward'); }
    await expect.poll(async () => (await create(1, 'outage')).status, { timeout: 5000 }).toBe(201);
    expect(await (await fetch(`${instances[1].url}/metrics`)).text()).toMatch(/^orders_stored 1\d{4}$/m);
  });

  it('reads filtered cursor pages over 100,000 rows through an index', async () => {
    await schema.admin.query("INSERT INTO orders (customer_name, currency, amount_minor, status, created_at) SELECT 'Bulk', 'USD', 1, CASE WHEN i % 10000 = 0 THEN 'CANCELLED' ELSE 'PENDING' END, now() FROM generate_series(1, 100000) AS i");
    await schema.admin.query('ANALYZE orders');
    const plan = async (status: string) => {
      const { text, values } = PostgresOrderRepository.cursorQuery(50_000, 11, status);
      const { Plan } = (await schema.admin.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, values)).rows[0]['QUERY PLAN'][0];
      return { nodes: [Plan['Node Type'], Plan.Plans[0]['Node Type']], index: Plan.Plans[0]['Index Name'], blocks: Plan['Shared Hit Blocks'] + Plan['Shared Read Blocks'] };
    };
    // For a common status the primary key is as good, so the planner may use either index.
    const common = await plan('PENDING');
    expect(common.nodes).toEqual(['Limit', 'Index Scan']);
    expect(common.blocks).toBeLessThan(30);
    // For a rare one the primary key would mean reading tens of thousands of rows.
    const rare = await plan('CANCELLED');
    expect(rare).toMatchObject({ nodes: ['Limit', 'Index Scan'], index: 'orders_status_order_number' });
    expect(rare.blocks).toBeLessThan(30);
  });
});
