/**
 * Exports finished spans to an OpenTelemetry collector over OTLP/HTTP with JSON encoding.
 *
 * Spans wait in a bounded queue and leave in batches, either when a batch fills or on a timer.
 * When the collector is slow or down, the queue fills and new spans are dropped and counted:
 * tracing never applies backpressure to request handling or grows memory without bound. A
 * failed batch is dropped rather than retried, for the same reason.
 *
 * The JSON shape follows the OTLP specification: trace and span IDs are hex strings, and 64-bit
 * timestamps are decimal strings.
 */
export type AttributeValue = string | number | boolean;

export const SpanKind = { INTERNAL: 1, SERVER: 2, CLIENT: 3 } as const;
export const SpanStatus = { UNSET: 0, OK: 1, ERROR: 2 } as const;

export interface SpanRecord {
  traceId: string;
  traceState?: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  kind: (typeof SpanKind)[keyof typeof SpanKind];
  startTimeUnixNano: bigint;
  endTimeUnixNano: bigint;
  attributes: Record<string, AttributeValue | undefined>;
  status: (typeof SpanStatus)[keyof typeof SpanStatus];
  statusMessage?: string;
}

export interface ExporterStats {
  queued: number;
  exported: number;
  dropped: number;
  failed: number;
}

export interface OtlpExporterOptions {
  endpoint: string;
  serviceName: string;
  serviceVersion?: string;
  maxQueue: number;
  batchSize: number;
  flushIntervalMs: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  onResult?: (result: 'exported' | 'dropped' | 'failed', count: number) => void;
}

/** Wall-clock time in nanoseconds with sub-millisecond precision. */
export function nowUnixNano(): bigint {
  return BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6));
}

function encodeAttributes(attributes: Record<string, AttributeValue | undefined>) {
  return Object.entries(attributes).filter(([, value]) => value !== undefined).map(([key, value]) => ({
    key,
    value: typeof value === 'boolean' ? { boolValue: value }
      : typeof value === 'number' ? (Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value })
        : { stringValue: value },
  }));
}

export class OtlpTraceExporter {
  private queue: SpanRecord[] = [];
  private readonly stats: ExporterStats = { queued: 0, exported: 0, dropped: 0, failed: 0 };
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | null = null;
  private stopped = false;

  constructor(private readonly options: OtlpExporterOptions) {
    this.timer = setInterval(() => { void this.flush(); }, options.flushIntervalMs);
    this.timer.unref();
  }

  record(span: SpanRecord): void {
    if (this.stopped || this.queue.length >= this.options.maxQueue) {
      this.stats.dropped++;
      this.options.onResult?.('dropped', 1);
      return;
    }
    this.queue.push(span);
    if (this.queue.length >= this.options.batchSize) void this.flush();
  }

  getStats(): ExporterStats {
    return { ...this.stats, queued: this.queue.length };
  }

  /** Sends everything queued so far, one batch at a time. Concurrent callers share the same run. */
  flush(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    if (this.queue.length === 0) return Promise.resolve();
    this.inFlight = (async () => {
      try {
        while (this.queue.length > 0) await this.send(this.queue.splice(0, this.options.batchSize));
      } finally {
        this.inFlight = null;
      }
    })();
    return this.inFlight;
  }

  /** Stops the timer, refuses new spans and makes a last attempt to deliver the queue. */
  async shutdown(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.flush();
  }

  encode(spans: SpanRecord[]) {
    return {
      resourceSpans: [{
        resource: { attributes: encodeAttributes({ 'service.name': this.options.serviceName, 'service.version': this.options.serviceVersion, 'telemetry.sdk.language': 'nodejs' }) },
        scopeSpans: [{
          scope: { name: 'modern-backend-lab/http' },
          spans: spans.map(span => ({
            traceId: span.traceId,
            traceState: span.traceState,
            spanId: span.spanId,
            ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
            name: span.name,
            kind: span.kind,
            startTimeUnixNano: span.startTimeUnixNano.toString(),
            endTimeUnixNano: span.endTimeUnixNano.toString(),
            attributes: encodeAttributes(span.attributes),
            status: { code: span.status, ...(span.statusMessage ? { message: span.statusMessage } : {}) },
          })),
        }],
      }],
    };
  }

  private async send(batch: SpanRecord[]): Promise<void> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    try {
      const response = await fetchImpl(this.options.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(this.encode(batch)),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10000),
      });
      await response.arrayBuffer().catch(() => undefined);
      if (!response.ok) throw new Error(`Collector answered ${response.status}`);
      this.stats.exported += batch.length;
      this.options.onResult?.('exported', batch.length);
    } catch {
      this.stats.failed += batch.length;
      this.options.onResult?.('failed', batch.length);
    }
  }
}
