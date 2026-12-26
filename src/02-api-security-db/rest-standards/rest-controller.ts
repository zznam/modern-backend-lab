/**
 * RESTful API Standards, Pagination (Cursor vs Offset), Filtering, Versioning & Modeling
 */
import { createHash } from 'node:crypto';
import { IdempotencyStore, StorageFullError } from './idempotency.js';
import { orderPrice, type Currency } from './order-money.js';
import type { CreatedOrder, CursorPage, NewOrder, OffsetPage, OrderRepository, StatusChange } from '../../storage/order-repository.js';

export const orderStatuses = ['PENDING', 'PROCESSING', 'COMPLETED', 'CANCELLED'] as const;
export const orderIdPattern = /^ord_\d{1,12}$/;

export type OrderStatus = typeof orderStatuses[number];

export interface OrderItem {
  amountMinor: number;
  currency: Currency;
  id: string;
  orderNumber: number;
  customerName: string;
  amount: number;
  status: OrderStatus;
  createdAt: string;
}

const transitions: Record<OrderStatus, readonly OrderStatus[]> = {
  PENDING: ['PROCESSING', 'CANCELLED'],
  PROCESSING: ['COMPLETED', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
};

export const canChangeStatus = (from: OrderStatus, to: OrderStatus): boolean => transitions[from].includes(to);

export const orderId = (orderNumber: number): string => `ord_${orderNumber.toString().padStart(6, '0')}`;
export const orderCursor = (order: OrderItem): string => Buffer.from(order.id).toString('base64');

export function cursorOrderNumber(cursor: string): number {
  const id = Buffer.from(cursor, 'base64').toString('utf8');
  if (!/^ord_\d+$/.test(id)) throw new Error('Invalid cursor');
  return Number(id.slice(4));
}

export function checkPage(limit: number, offset = 0): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError('limit must be between 1 and 100');
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError('offset must be a nonnegative integer');
}

/** Checks a new order and returns the fields to store. PostgreSQL text cannot hold a NUL character. */
export function normalizeOrder(payload: NewOrder) {
  if (!payload || typeof payload.customerName !== 'string' || !payload.customerName.trim() || payload.customerName.length > 200 || payload.customerName.includes('\0')) {
    throw new Error('422 Unprocessable: customerName must contain 1 to 200 characters');
  }
  return { customerName: payload.customerName.trim(), ...orderPrice(payload) };
}

export function orderTag(order: OrderItem): string {
  return `"${createHash('sha256').update(JSON.stringify(order)).digest('base64url')}"`;
}

function firstGreater(dataset: readonly OrderItem[], orderNumber: number): number {
  let low = 0;
  let high = dataset.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (dataset[mid].orderNumber <= orderNumber) low = mid + 1;
    else high = mid;
  }
  return low;
}

// In-Memory Simulated Database Table with 10,000 indexed records
export class OrderDatabase implements OrderRepository {
  private readonly orders: OrderItem[] = [];
  private readonly byStatus = new Map<string, OrderItem[]>();

  // New orders append to both indexes in ascending order.
  private append(order: OrderItem): void {
    Object.freeze(order);
    this.orders.push(order);
    const group = this.byStatus.get(order.status);
    if (group) group.push(order);
    else this.byStatus.set(order.status, [order]);
  }

  private dataset(status?: string): readonly OrderItem[] {
    return status ? this.byStatus.get(status) ?? [] : this.orders;
  }

  constructor(private readonly idempotencyStore = new IdempotencyStore(), private readonly maxStored = 50_000) {
    if (!Number.isSafeInteger(maxStored) || maxStored < 10_000) throw new RangeError('Order capacity must include the 10,000 seeded rows');
    this.seed(10000);
  }

  private seed(count: number): void {
    const baseTime = Date.now() - count * 1000;

    for (let i = 1; i <= count; i++) {
      this.append({
        id: orderId(i),
        orderNumber: i,
        customerName: `Customer ${i}`,
        ...orderPrice({ amountMinor: 1000 + (i % 500) * 150 }),
        status: orderStatuses[i % orderStatuses.length],
        createdAt: new Date(baseTime + i * 1000).toISOString(),
      });
    }
  }

