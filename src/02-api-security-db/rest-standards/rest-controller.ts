/**
 * RESTful API Standards, Pagination (Cursor vs Offset), Filtering, Versioning & Modeling
 */
import { createHash } from 'node:crypto';
import { IdempotencyStore, StorageFullError } from './idempotency.js';
import { orderPrice, type Currency, type PriceInput } from './order-money.js';

export const orderStatuses = ['PENDING', 'PROCESSING', 'COMPLETED', 'CANCELLED'] as const;
export const orderIdPattern = /^ord_\d{1,12}$/;

export interface OrderItem {
  amountMinor: number;
  currency: Currency;
  id: string;
  orderNumber: number;
  customerName: string;
  amount: number;
  status: typeof orderStatuses[number];
  createdAt: string;
}

type Status = OrderItem['status'];
const transitions: Record<Status, readonly Status[]> = {
  PENDING: ['PROCESSING', 'CANCELLED'],
  PROCESSING: ['COMPLETED', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
};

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
export class OrderDatabase {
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
        id: `ord_${i.toString().padStart(6, '0')}`,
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
  ): {
    data: OrderItem[];
    pagination: { offset: number; limit: number; total: number; hasMore: boolean };
    scanComplexity: string;
  } {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError('limit must be between 1 and 100');
    const dataset = this.dataset(filterStatus);

    if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError('offset must be a nonnegative integer');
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
  ): {
    data: OrderItem[];
    pagination: { nextCursor: string | null; limit: number; hasMore: boolean };
    scanComplexity: string;
  } {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError('limit must be between 1 and 100');
    const dataset = this.dataset(filterStatus);

    let startIndex = 0;
    if (cursor) {
      const decodedCursor = Buffer.from(cursor, 'base64').toString('utf8');
      if (!/^ord_\d+$/.test(decodedCursor)) throw new Error('Invalid cursor');
      const orderNumber = Number(decodedCursor.slice(4));
      // Seek the first greater key even if the cursor row is missing or excluded by a filter.
      startIndex = firstGreater(dataset, orderNumber);
    }

    const data = dataset.slice(startIndex, startIndex + limit);
    const lastItem = data[data.length - 1];
    const hasMore = startIndex + data.length < dataset.length;
    const nextCursor = hasMore && lastItem ? Buffer.from(lastItem.id).toString('base64') : null;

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
    payload: { customerName: string } & PriceInput,
    idempotencyKey?: string
  ): { statusCode: number; order: OrderItem; idempotentReplay: boolean } {
    if (!payload || typeof payload.customerName !== 'string' || !payload.customerName.trim() || payload.customerName.length > 200) {
      throw new Error('422 Unprocessable: customerName must contain 1 to 200 characters');
    }
    const normalized = { customerName: payload.customerName.trim(), ...orderPrice(payload) };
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

    const newId = `ord_${(this.orders.length + 1).toString().padStart(6, '0')}`;
    const newOrder: OrderItem = {
      id: newId,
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
  public changeStatus(id: string, status: Status, ifMatch: string | undefined):
    | { kind: 'updated'; order: OrderItem }
    | { kind: 'missing' | 'required' | 'stale' | 'forbidden' } {
    const current = this.getById(id);
    if (!current) return { kind: 'missing' };
    if (ifMatch === undefined) return { kind: 'required' };
    const tag = orderTag(current);
    if (!ifMatch.split(',').some(value => value.trim() === tag)) return { kind: 'stale' };
    if (!transitions[current.status].includes(status)) return { kind: 'forbidden' };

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
