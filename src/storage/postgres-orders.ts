import type pg from 'pg';
import type { DualModePostgresAdapter } from '../02-api-security-db/adapters/dual-mode-adapters.js';
import { hashPayload, StorageFullError } from '../02-api-security-db/rest-standards/idempotency.js';
import { orderPrice } from '../02-api-security-db/rest-standards/order-money.js';
import { canChangeStatus, checkPage, cursorOrderNumber, normalizeOrder, orderCursor, orderId, orderTag, type OrderItem, type OrderStatus } from '../02-api-security-db/rest-standards/rest-controller.js';
import { orderMessage } from './order-events.js';
import { addToOutbox } from './outbox.js';
import type { CreatedOrder, CursorPage, NewOrder, OffsetPage, OrderRepository, StatusChange } from './order-repository.js';

interface OrderRow { order_number: string; customer_name: string; currency: string; amount_minor: string; status: OrderStatus; created_at: Date }

const COLUMNS = 'order_number, customer_name, currency, amount_minor, status, created_at';
const LOCK_NOT_AVAILABLE = '55P03';

// The ETag hashes the JSON, so the fields must keep the order that OrderDatabase uses.
function fromRow(row: OrderRow): OrderItem {
  const orderNumber = Number(row.order_number);
  return {
    id: orderId(orderNumber),
    orderNumber,
    customerName: row.customer_name,
    ...orderPrice({ amountMinor: Number(row.amount_minor), currency: row.currency }),
    status: row.status,
    createdAt: row.created_at.toISOString(),
  };
}

export interface PostgresOrderOptions {
  /** Highest order number that may be stored. Numbers lost to failed inserts count too. */
  readonly maxStored: number;
  readonly keyTtlHours: number;
  /** How long a duplicate waits for the request that holds its key before it gets 409. */
  readonly keyWaitMs?: number;
  /** Records a message for every change. Only useful with a relay, since nothing else removes them. */
  readonly publishChanges?: boolean;
}

export class PostgresOrderRepository implements OrderRepository {
  constructor(private readonly db: DualModePostgresAdapter, private readonly options: PostgresOrderOptions) {}

  private async rows(sql: string, params: unknown[] = []): Promise<OrderItem[]> {
    return (await this.db.query(sql, params)).rows.map(fromRow);
  }

  async getWithOffsetPagination(offset: number, limit: number, status?: string): Promise<OffsetPage> {
    checkPage(limit, offset);
    const [where, filter] = status ? ['WHERE status = $1', [status]] : ['', []];
    const total = Number((await this.db.query(`SELECT count(*) AS total FROM orders ${where}`, filter)).rows[0].total);
    const data = await this.rows(`SELECT ${COLUMNS} FROM orders ${where} ORDER BY order_number LIMIT $${filter.length + 1} OFFSET $${filter.length + 2}`, [...filter, limit, offset]);
    return {
      data,
      pagination: { offset, limit, total, hasMore: offset + limit < total },
      scanComplexity: `PostgreSQL walks past ${offset} index entries to return ${data.length} rows, and counts every match for the total.`,
    };
  }

  /** Exposed so a test can check the plan of exactly this statement. */
  static cursorQuery(after: number, limit: number, status?: string): { text: string; values: unknown[] } {
    return status
      ? { text: `SELECT ${COLUMNS} FROM orders WHERE status = $3 AND order_number > $1 ORDER BY order_number LIMIT $2`, values: [after, limit, status] }
      : { text: `SELECT ${COLUMNS} FROM orders WHERE order_number > $1 ORDER BY order_number LIMIT $2`, values: [after, limit] };
  }

  async getWithCursorPagination(cursor: string | null, limit: number, status?: string): Promise<CursorPage> {
    checkPage(limit);
    const after = cursor ? Math.min(cursorOrderNumber(cursor), Number.MAX_SAFE_INTEGER) : 0;
    // One row more than the page shows whether another page follows.
    const { text, values } = PostgresOrderRepository.cursorQuery(after, limit + 1, status);
    const found = await this.rows(text, values);
    const data = found.slice(0, limit);
    const hasMore = found.length > limit;
    return {
      data,
      pagination: { nextCursor: hasMore ? orderCursor(data[data.length - 1]) : null, limit, hasMore },
      scanComplexity: 'A B-tree index seeks the first greater key in O(log N), then reads the page in O(limit).',
    };
  }

