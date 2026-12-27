import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DualModePostgresAdapter, DualModeRedisAdapter } from '../src/02-api-security-db/adapters/dual-mode-adapters.js';
import { orderTag } from '../src/02-api-security-db/rest-standards/rest-controller.js';
import { createApp } from '../src/app-factory.js';
import { loadRuntimeConfig } from '../src/platform/config.js';
import { ORDER_TOPIC, OrderTotalsConsumer } from '../src/storage/order-events.js';
import { addToOutbox, BackgroundLoop, OutboxRelay, parseMessage, streamKey } from '../src/storage/outbox.js';
import { runLiveOutbox } from '../src/storage/outbox-lab.js';
import { PostgresOrderRepository } from '../src/storage/postgres-orders.js';
import { createSchema } from './support/schema.js';
import { startTcpProxy } from './support/tcp-proxy.js';

describe('a background loop', () => {
  it('goes on after failures and finishes its round before it stops', async () => {
    let calls = 0;
    let finish!: () => void;
    const loop = new BackgroundLoop('test', async () => {
      calls++;
      if (calls < 3) throw new Error('down');
      await new Promise<void>(resolve => { finish = resolve; });
      return 60_000;
    }, 1);
    loop.start();
    await vi.waitFor(() => expect(calls).toBe(3));
    const stopped = vi.fn();
    const stopping = loop.stop().then(stopped);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(stopped).not.toHaveBeenCalled();
    finish();
    await stopping;
    expect(calls).toBe(3);
  });
});

