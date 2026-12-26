/**
 * W3C Trace Context propagation and Server-Timing.
 *
 * An incoming `traceparent` is continued: the response carries the same trace ID with a new span
 * ID for this server, so the caller's tracing backend can stitch the hop into its trace. Without
 * one, a new trace starts here. `Server-Timing` reports the time spent in this process, which
 * browser developer tools display next to network timings.
 */
import { createHash } from 'node:crypto';
import type { SpanRecord } from './otlp-exporter.js';
import type { RequestHandler } from 'express';
import { DistributedTracer } from '../04-devops-reliability/observability/tracer.js';

declare module 'express-serve-static-core' {
  interface Locals {
    trace?: RequestTrace;
  }
}

interface RequestTrace {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  sampled: boolean;
  traceState?: string;
  children: SpanRecord[];
}

export function sampleRoot(traceId: string, ratio: number): boolean {
  if (ratio === 0 || ratio === 1) return ratio === 1;
  const fraction = createHash('sha256').update(traceId).digest().readUInt32BE(0) / 2 ** 32;
  return fraction < ratio;
}

export function shouldExport(trace: RequestTrace, status: number): boolean {
  return trace.sampled || (trace.parentSpanId === null && status >= 500);
}

// Only continue bounded, non-duplicate vendor entries on a valid incoming trace.
function traceState(header: string | undefined): string | undefined {
  if (!header || header.length > 512) return;
  const entries = header.split(',').map(part => part.trim());
  if (entries.length > 32) return;
  const seen = new Set<string>();
  for (const entry of entries) {
    const match = /^([a-z][a-z0-9_*./-]{0,255}|[a-z0-9][a-z0-9_*./-]{0,240}@[a-z][a-z0-9_*./-]{0,13})=([ -+\x2d-<>-~]{1,256})$/.exec(entry);
    if (!match || seen.has(match[1])) return;
    seen.add(match[1]);
  }
  return entries.join(',');
}

export function traceContext(ratio = 1): RequestHandler {
  return (req, res, next) => {
    const header = req.headers.traceparent;
    const parent = typeof header === 'string' ? DistributedTracer.parseTraceparent(header.trim().toLowerCase()) : null;
    const traceId = parent?.traceId ?? DistributedTracer.generateTraceId();
    const spanId = DistributedTracer.generateSpanId();
    const sampled = parent?.sampled ?? sampleRoot(traceId, ratio);
    const state = parent ? traceState(req.headers.tracestate as string | undefined) : undefined;
    const trace: RequestTrace = { traceId, spanId, parentSpanId: parent?.parentSpanId ?? null, sampled, traceState: state, children: [] };
    res.locals.trace = trace;
    res.setHeader('traceparent', DistributedTracer.createTraceparent(traceId, spanId, sampled));
    if (state) res.setHeader('tracestate', state);

    const start = process.hrtime.bigint();
    const writeHead = res.writeHead;
    // Headers are final only at writeHead, which is the last moment the elapsed time can be added.
    res.writeHead = function patchedWriteHead(this: typeof res, ...args: Parameters<typeof writeHead>) {
      if (!this.headersSent) {
        if (!sampled && shouldExport(trace, args[0])) {
          this.setHeader('traceparent', DistributedTracer.createTraceparent(traceId, spanId, true));
        }
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        const existing = this.getHeader('Server-Timing');
        const entry = `app;dur=${ms.toFixed(2)}`;
        this.setHeader('Server-Timing', existing ? `${String(existing)}, ${entry}` : entry);
      }
      return writeHead.apply(this, args);
    } as typeof writeHead;
    next();
  };
}