  async createOrder(payload: NewOrder, idempotencyKey?: string): Promise<CreatedOrder> {
    const order = normalizeOrder(payload);
    if (!idempotencyKey) return { statusCode: 201, order: await this.db.transaction(client => this.insert(client, order)), idempotentReplay: false };

    const requestHash = hashPayload(order);
    try {
      // The key and the order commit together, so a crash leaves both or neither.
      return await this.db.transaction(async client => {
        await client.query("SELECT set_config('lock_timeout', $1, true)", [String(this.options.keyWaitMs ?? 1000)]);
        // If another request holds the key, this waits until that one commits or rolls back.
        const claimed = await client.query(
          `INSERT INTO order_idempotency_keys AS held (key, request_hash, expires_at) VALUES ($1, $2, clock_timestamp() + make_interval(hours => $3))
           ON CONFLICT (key) DO UPDATE SET request_hash = excluded.request_hash, expires_at = excluded.expires_at, response = NULL
           WHERE held.expires_at <= clock_timestamp()`,
          [idempotencyKey, requestHash, this.options.keyTtlHours],
        );
        if (!claimed.rowCount) return this.replay(client, idempotencyKey, requestHash);
        const created = await this.insert(client, order);
        await client.query('UPDATE order_idempotency_keys SET response = $2 WHERE key = $1', [idempotencyKey, JSON.stringify({ statusCode: 201, order: created })]);
        await client.query(`DELETE FROM order_idempotency_keys WHERE key IN (
          SELECT key FROM order_idempotency_keys WHERE expires_at <= clock_timestamp() ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED)`);
        return { statusCode: 201, order: created, idempotentReplay: false };
      });
    } catch (error) {
      if ((error as { code?: string }).code !== LOCK_NOT_AVAILABLE) throw error;
      throw new Error('409 Conflict: An order request with this idempotency key is already currently processing.');
    }
  }

  private async replay(client: pg.PoolClient, key: string, requestHash: string): Promise<CreatedOrder> {
    const { rows } = await client.query('SELECT request_hash, response FROM order_idempotency_keys WHERE key = $1', [key]);
    // The row can only be gone if it expired and was removed between the two statements.
    if (!rows[0]) throw new Error('409 Conflict: This idempotency key just expired. Retry the request.');
    if (rows[0].request_hash !== requestHash) throw new Error('422 Unprocessable: Idempotency key reused with different request payload!');
    return { ...rows[0].response, idempotentReplay: true };
  }

  private async insert(client: pg.PoolClient, order: ReturnType<typeof normalizeOrder>): Promise<OrderItem> {
    const { rows } = await client.query<OrderRow>(
      `INSERT INTO orders (customer_name, currency, amount_minor, status, created_at) VALUES ($1, $2, $3, 'PENDING', $4) RETURNING ${COLUMNS}`,
      [order.customerName, order.currency, order.amountMinor, new Date()],
    );
    // Checking after the insert holds the limit exactly, however many requests race. The error rolls the row back.
    if (Number(rows[0].order_number) > this.options.maxStored) throw new StorageFullError('Order storage is full. Reads and existing key replays remain available.');
    const created = fromRow(rows[0]);
    if (this.options.publishChanges) await addToOutbox(client, orderMessage('order.created', created));
    return created;
  }

  async changeStatus(id: string, status: OrderStatus, ifMatch: string | undefined): Promise<StatusChange> {
    const current = await this.getById(id);
    if (!current) return { kind: 'missing' };
    if (ifMatch === undefined) return { kind: 'required' };
    if (!ifMatch.split(',').some(value => value.trim() === orderTag(current))) return { kind: 'stale' };
    if (!canChangeStatus(current.status, status)) return { kind: 'forbidden' };
    // Status is the only field that changes and never returns to an earlier value, so comparing it
    // is enough to notice another writer.
    const order = await this.db.transaction(async client => {
      const { rows } = await client.query<OrderRow>(`UPDATE orders SET status = $2 WHERE order_number = $1 AND status = $3 RETURNING ${COLUMNS}`, [current.orderNumber, status, current.status]);
      const changed = rows[0] && fromRow(rows[0]);
      if (changed && this.options.publishChanges) await addToOutbox(client, orderMessage('order.status-changed', changed));
      return changed;
    });
    return order ? { kind: 'updated', order } : { kind: 'stale' };
  }

  async getById(id: string): Promise<OrderItem | undefined> {
    const number = Number(id.slice(4));
    if (!Number.isSafeInteger(number) || orderId(number) !== id) return undefined;
    return (await this.rows(`SELECT ${COLUMNS} FROM orders WHERE order_number = $1`, [number]))[0];
  }

  async count(): Promise<number> {
    return Number((await this.db.query('SELECT count(*) AS total FROM orders')).rows[0].total);
  }

  async keyCount(): Promise<number> {
    return Number((await this.db.query('SELECT count(*) AS total FROM order_idempotency_keys WHERE expires_at > now()')).rows[0].total);
  }
}
