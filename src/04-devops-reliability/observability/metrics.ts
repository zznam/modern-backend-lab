/**
 * The Three Pillars of Observability - Pillar 2: Metrics
 * Prometheus Registry & Standard RED (Rate, Errors, Duration) Metrics
 */
import client from 'prom-client';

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
export const httpRequestDurationSeconds = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  registers: [metricsRegistry],
});

// 3. Gauge: Database Pool Active Connections
export const dbPoolActiveConnections = new client.Gauge({
  name: 'db_connection_pool_active',
  help: 'Number of active database connections currently checked out of pool',
  registers: [metricsRegistry],
});

// 4. Counter: Cache Hits & Misses
export const cacheEventsTotal = new client.Counter({
  name: 'cache_events_total',
  help: 'Total cache lookups tagged by hit or miss',
  labelNames: ['result'], // 'hit' | 'miss'
  registers: [metricsRegistry],
});

export async function getPrometheusMetricsText(): Promise<string> {
  return metricsRegistry.metrics();
}

// 5. Counter: requests refused before reaching a route, by reason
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

export const ordersStored = new client.Gauge({
  name: 'orders_stored',
  help: 'Orders in this process, including seeded records',
  registers: [metricsRegistry],
});

export const orderIdempotencyRecords = new client.Gauge({
  name: 'order_idempotency_records',
  help: 'Unexpired order idempotency records in this process',
  registers: [metricsRegistry],
});
