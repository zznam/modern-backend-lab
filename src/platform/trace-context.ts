/**
 * W3C Trace Context propagation and Server-Timing.
 *
 * An incoming `traceparent` is continued: the response carries the same trace ID with a new span
 * ID for this server, so the caller's tracing backend can stitch the hop into its trace. Without
 * one, a new trace starts here. `Server-Timing` reports the time spent in this process, which
 * browser developer tools display next to network timings.
 */
import type { RequestHandler } from 'express';
import { DistributedTracer } from '../04-devops-reliability/observability/tracer.js';

declare module 'express-serve-static-core' {
  interface Locals {
    trace?: { traceId: string; spanId: string; parentSpanId: string | null };
  }
}

export function traceContext(): RequestHandler {
  return (req, res, next) => {
    const header = req.headers.traceparent;
    const parent = typeof header === 'string' ? DistributedTracer.parseTraceparent(header.trim().toLowerCase()) : null;
    const traceId = parent?.traceId ?? DistributedTracer.generateTraceId();
    const spanId = DistributedTracer.generateSpanId();
    res.locals.trace = { traceId, spanId, parentSpanId: parent?.parentSpanId ?? null };
    res.setHeader('traceparent', DistributedTracer.createTraceparent(traceId, spanId));

    const start = process.hrtime.bigint();
    const writeHead = res.writeHead;
    // Headers are final only at writeHead, which is the last moment the elapsed time can be added.
    res.writeHead = function patchedWriteHead(this: typeof res, ...args: Parameters<typeof writeHead>) {
      if (!this.headersSent) {
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        const existing = this.getHeader('Server-Timing');
        const entry = `app;dur=${ms.toFixed(2)}`;
        this.setHeader('Server-Timing', existing ? `${existing}, ${entry}` : entry);
      }
      return writeHead.apply(this, args);
    } as typeof writeHead;
    next();
  };
}
