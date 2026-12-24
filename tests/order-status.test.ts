import { expect, it } from 'vitest';
import { OrderDatabase, orderTag } from '../src/02-api-security-db/rest-standards/rest-controller.js';

it('enforces all 16 status pairs and keeps the filtered pages sorted', () => {
  const db = new OrderDatabase();
  const statuses = ['PENDING', 'PROCESSING', 'COMPLETED', 'CANCELLED'] as const;
  const allowed = ['PENDING-PROCESSING', 'PENDING-CANCELLED', 'PROCESSING-COMPLETED', 'PROCESSING-CANCELLED'];
  for (const [i, from] of statuses.entries()) {
    for (const [j, to] of statuses.entries()) {
      const number = 4 * (j + 1) + i;
      const id = 'ord_' + String(number).padStart(6, '0');
      const order = db.getById(id)!;
      expect(order.status).toBe(from);
      const result = db.changeStatus(id, to, orderTag(order));
      const valid = allowed.includes(from + '-' + to);
      expect(result.kind).toBe(valid ? 'updated' : 'forbidden');
      expect(db.getById(id)?.status).toBe(valid ? to : from);
    }
  }
  const all = db.getWithOffsetPagination(0, 100).data;
  for (const status of statuses) {
    const expected = all.filter(row => row.status === status);
    expect(db.getWithCursorPagination(null, expected.length, status).data).toEqual(expected);
    expect(db.getWithOffsetPagination(0, expected.length, status).data).toEqual(expected);
  }
});