  // 1. Offset-based Pagination: LIMIT & OFFSET
  // Problem: As offset grows (e.g. OFFSET 50000), DB must scan and discard 50,000 rows!
  public getWithOffsetPagination(
    offset: number,
    limit: number,
    filterStatus?: string
  ): OffsetPage {
    checkPage(limit, offset);
    const dataset = this.dataset(filterStatus);

    const total = dataset.length;
    const data = dataset.slice(offset, offset + limit);

    return {
      data,
      pagination: {
        offset,
        limit,
        total,
        hasMore: offset + limit < total,
      },
      scanComplexity: `Scanned & discarded ${offset} rows to retrieve ${data.length} rows (O(N) cost in relational DBs).`,
    };
  }

  // 2. Keyset / Cursor-based Pagination: WHERE id > cursor LIMIT limit
  // Benefit: O(log N) B-Tree indexed seek directly to cursor row, stable against insertions/deletions!
  public getWithCursorPagination(
    cursor: string | null,
    limit: number,
    filterStatus?: string
  ): CursorPage {
    checkPage(limit);
    const dataset = this.dataset(filterStatus);

    let startIndex = 0;
    if (cursor) {
      // Seek the first greater key even if the cursor row is missing or excluded by a filter.
      startIndex = firstGreater(dataset, cursorOrderNumber(cursor));
    }

    const data = dataset.slice(startIndex, startIndex + limit);
    const lastItem = data[data.length - 1];
    const hasMore = startIndex + data.length < dataset.length;
    const nextCursor = hasMore && lastItem ? orderCursor(lastItem) : null;

    return {
      data,
      pagination: {
        nextCursor,
        limit,
        hasMore,
      },
      scanComplexity: 'Binary search on the full or status index seeks the first greater key in O(log N), then reads the page in O(limit).',
    };
  }

  public createOrder(
    payload: NewOrder,
    idempotencyKey?: string
  ): CreatedOrder {
    const normalized = normalizeOrder(payload);
    const full = this.orders.length >= this.maxStored;
    if (full && !idempotencyKey) {
      throw new StorageFullError('Order storage is full. Reads and existing key replays remain available.');
    }
    if (idempotencyKey) {
      const check = this.idempotencyStore.acquireOrCheck(idempotencyKey, normalized, { replayOnly: full });
      if (check.action === 'CONFLICT_IN_FLIGHT') {
        throw new Error('409 Conflict: An order request with this idempotency key is already currently processing.');
      }
      if (check.action === 'RETURN_CACHED') {
        return {
          statusCode: check.record.statusCode || 200,
          order: check.record.responseBody,
          idempotentReplay: true,
        };
      }
    }

    const newOrder: OrderItem = {
      id: orderId(this.orders.length + 1),
      orderNumber: this.orders.length + 1,
      ...normalized,
      status: 'PENDING',
      createdAt: new Date().toISOString(),
    };

    this.append(newOrder);

    if (idempotencyKey) {
      this.idempotencyStore.saveResult(idempotencyKey, 201, newOrder);
    }

    return {
      statusCode: 201,
      order: newOrder,
      idempotentReplay: false,
    };
  }

  // Check and replace synchronously. The frozen creation snapshot remains valid for POST retries.
  public changeStatus(id: string, status: OrderStatus, ifMatch: string | undefined): StatusChange {
    const current = this.getById(id);
    if (!current) return { kind: 'missing' };
    if (ifMatch === undefined) return { kind: 'required' };
    const tag = orderTag(current);
    if (!ifMatch.split(',').some(value => value.trim() === tag)) return { kind: 'stale' };
    if (!canChangeStatus(current.status, status)) return { kind: 'forbidden' };

    const order = Object.freeze({ ...current, status });
    const previous = this.byStatus.get(current.status)!;
    const next = this.byStatus.get(status) ?? [];
    previous.splice(firstGreater(previous, order.orderNumber) - 1, 1);
    next.splice(firstGreater(next, order.orderNumber), 0, order);
    this.byStatus.set(status, next);
    this.orders[order.orderNumber - 1] = order;
    return { kind: 'updated', order };
  }

  public getById(id: string): OrderItem | undefined {
    const order = this.orders[Number(id.slice(4)) - 1];
    return order?.id === id ? order : undefined;
  }

  public keyCount(): number {
    return this.idempotencyStore.size();
  }

  public count(): number {
    return this.orders.length;
  }
}
