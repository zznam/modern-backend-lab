import { describe, expect, it } from 'vitest';
import { OrderDatabase } from '../src/02-api-security-db/rest-standards/rest-controller.js';

describe('Order query indexes', () => {
  it('walks a status index to a null terminal cursor without repeats or gaps', () => {
    const db = new OrderDatabase();
    const numbers: number[] = [];
    let cursor: string | null = null;
    do {
      const page = db.getWithCursorPagination(cursor, 99, 'COMPLETED');
      numbers.push(...page.data.map(order => order.orderNumber));
      cursor = page.pagination.nextCursor;
      expect(Boolean(cursor)).toBe(page.pagination.hasMore);
      expect(numbers.length).toBeLessThanOrEqual(2500);
    } while (cursor);
    expect(numbers).toEqual(Array.from({ length: 2500 }, (_, i) => 4 * i + 2));
  });

  it('indexes a new order exactly once and keeps status, ID and offset lookups consistent', () => {
    const db = new OrderDatabase();
    const last = db.getWithOffsetPagination(2499, 1, 'PENDING').data[0];
    const payload = { customerName: 'Alex', amount: 42 };
    const { order } = db.createOrder(payload, 'one');
    expect(db.createOrder(payload, 'one').idempotentReplay).toBe(true);
    expect(db.getById(order.id)).toEqual(order);
    expect(db.getById('ord_10001')).toBeUndefined();
    expect(db.getWithOffsetPagination(2500, 10, 'PENDING').data).toEqual([order]);
    const cursor = Buffer.from(last.id).toString('base64');
    expect(db.getWithCursorPagination(cursor, 10, 'PENDING').data).toEqual([order]);
    expect(db.getWithCursorPagination(cursor, 10, 'COMPLETED').data).toEqual([]);
    expect(db.count()).toBe(10001);
    expect(Object.isFrozen(order)).toBe(true);
    expect(Object.isFrozen(last)).toBe(true);
  });
});
