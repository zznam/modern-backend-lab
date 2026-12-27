/**
 * Client spans for PostgreSQL and Redis calls, with OpenTelemetry's names for database attributes.
 *
 * A span says which operation ran on which table, and never what the statement contained: labs and
 * orders put names and amounts there. For the same reason a failure records its code, not its message.
 *
 * The active span travels with the asynchronous work. Calls made outside a traced request, such as
 * those of background loops and health checks at startup, record nothing.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { DistributedTracer } from '../04-devops-reliability/observability/tracer.js';
import { nowUnixNano, SpanKind, SpanStatus, type AttributeValue, type SpanRecord } from './otlp-exporter.js';

export interface ActiveSpan { traceId: string; traceState?: string; spanId: string; children: SpanRecord[] }

const activeSpan = new AsyncLocalStorage<ActiveSpan>();
/** One request can hold this many child spans. A lab that runs thousands of statements must not fill the queue. */
export const MAX_CHILDREN = 200;

/** Runs `work` so that database calls in it become children of `span`. */
export function withActiveSpan<T>(span: ActiveSpan, work: () => T): T {
  return activeSpan.run(span, work);
}

const errorType = (error: unknown): string => {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  return typeof code === 'string' && /^\w{1,40}$/.test(code) ? code : typeof name === 'string' && /^\w{1,40}$/.test(name) ? name : 'unknown';
};

async function traced<T>(name: string, attributes: Record<string, AttributeValue | undefined>, call: () => Promise<T>): Promise<T> {
  const parent = activeSpan.getStore();
  if (!parent || parent.children.length >= MAX_CHILDREN) return call();
  const startTimeUnixNano = nowUnixNano();
  const finish = (failure?: string) => parent.children.push({
    traceId: parent.traceId, traceState: parent.traceState, spanId: DistributedTracer.generateSpanId(), parentSpanId: parent.spanId,
    name, kind: SpanKind.CLIENT, startTimeUnixNano, endTimeUnixNano: nowUnixNano(),
    attributes: { ...attributes, 'error.type': failure }, status: failure ? SpanStatus.ERROR : SpanStatus.UNSET,
  });
  try {
    const result = await call();
    finish();
    return result;
  } catch (error) {
    finish(errorType(error));
    throw error;
  }
}

/** The operation and the first table of a statement. Text in quotes is removed first, so no value can be taken for a table. */
export function describeSql(sql: string): { operation: string; table?: string } {
  const code = sql.replace(/'(?:[^']|'')*'/g, "''").replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
  const operation = /^\s*([a-z]+)/i.exec(code)?.[1].toUpperCase() ?? 'UNKNOWN';
  if (!/^(?:SELECT|INSERT|UPDATE|DELETE|WITH|TRUNCATE|CREATE|DROP|ALTER)$/.test(operation)) return { operation };
  const names = code.matchAll(/\b(from|into|update|table(?:\s+if\s+(?:not\s+)?exists)?|truncate)\s+(?!(?:table|select|if|skip|nowait|set)\b)([a-z_][\w.]*)(\(?)/gi);
  // `FROM now()` calls a function, while `INTO orders(id)` names a table.
  const table = [...names].find(([, keyword, , bracket]) => !(bracket && keyword.toLowerCase() === 'from'))?.[2];
  // Some labs make a table for each run. Without the random ending, their spans share one name.
  return { operation, table: table?.replace(/_[0-9a-f]{16,}$/i, '') };
}

function describeQuery(config: unknown): [string, Record<string, AttributeValue | undefined>] {
  const { operation, table } = describeSql(typeof config === 'string' ? config : (config as { text?: string } | null)?.text ?? '');
  return [table ? `${operation} ${table}` : operation, { 'db.system.name': 'postgresql', 'db.operation.name': operation, 'db.collection.name': table }];
}

type Query = (config: unknown, values?: unknown) => Promise<unknown>;

/** Records a span for each statement on each connection of the pool. */
export function traceStatements(pool: pg.Pool): void {
  pool.on('connect', client => {
    const query = client.query.bind(client) as unknown as (...args: unknown[]) => unknown;
    // Callback style, which only libraries use, keeps its own behavior.
    client.query = ((...args: unknown[]) => args.some(arg => typeof arg === 'function')
      ? query(...args) : traced(...describeQuery(args[0]), async () => query(...args))) as typeof client.query;
  });
  // The pool's own version calls the connection from a callback. When every connection is busy, that
  // runs inside the request that gives one back, and the statement would join the wrong trace.
  // Awaiting the connection continues in the caller's context.
  pool.query = (async (config, values) => {
    const client = await pool.connect();
    try {
      const result = await (client.query as unknown as Query)(config, values);
      client.release();
      return result;
    } catch (error) {
      // As the original does: a connection whose statement failed is not reused.
      client.release(error as Error);
      throw error;
    }
  }) as Query as typeof pool.query;
}

/** Records a span for each command, including those in a pipeline. Keys can hold names, so they are left out. */
export function traceCommands(client: Redis): void {
  const sendCommand = client.sendCommand.bind(client);
  const seen = new WeakSet<object>();
  client.sendCommand = (command, stream) => {
    // The client sends a command again after some connection problems.
    // Commands that set up the connection do not belong to the request that happened to open it.
    if (client.status === 'ready' && activeSpan.getStore() && !seen.has(command)) {
      seen.add(command);
      const operation = command.name.toUpperCase();
      // The caller handles the failure of the command itself.
      traced(operation, { 'db.system.name': 'redis', 'db.operation.name': operation }, () => command.promise).catch(() => {});
    }
    return sendCommand(command, stream);
  };
}
