/**
 * The Three Pillars of Observability - Pillar 2: Metrics
 * Prometheus Registry & Standard RED (Rate, Errors, Duration) Metrics
 */
import client, { type OpenMetricsContentType } from 'prom-client';

// Create a Registry
export const metricsRegistry = new client.Registry();

// Enable default system metrics (CPU, Memory, Event Loop Lag, GC duration)
client.collectDefaultMetrics({
  register: metricsRegistry,
  prefix: 'backend_lab_',
});

// 1. Counter: Total HTTP Requests
export const httpRequestsTotal = new client.Counter({
  name: 'http_requests_total',
  help: 'Total number of HTTP requests processed',
  labelNames: ['method', 'route', 'status_code'],
  registers: [metricsRegistry],
});

// 2. Histogram: Request Duration (p50, p95, p99)
const openMetrics = new client.Registry<OpenMetricsContentType>();
openMetrics.setContentType(client.Registry.OPENMETRICS_CONTENT_TYPE);
export const httpRequestDurationSeconds = new client.Histogram<string>({
  enableExemplars: true,
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route'],
  // Experiments may run for 30 seconds. A percentile above the last bucket is reported as that bucket.
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 15, 30],
  registers: [openMetrics],
});
// Both formats read the same samples. Only OpenMetrics serializes the exemplar.
metricsRegistry.registerMetric(httpRequestDurationSeconds);

export const ordersStored = new client.Gauge({
  name: 'orders_stored',
  help: 'Orders in the store, including seeded records. Replicas that share a database all report the same number',
  registers: [metricsRegistry],
});

export const outboxPending = new client.Gauge({
  name: 'outbox_pending_messages',
  help: 'Order messages not yet published. Replicas that share a database all report the same number',
  registers: [metricsRegistry],
});

export const outboxLagSeconds = new client.Gauge({
  name: 'outbox_lag_seconds',
  help: 'Age of the oldest order message not yet published, or 0 when there is none',
  registers: [metricsRegistry],
});

export const outboxPublishedTotal = new client.Counter({
  name: 'outbox_published_total',
  help: 'Order messages this process published and marked',
  registers: [metricsRegistry],
});

export const orderIdempotencyRecords = new client.Gauge({
  name: 'order_idempotency_records',
  help: 'Unexpired order idempotency keys in the store. Replicas that share a database all report the same number',
  registers: [metricsRegistry],
});

// 3. Gauge: PostgreSQL pool. Without a live pool it has no samples, so zero never looks like "idle".
export const dbPoolConnections = new client.Gauge({
  name: 'db_pool_connections',
  help: 'PostgreSQL pool connections: active (checked out), idle, and requests waiting for one',
  labelNames: ['state'], // 'active' | 'idle' | 'waiting'
  registers: [metricsRegistry],
});

export function scrapeRegistry(useOpenMetrics: boolean) {
  if (!useOpenMetrics) return metricsRegistry;
  // prom-client normalizes counter names in place while serializing OpenMetrics.
  // Keep those writes on a separate view, sharing live samples with the original.
  for (const { name } of metricsRegistry.getMetricsAsArray()) {
    if (openMetrics.getSingleMetric(name)) continue;
    const metric = metricsRegistry.getSingleMetric(name)!;
    openMetrics.registerMetric(metric instanceof client.Counter ? Object.create(metric) : metric);
  }
  return openMetrics;
}

// 5. Counter: requests refused before reaching a route, by reason
export const cspViolationsTotal = new client.Counter({
  name: 'csp_violations_total',
  help: 'Content Security Policy violations that browsers reported, tagged by directive',
  labelNames: ['directive'],
  registers: [metricsRegistry],
});

export const httpRequestsRejectedTotal = new client.Counter({
  name: 'http_requests_rejected_total',
  help: 'Requests refused by admission control, tagged by reason',
  labelNames: ['reason'], // 'rate_limited' | 'overloaded' | 'concurrency_limit'
  registers: [metricsRegistry],
});

// 6. Experiment runs and their duration, by outcome and cache use
export const experimentRunsTotal = new client.Counter({
  name: 'experiment_runs_total',
  help: 'Experiment runs, tagged by experiment, outcome and cache result',
  labelNames: ['experiment', 'outcome', 'cache'],
  registers: [metricsRegistry],
});

export const experimentDurationSeconds = new client.Histogram({
  name: 'experiment_duration_seconds',
  help: 'Time to compute an experiment result, excluding cache hits',
  labelNames: ['experiment'],
  buckets: [0.001, 0.005, 0.025, 0.1, 0.5, 1, 2.5, 5, 10, 30],
  registers: [metricsRegistry],
});

// 7. WebSocket connections and refused messages
export const wsConnectionsActive = new client.Gauge({
  name: 'ws_connections_active',
  help: 'Open WebSocket connections',
  registers: [metricsRegistry],
});

export const wsEventsTotal = new client.Counter({
  name: 'ws_events_total',
  help: 'WebSocket lifecycle events: refused connections, rate-limited messages, heartbeat timeouts',
  labelNames: ['event'],
  registers: [metricsRegistry],
});

// 8. Gauge: current event-loop delay used by load shedding
export const eventLoopLagMs = new client.Gauge({
  name: 'event_loop_lag_ms',
  help: 'Recent p99 event-loop delay in milliseconds, as seen by the load shedder',
  registers: [metricsRegistry],
});

// 9. Trace export outcomes, so a missing collector is visible instead of silent
export const otelSpansTotal = new client.Counter({
  name: 'otel_spans_total',
  help: 'Spans handed to the OTLP exporter, tagged by result: exported, dropped (queue full) or failed (collector error)',
  labelNames: ['result'],
  registers: [metricsRegistry],
});

// 10. Requests limited by this process's buckets because the shared Redis store failed
export const rateLimitStoreFallbackTotal = new client.Counter({
  name: 'rate_limit_store_fallback_total',
  help: 'Rate-limit decisions made locally because the shared bucket store was unavailable',
  registers: [metricsRegistry],
});

// 11. Queued experiment jobs and live event-stream subscribers
export const experimentJobsQueued = new client.Gauge({
  name: 'experiment_jobs_queued',
  help: 'Experiment jobs waiting for a free slot',
  registers: [metricsRegistry],
});

export const eventStreamSubscribers = new client.Gauge({
  name: 'event_stream_subscribers',
  help: 'Open Server-Sent Events connections',
  registers: [metricsRegistry],
});

// 12. Live SLO burn rates, per window, as computed by the in-process tracker
export const sloBurnRate = new client.Gauge({
  name: 'slo_burn_rate',
  help: 'Error-budget burn rate for the availability SLO, by window (1 means exactly on budget)',
  labelNames: ['window'],
  registers: [metricsRegistry],
});

export const latencyOutcomes = new client.Counter({
  name: 'slo_latency_requests_total',
  help: 'Eligible API requests by latency objective outcome',
  labelNames: ['outcome'],
  registers: [metricsRegistry],
});
for (const outcome of ['fast', 'slow']) latencyOutcomes.inc({ outcome }, 0);

export const slowSubscribersDropped = new client.Counter({
  name: 'slow_subscribers_dropped_total',
  help: 'Subscribers disconnected for exceeding the outbound buffer limit',
  labelNames: ['transport'],
  registers: [metricsRegistry],
});
