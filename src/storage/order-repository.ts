import type { OrderItem, OrderStatus } from '../02-api-security-db/rest-standards/rest-controller.js';
import type { PriceInput } from '../02-api-security-db/rest-standards/order-money.js';

type Awaitable<T> = T | Promise<T>;

export interface OffsetPage {
  data: OrderItem[];
  pagination: { offset: number; limit: number; total: number; hasMore: boolean };
  scanComplexity: string;
}
export interface CursorPage {
  data: OrderItem[];
  pagination: { nextCursor: string | null; limit: number; hasMore: boolean };
  scanComplexity: string;
}
export type NewOrder = { customerName: string } & PriceInput;
export interface CreatedOrder { statusCode: number; order: OrderItem; idempotentReplay: boolean }
export type StatusChange = { kind: 'updated'; order: OrderItem } | { kind: 'missing' | 'required' | 'stale' | 'forbidden' };

/**
 * Where orders live. `OrderDatabase` keeps them in this process, `PostgresOrderRepository` in a
 * shared database. `tests/order-repository.test.ts` holds both to the same behavior.
 */
export interface OrderRepository {
  getWithOffsetPagination(offset: number, limit: number, status?: string): Awaitable<OffsetPage>;
  /** Pages in creation order after `cursor`, a base64 order ID. The row it names need not exist. */
  getWithCursorPagination(cursor: string | null, limit: number, status?: string): Awaitable<CursorPage>;
  /** The same key and payload return the first order again. Throws `StorageFullError`, or a message starting with 409 or 422. */
  createOrder(payload: NewOrder, idempotencyKey?: string): Awaitable<CreatedOrder>;
  /** Changes the status only if `ifMatch` holds the order's current ETag. */
  changeStatus(id: string, status: OrderStatus, ifMatch: string | undefined): Awaitable<StatusChange>;
  getById(id: string): Awaitable<OrderItem | undefined>;
  count(): Awaitable<number>;
  /** Idempotency keys that have not expired. */
  keyCount(): Awaitable<number>;
}
