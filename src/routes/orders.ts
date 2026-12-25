import { apiRoutes } from './api-routes.js';
import { InputError, knownKeys, objectInput, queryInteger, stringInput } from '../http-validation.js';
import { StorageFullError } from '../02-api-security-db/rest-standards/idempotency.js';
import { orderIdPattern, orderStatuses, orderTag } from '../02-api-security-db/rest-standards/rest-controller.js';
import { sendProblem } from '../platform/problem-details.js';
import type { AppRuntime } from '../app-runtime.js';

export function ordersRouter(runtime: AppRuntime) {
  const router = apiRoutes();
  const { orders } = runtime;
  router.get('/api/v1/orders', 'read', async (req, res) => {
    knownKeys(req.query, 'order query', ['limit', 'offset', 'cursor', 'status']);
    const { cursor, status } = req.query;
    const limit = queryInteger(req.query.limit, 'limit', 10, 1, 100);
    const offset = queryInteger(req.query.offset, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
    if (status !== undefined && (typeof status !== 'string' || !orderStatuses.some(value => value === status))) {
      throw new InputError('status must be PENDING, PROCESSING, COMPLETED or CANCELLED');
    }
    if (cursor !== undefined) {
      if (typeof cursor !== 'string') throw new InputError('cursor must be a string');
      if (cursor && (!/^[A-Za-z0-9+/]+={0,2}$/.test(cursor) || !/^ord_\d+$/.test(Buffer.from(cursor, 'base64').toString('utf8')))) {
        throw new InputError('cursor must encode an order ID in base64');
      }
      return res.json(await orders.getWithCursorPagination(cursor || null, limit, status as string));
    }
    res.json(await orders.getWithOffsetPagination(offset, limit, status as string));
  });

  router.post('/api/v1/orders', 'run', async (req, res) => {
    knownKeys(objectInput(req.body, 'Order'), 'order', ['customerName', 'amount', 'amountMinor', 'currency']);
    const idempotencyKey = req.headers['idempotency-key'];
    if (idempotencyKey !== undefined) stringInput(idempotencyKey, 'Idempotency-Key', 200);
    try {
      const result = await orders.createOrder(req.body, idempotencyKey as string | undefined);
      if (result.idempotentReplay) {
        res.setHeader('X-Cache', 'IDEMPOTENT-HIT');
      }
      res.setHeader('Cache-Control', 'private, no-cache, no-transform');
      res.setHeader('ETag', orderTag(result.order));
      res.status(result.statusCode).json(result.order);
    } catch (err) {
      if (err instanceof StorageFullError) return sendProblem(req, res, 507, 'storage-full', err.message);
      const message = err instanceof Error ? err.message : '';
      if (message.startsWith('409 ')) return sendProblem(req, res, 409, 'conflict', message);
      if (message.startsWith('422 ')) return sendProblem(req, res, 422, 'unprocessable', message);
      throw err;
    }
  });

  router.get('/api/v1/orders/:id', 'read', async (req, res) => {
    const { id } = req.params;
    if (!orderIdPattern.test(id)) throw new InputError('id must look like ord_000123');
    const order = await orders.getById(id);
    if (!order) return sendProblem(req, res, 404, 'not-found', `Order ${id} does not exist`);
    // Keep the strong validator usable for If-Match regardless of compression settings.
    res.setHeader('Cache-Control', 'private, no-cache, no-transform');
    res.setHeader('ETag', orderTag(order));
    res.json(order);
  });

  router.patch('/api/v1/orders/:id', 'run', async (req, res) => {
    const { id } = req.params;
    if (!orderIdPattern.test(id)) throw new InputError('id must look like ord_000123');
    knownKeys(objectInput(req.body, 'Order update'), 'order update', ['status']);
    if (!orderStatuses.includes(req.body.status)) {
      throw new InputError('Provide only status, one of PENDING, PROCESSING, COMPLETED or CANCELLED');
    }
    const result = await orders.changeStatus(id, req.body.status, req.headers['if-match']);
    switch (result.kind) {
      case 'missing': return sendProblem(req, res, 404, 'not-found', `Order ${id} does not exist`);
      case 'required': return sendProblem(req, res, 428, 'precondition-required', 'Send the order ETag in If-Match');
      case 'stale': return sendProblem(req, res, 412, 'precondition-failed', 'Read the latest order and retry with its ETag');
      case 'forbidden': return sendProblem(req, res, 409, 'conflict', 'Order status transition is not allowed');
      case 'updated':
        res.setHeader('Cache-Control', 'private, no-cache, no-transform');
        res.setHeader('ETag', orderTag(result.order));
        return res.json(result.order);
    }
  });
  return router.build();
}
