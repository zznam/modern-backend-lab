import { expect, it, vi } from 'vitest';
import { IdempotencyStore, StorageFullError } from '../src/02-api-security-db/rest-standards/idempotency.js';
import { OrderDatabase } from '../src/02-api-security-db/rest-standards/rest-controller.js';
import { loadRuntimeConfig } from '../src/platform/config.js';

const order = { customerName: 'Min', amount: 1 };

it('rejects capacities that cannot accommodate the seed data', () => {
  expect(loadRuntimeConfig({}).ordersMaxStored).toBe(50_000);
  expect(() => loadRuntimeConfig({ ORDERS_MAX_STORED: '9999' })).toThrow('ORDERS_MAX_STORED');
});

it('preserves live keys at capacity and frees expired slots without extending them on replay', () => {
  vi.useFakeTimers();
  try {
    const db = new OrderDatabase(new IdempotencyStore(1));
    db.createOrder(order, 'first');
    expect(() => db.createOrder(order, 'next')).toThrow(StorageFullError);
    vi.advanceTimersByTime(59_999);
    expect(db.createOrder(order, 'first').idempotentReplay).toBe(true);
    expect(db.keyCount()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(db.keyCount()).toBe(0);
    expect(db.createOrder(order, 'next').idempotentReplay).toBe(false);
    expect(db.count()).toBe(10_002);
  } finally {
    vi.useRealTimers();
  }
});

it('returns 507 without reserving a new key or blocking reads and retries', async () => {
  vi.stubEnv('ORDERS_MAX_STORED', '10001');
  const { server, startServer } = await import('../src/server.js');
  const { globalShutdownCoordinator } = await import('../src/04-devops-reliability/resilience/graceful-shutdown.js');
  try {
    await startServer(0);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing server address');
    const base = 'http://127.0.0.1:' + address.port;
    const url = base + '/api/v1/orders';
    const create = (key?: string, amount = 1) => fetch(url, {
      method: 'POST', body: JSON.stringify({ ...order, amount }),
      headers: { accept: 'application/problem+json', 'content-type': 'application/json', ...(key && { 'idempotency-key': key }) },
    });
    const original = await create('existing');
    expect(original.status).toBe(201);
    const body = await original.json() as { id: string };
    expect((await create()).status).toBe(507);
    const full = await create('other');
    expect(full.status).toBe(507);
    expect(await full.json()).toMatchObject({ title: 'Insufficient Storage', type: '/problems/storage-full', status: 507 });
    expect(await (await fetch(url + '/' + body.id)).json()).toEqual(body);
    expect(await (await create('existing')).json()).toEqual(body);
    expect((await create('existing', 2)).status).toBe(422);
    const metrics = await (await fetch(base + '/metrics')).text();
    expect(metrics).toMatch(/^orders_stored 10001$/m);
    expect(metrics).toMatch(/^order_idempotency_records 1$/m);
  } finally {
    vi.unstubAllEnvs();
    await globalShutdownCoordinator.triggerShutdown('MANUAL');
  }
}, 30000);