describe.skipIf(!process.env.TEST_DATABASE_URL || !process.env.TEST_REDIS_URL)('order messages on live services', () => {
  let schema: Awaited<ReturnType<typeof createSchema>>;
  let db: DualModePostgresAdapter;
  let redis: DualModeRedisAdapter;
  let keyPrefix: string;
  const cleanups: Array<() => unknown> = [];
  beforeAll(async () => {
    schema = await createSchema('outbox');
    db = new DualModePostgresAdapter(schema.url);
    await db.initSchema();
  });
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
    await schema.admin.query('TRUNCATE outbox, consumed_messages, order_totals');
  });
  afterAll(async () => { await db?.close(); await schema?.drop(); });

  const connect = (url = process.env.TEST_REDIS_URL!) => {
    const adapter = new DualModeRedisAdapter(url, { keyPrefix });
    cleanups.push(() => adapter.close());
    return adapter;
  };
  const setup = () => {
    keyPrefix = `outbox:${randomUUID()}:`;
    redis = connect();
    return new PostgresOrderRepository(db, { maxStored: 50_000, keyTtlHours: 1, publishChanges: true });
  };
  const published = async () => (await redis.live(client => client.xrange(streamKey(ORDER_TOPIC), '-', '+'))).map(([, fields]) => parseMessage(fields)!);
  const totals = async () => (await schema.admin.query('SELECT currency, orders::int, amount_minor::int FROM order_totals ORDER BY currency')).rows;
  const consume = (options = {}) => {
    const consumer = new OrderTotalsConsumer(db, redis, { blockMs: 50, ...options });
    consumer.start();
    cleanups.push(() => consumer.stop());
    return consumer;
  };

  it('records a message for each change, in the same transaction', async () => {
    const orders = setup();
    const { order } = await orders.createOrder({ customerName: 'Alice', amountMinor: 500 }, 'key-1');
    await orders.createOrder({ customerName: 'Alice', amountMinor: 500 }, 'key-1');
    await orders.changeStatus(order.id, 'PROCESSING', orderTag(order));
    await orders.changeStatus(order.id, 'CANCELLED', orderTag(order));
    const full = new PostgresOrderRepository(db, { maxStored: 1, keyTtlHours: 1, publishChanges: true });
    await expect(full.createOrder({ customerName: 'Bob', amountMinor: 1 })).rejects.toThrow('full');
    const { rows } = await schema.admin.query('SELECT entity, type, payload FROM outbox ORDER BY id');
    expect(rows).toEqual([
      { entity: order.id, type: 'order.created', payload: { orderId: order.id, status: 'PENDING', amountMinor: 500, currency: 'USD', createdAt: order.createdAt } },
      { entity: order.id, type: 'order.status-changed', payload: expect.objectContaining({ status: 'PROCESSING' }) },
    ]);
    expect(JSON.stringify(rows)).not.toContain('Alice');
  });

  it('delivers twice when a relay dies between publishing and marking, with one effect', async () => {
    const orders = setup();
    await orders.createOrder({ customerName: 'Alice', amountMinor: 500 });
    await orders.createOrder({ customerName: 'Bob', amountMinor: 700 });
    // The relay's connection to the database is killed, as if its process had been.
    const dying = new OutboxRelay(db, redis, ORDER_TOPIC, { afterPublish: async () => {
      await schema.admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE state = 'idle in transaction' AND query NOT LIKE '%pg_stat_activity%' AND pid IN (SELECT pid FROM pg_locks WHERE relation = 'outbox'::regclass)");
    } });
    await expect(dying.relayOnce()).rejects.toThrow();
    expect(await published()).toHaveLength(2);
    const relay = new OutboxRelay(db, redis, ORDER_TOPIC);
    expect(await relay.lag()).toMatchObject({ pending: 2 });
    expect(await relay.relayOnce()).toBe(2);
    expect(await relay.lag()).toEqual({ pending: 0, oldestSeconds: 0 });
    const deliveries = await published();
    expect(deliveries).toHaveLength(4);
    expect(new Set(deliveries.map(message => message.id)).size).toBe(2);

    consume();
    const pending = () => redis.live(client => client.xinfo('GROUPS', streamKey(ORDER_TOPIC))).then(groups => JSON.stringify(groups)).catch(() => '');
    await expect.poll(pending).toContain('"lag",0');
    await expect.poll(pending).toContain('"pending",0');
    expect(await totals()).toEqual([{ currency: 'USD', orders: 2, amount_minor: 1200 }]);
  });

  it('keeps the order of one entity while several relays share the work', async () => {
    setup();
    await db.transaction(async client => {
      for (let n = 0; n < 120; n++) await addToOutbox(client, { topic: ORDER_TOPIC, entity: `e${n % 12}`, type: 'test', payload: { n } });
    });
    const relays = Array.from({ length: 4 }, () => new OutboxRelay(db, redis, ORDER_TOPIC, { batchSize: 5, afterPublish: () => new Promise(resolve => setTimeout(resolve, 2)) }));
    await Promise.all(relays.map(async relay => { while ((await relay.lag()).pending) await relay.relayOnce(); }));
    const messages = (await published()).map(message => ({ entity: message.entity, n: (message.payload as { n: number }).n }));
    expect(messages).toHaveLength(120);
    for (let entity = 0; entity < 12; entity++) {
      expect(messages.filter(message => message.entity === `e${entity}`).map(message => message.n)).toEqual(Array.from({ length: 10 }, (_, index) => entity + 12 * index));
    }
  });

  it('leaves no message when the order fails at the commit', async () => {
    const orders = setup();
    await schema.admin.query(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused at commit'; END $$;
      CREATE CONSTRAINT TRIGGER refuse AFTER INSERT ON orders DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse()`);
    cleanups.push(() => schema.admin.query('DROP FUNCTION refuse CASCADE'));
    await expect(orders.createOrder({ customerName: 'Alice', amountMinor: 1 })).rejects.toThrow('refused at commit');
    expect((await schema.admin.query('SELECT count(*)::int AS n FROM outbox')).rows[0].n).toBe(0);
  });

  it('holds back later messages of an entity while another relay has an earlier one', async () => {
    setup();
    await db.transaction(async client => {
      for (const [entity, n] of [['a', 1], ['a', 2], ['b', 3]] as const) await addToOutbox(client, { topic: ORDER_TOPIC, entity, type: 'test', payload: n });
    });
    const relay = new OutboxRelay(db, redis, ORDER_TOPIC);
    await db.transaction(async client => {
      await client.query("SELECT id FROM outbox WHERE payload::text = '1' FOR UPDATE");
      expect(await relay.relayOnce()).toBe(1);
      expect(await relay.relayOnce()).toBe(0);
    });
    while (await relay.relayOnce());
    expect((await published()).map(message => message.payload)).toEqual([3, 1, 2]);
  });

  it('takes over messages from a consumer that died, and skips one it cannot read', async () => {
    const orders = setup();
    await orders.createOrder({ customerName: 'Alice', amountMinor: 500, currency: 'EUR' });
    await new OutboxRelay(db, redis, ORDER_TOPIC).relayOnce();
    const key = streamKey(ORDER_TOPIC);
    await redis.live(async client => {
      await client.xadd(key, '*', 'id', 'bad', 'payload', '{');
      await client.xgroup('CREATE', key, 'order-totals', '0');
      await client.xreadgroup('GROUP', 'order-totals', 'dead', 'STREAMS', key, '>');
    });
    consume({ takeOverMs: 100 });
    await expect.poll(totals).toEqual([{ currency: 'EUR', orders: 1, amount_minor: 500 }]);
    await expect.poll(async () => (await redis.live(client => client.xpending(key, 'order-totals')))[0]).toBe(0);
  });

  it('holds messages while Redis is down, reports the lag, and does not blame the database', async () => {
    const orders = setup();
    const proxy = await startTcpProxy(process.env.TEST_REDIS_URL!, 6379);
    cleanups.push(() => proxy.close());
    const relay = new OutboxRelay(db, connect(proxy.url), ORDER_TOPIC, { idleMs: 20 });
    proxy.set('refuse');
    for (let i = 0; i < 5; i++) {
      await orders.createOrder({ customerName: 'Alice', amountMinor: 1 });
      await expect(relay.relayOnce()).rejects.toThrow('Redis');
    }
    // Five failures would have opened the database's circuit breaker.
    await orders.createOrder({ customerName: 'Alice', amountMinor: 1 });
    await new Promise(resolve => setTimeout(resolve, 50));
    const lag = await relay.lag();
    expect(lag.pending).toBe(6);
    expect(lag.oldestSeconds).toBeGreaterThan(0.05);
    proxy.set('forward');
    relay.start();
    cleanups.push(() => relay.stop());
    await expect.poll(async () => (await relay.lag()).pending, { timeout: 10_000 }).toBe(0);
    expect(await published()).toHaveLength(6);
  }, 20_000);

  it('removes published messages after an hour, and only those', async () => {
    setup();
    await schema.admin.query("INSERT INTO outbox (topic, entity, type, payload, created_at, published_at) SELECT 'orders', 'e' || i, 'test', '1', now() - interval '2 hours', CASE WHEN i = 1 THEN NULL WHEN i = 2 THEN now() ELSE now() - interval '2 hours' END FROM generate_series(1, 9) AS i");
    const relay = new OutboxRelay(db, redis, ORDER_TOPIC, { idleMs: 20 });
    relay.start();
    cleanups.push(() => relay.stop());
    await expect.poll(async () => (await schema.admin.query('SELECT entity FROM outbox ORDER BY id')).rows.map(row => row.entity)).toEqual(['e1', 'e2']);
  });

  it('runs in the app: an order over HTTP reaches the totals and the metrics', async () => {
    setup();
    const app = createApp(loadRuntimeConfig({ NODE_ENV: 'test' }), { postgres: db, redis });
    const server = createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(async () => {
      await app.shutdownCoordinator.triggerShutdown('MANUAL');
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const response = await fetch(`${base}/api/v1/orders`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() }, body: JSON.stringify({ customerName: 'Alice', amountMinor: 900, currency: 'GBP' }) });
    expect(response.status).toBe(201);
    await expect.poll(totals, { timeout: 5000 }).toEqual([{ currency: 'GBP', orders: 1, amount_minor: 900 }]);
    const metrics = await (await fetch(`${base}/metrics`)).text();
    expect(metrics).toMatch(/^outbox_lag_seconds(\{.*\})? 0$/m);
    expect(metrics).toMatch(/^outbox_pending_messages(\{.*\})? 0$/m);
    expect(metrics).toMatch(/^outbox_published_total(\{.*\})? [1-9]/m);
  });

  it('shows the crash in the lab and leaves nothing behind', async () => {
    setup();
    const result = await runLiveOutbox(db, redis);
    expect(result).toMatchObject({ pendingAfterCrash: 1, publishedOnRetry: 1, effectsApplied: 1 });
    expect(result.deliveries.map(delivery => delivery.entity)).toEqual(['committed', 'committed']);
    expect((await schema.admin.query('SELECT (SELECT count(*)::int FROM outbox) + (SELECT count(*)::int FROM consumed_messages) AS n')).rows[0].n).toBe(0);
    expect(await redis.live(client => client.keys(`${keyPrefix}*`))).toEqual([]);
  });
});
