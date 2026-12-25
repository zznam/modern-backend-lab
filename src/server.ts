/**
 * Modern Backend Engineering Mastery Lab - Master Server
 * Integrates:
 * - RESTful APIs & Idempotency
 * - WebSockets for real-time bi-directional protocols
 * - Prometheus Metrics (/metrics)
 * - Distributed Tracing & Structured Logging
 * - Interactive Experiment Orchestrator
 * - Admission control: per-client rate limits, event-loop load shedding, experiment deadlines
 */
import express, { type ErrorRequestHandler, type Request } from 'express';
import { existsSync, readFileSync } from 'node:fs';
import { workbenchRouter } from './workbench/router.js';
import { playgroundRouter } from './playground/router.js';
import { catalog as artifactTools } from '../public/artifact-tools/catalog.js';
import { experimentControls, experimentInput, EXPERIMENT_PARAM_BOUNDS, InputError, knownKeys, objectInput, queryInteger, stringInput } from './http-validation.js';
import { createServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Observability
import { baseLogger, ContextLogger, traceStorage } from './04-devops-reliability/observability/logger.js';
import {
  ordersStored,
  orderIdempotencyRecords,
  httpRequestsTotal,
  httpRequestDurationSeconds,
  dbPoolConnections,
  httpRequestsRejectedTotal,
  experimentRunsTotal,
  experimentDurationSeconds,
  wsConnectionsActive,
  wsEventsTotal,
  eventLoopLagMs,
  otelSpansTotal,
  rateLimitStoreFallbackTotal,
  experimentJobsQueued,
  eventStreamSubscribers,
  sloBurnRate, latencyOutcomes,
  scrapeRegistry,
} from './04-devops-reliability/observability/metrics.js';
import { DistributedTracer } from './04-devops-reliability/observability/tracer.js';
import { reviveOrderNumber } from './02-api-security-db/rest-standards/order-money.js';
import { MemoryDiagnostics } from './01-runtime-systems/memory-gc/memory-leak-lab.js';
import { StorageFullError } from './02-api-security-db/rest-standards/idempotency.js';
import { OrderDatabase, orderIdPattern, orderStatuses, orderTag } from './02-api-security-db/rest-standards/rest-controller.js';
import { globalPostgresAdapter, globalRedisAdapter } from './02-api-security-db/adapters/dual-mode-adapters.js';
import { globalShutdownCoordinator } from './04-devops-reliability/resilience/graceful-shutdown.js';

// Platform
import { loadRuntimeConfig } from './platform/config.js';
import { securityHeaders } from './platform/security-headers.js';
import { staticAssets } from './platform/static-assets.js';
import { createRateLimiter } from './platform/rate-limit.js';
import { createEventLoopLagSampler, createLoadShedder } from './platform/load-shedder.js';
import { shouldExport, traceContext } from './platform/trace-context.js';
import { sendProblem, type ProblemType } from './platform/problem-details.js';
import { createWebSocketGuard } from './platform/websocket-guard.js';
import { buildOpenApiDocument } from './platform/openapi.js';
import { compression } from './platform/compression.js';
import { OtlpTraceExporter, SpanKind, SpanStatus, nowUnixNano } from './platform/otlp-exporter.js';
import { SloTracker } from './platform/slo-tracker.js';
import { EventStreamHub } from './platform/event-stream.js';
import { DependencyMonitor } from './platform/readiness.js';
import { RedisBucketStore } from './platform/redis-bucket-store.js';
import { EXPERIMENTS, TRACKS, experimentFields, findExperiment } from './experiments/registry.js';
import { ExperimentRunner } from './experiments/runner.js';
import { ExperimentJobQueue, IdempotencyConflictError } from './experiments/jobs.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

// Invalid configuration stops the process here, listing every problem at once.
const config = loadRuntimeConfig();
const globalOrderDb = new OrderDatabase(undefined, config.ordersMaxStored);

const app = express();
const server = createServer(app);
// Slowloris protection: bound how long a client may take to send headers and a whole request.
server.headersTimeout = config.http.headersTimeoutMs;
server.requestTimeout = config.http.requestTimeoutMs;
server.keepAliveTimeout = config.http.keepAliveTimeoutMs;
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });
app.disable('x-powered-by');
if (config.trustProxyHops > 0) app.set('trust proxy', config.trustProxyHops);

function packageVersion(): string {
  try { return JSON.parse(readFileSync(path.join(projectRoot, 'package.json'), 'utf8')).version ?? '0.0.0'; } catch { return '0.0.0'; }
}

const traceExporter = config.tracing.endpoint ? new OtlpTraceExporter({
  ...config.tracing,
  endpoint: config.tracing.endpoint,
  serviceVersion: packageVersion(),
  onResult: (result, count) => otelSpansTotal.inc({ result }, count),
}) : null;
const sloTracker = new SloTracker(config.slo.targetBasisPoints / 10000, Date.now, config.slo.latencyMs);
const eventHub = new EventStreamHub(config.events);

const isProbe = (req: Request) => req.path === '/api/v1/health' || req.path === '/api/v1/ready' || req.path === '/metrics';
const isApi = (req: Request) => req.path.startsWith('/api/');

const lagSampler = createEventLoopLagSampler();
const loadShedder = createLoadShedder({
  enabled: config.loadShedding.enabled,
  maxLagMs: config.loadShedding.maxEventLoopLagMs,
  sampler: lagSampler,
  // Probes must keep answering while shedding, and static files are cheap to serve.
  exempt: req => isProbe(req) || !isApi(req),
  onShed: () => httpRequestsRejectedTotal.inc({ reason: 'overloaded' }),
});
const rateLimiter = createRateLimiter({
  burst: config.rateLimit.burst,
  refillPerSecond: config.rateLimit.refillPerSecond,
  maxClients: config.rateLimit.maxClients,
  skip: req => !config.rateLimit.enabled || isProbe(req) || !isApi(req),
  onReject: () => httpRequestsRejectedTotal.inc({ reason: 'rate_limited' }),
  store: config.rateLimit.store === 'redis' ? new RedisBucketStore(globalRedisAdapter) : undefined,
  onStoreFallback: () => rateLimitStoreFallbackTotal.inc(),
});
const experimentRunner = new ExperimentRunner({
  ...config.experiments,
  onFinish: (entry, computeSeconds) => {
    experimentRunsTotal.inc({ experiment: entry.experimentId, outcome: entry.outcome, cache: entry.cache ?? 'NONE' });
    if (computeSeconds !== null) experimentDurationSeconds.observe({ experiment: entry.experimentId }, computeSeconds);
    eventHub.publish('run', entry);
  },
});
const jobQueue = new ExperimentJobQueue(experimentRunner, {
  ...config.jobs,
  onChange: job => {
    experimentJobsQueued.set(jobQueue?.queuedCount() ?? 0);
    // Results can be large; subscribers fetch them from the job URL.
    const { result: _result, ...summary } = job;
    eventHub.publish('job', { ...summary, url: `/api/experiments/jobs/${job.id}` });
  },
});
globalShutdownCoordinator.onDrainStart(() => eventHub.closeAll());
const wsGuard = createWebSocketGuard(wss, {
  ...config.websocket,
  onEvent: event => {
    if (event === 'opened') wsConnectionsActive.inc();
    else if (event === 'closed') wsConnectionsActive.dec();
    else wsEventsTotal.inc({ event });
  },
});

app.use(traceContext(config.tracing.sampleRatio));

// Tracing and Metrics Middleware
app.use((req, res, next) => {
  const incomingId = req.headers['x-correlation-id'];
  // Without a caller-supplied ID, the W3C trace ID doubles as the correlation ID, so logs and traces join.
  const correlationId = typeof incomingId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(incomingId)
    ? incomingId : res.locals.trace?.traceId ?? DistributedTracer.generateTraceId();
  res.setHeader('X-Correlation-ID', correlationId);

  const start = performance.now();
  if (globalShutdownCoordinator.isDraining()) {
    res.setHeader('Connection', 'close');
    sendProblem(req, res, 503, 'shutting-down', 'Server is shutting down');
    return;
  }
  globalShutdownCoordinator.trackRequestStart();

  const startNano = nowUnixNano();
  let completed = false;
  const onComplete = () => {
    if (completed) return;
    completed = true;
    globalShutdownCoordinator.trackRequestEnd();
    const duration = (performance.now() - start) / 1000;
    // Route templates, not raw paths, keep metric and span cardinality bounded.
    const route = req.route ? req.baseUrl + req.route.path : res.statusCode === 404 ? 'unmatched' : 'static';
    const status = res.writableFinished ? res.statusCode : 499;
    httpRequestsTotal.inc({ method: req.method, route, status_code: status });
    // An event stream lasts as long as its client stays, which says nothing about latency.
    const stream = String(res.getHeader('Content-Type') ?? '').startsWith('text/event-stream');
    if (!stream) {
      httpRequestDurationSeconds.observe({
        labels: { method: req.method, route }, value: duration,
        exemplarLabels: res.locals.trace && shouldExport(res.locals.trace, status) ? { trace_id: res.locals.trace.traceId } : {},
      });
    }
    if (isApi(req) && !isProbe(req)) {
      const experiment = route === '/api/experiments/run' || route === '/api/experiments/:id/result';
      const outcome = sloTracker.record(status, stream || experiment ? undefined : duration * 1000);
      if (outcome) latencyOutcomes.inc({ outcome });
    }

    const trace = res.locals.trace;
    if (traceExporter && trace && shouldExport(trace, status)) {
      for (const child of trace.children) traceExporter.record(child);
      traceExporter.record({
        traceState: trace.traceState,
        traceId: trace.traceId, spanId: trace.spanId, parentSpanId: trace.parentSpanId,
        name: `${req.method} ${route}`, kind: SpanKind.SERVER, startTimeUnixNano: startNano, endTimeUnixNano: nowUnixNano(),
        attributes: { 'http.request.method': req.method, 'http.route': route, 'url.path': req.path, 'http.response.status_code': status, 'correlation.id': correlationId },
        status: status >= 500 ? SpanStatus.ERROR : SpanStatus.UNSET,
      });
    }
    if (config.accessLog.enabled) {
      const durationMs = Math.round(duration * 100000) / 100;
      const entry = {
        method: req.method, path: req.path, route, status, durationMs, correlationId, traceId: trace?.traceId,
        clientIp: req.ip, userAgent: req.headers['user-agent'],
      };
      if (status >= 500) baseLogger.error(entry, 'request failed');
      else if (durationMs >= config.accessLog.slowRequestMs) baseLogger.warn(entry, 'slow request');
      else baseLogger.info(entry, 'request completed');
    }
  };
  res.once('finish', onComplete);
  res.once('close', onComplete);

  traceStorage.run({ correlationId, traceId: res.locals.trace?.traceId, spanId: res.locals.trace?.spanId }, () => next());
});

if (config.compression.enabled) app.use(compression({ thresholdBytes: config.compression.thresholdBytes }));
app.use(securityHeaders({ hsts: config.hsts }));
app.use(loadShedder);
app.use(rateLimiter);
app.post('/api/v1/orders', express.json({ limit: '64kb', reviver: reviveOrderNumber }));
app.use(express.json({ limit: '64kb' }));
// The compiled server has the built pages beside it. From source, serve the source pages.
const builtPages = path.join(__dirname, 'public');
app.use(...staticAssets(existsSync(builtPages) ? builtPages : path.join(projectRoot, 'public')));
app.use('/api/workbench', workbenchRouter);
app.use('/api/playground', playgroundRouter);
app.get('/api/artifact-tools', (_req, res) => res.json({ tools: artifactTools }));

// ========================================================
// HEALTH & OBSERVABILITY ENDPOINTS
// ========================================================
app.get('/api/v1/health', (req, res) => {
  res.json({
    status: 'HEALTHY',
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
    memory: MemoryDiagnostics.getReport(),
  });
});

const dependencyMonitor = new DependencyMonitor({
  postgres: { service: 'PostgreSQL', required: true, check: () => globalPostgresAdapter.healthCheck() },
  // Rate limits fall back to this process and only the live Redis labs fail, so the API can serve without it.
  redis: { service: 'Redis', required: false, check: () => globalRedisAdapter.healthCheck() },
});

app.get('/api/v1/ready', async (req, res) => {
  const { dependencies, serving, degraded } = await dependencyMonitor.report();
  // An overloaded instance reports not-ready so the load balancer sends traffic elsewhere until it recovers.
  const overloaded = loadShedder.overloaded();
  res.status(serving && !overloaded ? 200 : 503).json({
    status: overloaded ? 'OVERLOADED' : degraded ? 'DEGRADED' : 'READY',
    load: {
      eventLoopLagMs: Math.round(loadShedder.lagMs() * 100) / 100,
      maxEventLoopLagMs: config.loadShedding.maxEventLoopLagMs,
      sheddingEnabled: config.loadShedding.enabled,
      activeExperiments: experimentRunner.activeRuns(),
      queuedJobs: jobQueue.queuedCount(),
      openWebSockets: wsGuard.openConnections(),
      eventSubscribers: eventHub.subscriberCount(),
    },
    deployment: {
      id: process.env.VERCEL_DEPLOYMENT_ID || null,
      commitSha: process.env.VERCEL_GIT_COMMIT_SHA || null,
    },
    adapters: dependencies,
  });
});

app.get('/api/v1/slo', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ...sloTracker.snapshot(), tracing: traceExporter ? { endpoint: 'configured', ...traceExporter.getStats() } : { endpoint: null } });
});

app.get('/metrics', async (req, res) => {
  ordersStored.set(globalOrderDb.count());
  orderIdempotencyRecords.set(globalOrderDb.keyCount());
  for (const [state, count] of Object.entries(globalPostgresAdapter.poolStats() ?? {})) dbPoolConnections.set({ state }, count);
  eventLoopLagMs.set(lagSampler.lagMs());
  eventStreamSubscribers.set(eventHub.subscriberCount());
  for (const window of sloTracker.snapshot().windows) sloBurnRate.set({ window: window.window }, window.burnRate);
  const registry = scrapeRegistry(req.accepts(['text/plain', 'application/openmetrics-text']) === 'application/openmetrics-text');
  res.vary('Accept');
  res.setHeader('Content-Type', registry.contentType);
  res.send(await registry.metrics());
});

let openApiDocument: ReturnType<typeof buildOpenApiDocument> | undefined;
app.get('/api/openapi.json', (req, res) => {
  if (!openApiDocument) {
    openApiDocument = buildOpenApiDocument(packageVersion());
  }
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json(openApiDocument);
});

app.get('/api/telemetry/trace', (req, res) => {
  res.json(DistributedTracer.simulateDistributedOrderTrace());
});

// ========================================================
// REST API WITH PAGINATION & IDEMPOTENCY
// ========================================================
app.get('/api/v1/orders', (req, res) => {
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
    return res.json(globalOrderDb.getWithCursorPagination(cursor || null, limit, status as string));
  }
  res.json(globalOrderDb.getWithOffsetPagination(offset, limit, status as string));
});

app.post('/api/v1/orders', (req, res) => {
  knownKeys(objectInput(req.body, 'Order'), 'order', ['customerName', 'amount', 'amountMinor', 'currency']);
  const idempotencyKey = req.headers['idempotency-key'];
  if (idempotencyKey !== undefined) stringInput(idempotencyKey, 'Idempotency-Key', 200);
  try {
    const result = globalOrderDb.createOrder(req.body, idempotencyKey as string | undefined);
    if (result.idempotentReplay) {
      res.setHeader('X-Cache', 'IDEMPOTENT-HIT');
    }
    res.setHeader('Cache-Control', 'private, no-cache, no-transform');
    res.setHeader('ETag', orderTag(result.order));
    res.status(result.statusCode).json(result.order);
  } catch (err: any) {
    if (err instanceof StorageFullError) return sendProblem(req, res, 507, 'storage-full', err.message);
    if (err.message.includes('409 Conflict')) {
      return sendProblem(req, res, 409, 'conflict', err.message);
    }
    sendProblem(req, res, 422, 'unprocessable', err.message);
  }
});

app.get('/api/v1/orders/:id', (req, res) => {
  const { id } = req.params;
  if (!orderIdPattern.test(id)) throw new InputError('id must look like ord_000123');
  const order = globalOrderDb.getById(id);
  if (!order) return sendProblem(req, res, 404, 'not-found', `Order ${id} does not exist`);
  // Keep the strong validator usable for If-Match regardless of compression settings.
  res.setHeader('Cache-Control', 'private, no-cache, no-transform');
  res.setHeader('ETag', orderTag(order));
  res.json(order);
});

app.patch('/api/v1/orders/:id', (req, res) => {
  const { id } = req.params;
  if (!orderIdPattern.test(id)) throw new InputError('id must look like ord_000123');
  knownKeys(objectInput(req.body, 'Order update'), 'order update', ['status']);
  if (!orderStatuses.includes(req.body.status)) {
    throw new InputError('Provide only status, one of PENDING, PROCESSING, COMPLETED or CANCELLED');
  }
  const result = globalOrderDb.changeStatus(id, req.body.status, req.headers['if-match']);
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

// ========================================================
// MASTER EXPERIMENTS EXECUTION DISPATCHER
// ========================================================
// Numeric control bounds the dispatcher enforces, so clients can validate before submitting.
app.get('/api/experiments/controls', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json({ params: experimentControls() });
});

// The catalog is generated from the registry the dispatcher uses, so it cannot drift from it.
app.get('/api/experiments', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json({
    tracks: TRACKS,
    limits: { maxConcurrent: config.experiments.maxConcurrent, timeoutMs: config.experiments.timeoutMs },
    experiments: [...EXPERIMENTS.values()].map(experiment => ({
      id: experiment.id,
      track: experiment.track,
      trackName: TRACKS[experiment.track],
      title: experiment.title,
      deterministic: experiment.deterministic,
      controls: experiment.controls.map(name => {
        const [min, max] = EXPERIMENT_PARAM_BOUNDS[name];
        return { name, type: 'integer', min, max };
      }),
      resultUrl: experiment.deterministic ? `/api/experiments/${experiment.id}/result` : null,
    })),
  });
});

app.get('/api/experiments/history', (req, res) => {
  knownKeys(req.query, 'history query', ['limit']);
  const limit = queryInteger(req.query.limit, 'limit', 50, 1, config.experiments.historySize);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ runs: experimentRunner.recent(limit), activeRuns: experimentRunner.activeRuns(), cachedResults: experimentRunner.cachedResults() });
});

async function respondWithRun(req: Request, res: express.Response, experimentId: string, params: Record<string, any>, cacheable: boolean) {
  const definition = findExperiment(experimentId);
  // Unknown IDs are refused before admission control, so they never occupy a slot or earn a 429.
  if (!definition) return sendProblem(req, res, 404, 'not-found', `Unknown experimentId: ${experimentId}`);
  const correlationId = String(res.getHeader('X-Correlation-ID'));
  const spanStart = nowUnixNano();
  const trace = res.locals.trace;
  const outcome = await experimentRunner.run(definition, params, { correlationId, traceId: trace?.traceId, traceExported: Boolean(traceExporter && trace?.sampled) });
  if (traceExporter && trace) {
    trace.children.push({
      traceState: trace.traceState,
      traceId: trace.traceId, spanId: DistributedTracer.generateSpanId(), parentSpanId: trace.spanId,
      name: `experiment ${definition.id}`, kind: SpanKind.INTERNAL, startTimeUnixNano: spanStart, endTimeUnixNano: nowUnixNano(),
      attributes: { 'experiment.id': definition.id, 'experiment.outcome': outcome.kind, 'experiment.cache': outcome.kind === 'ok' ? outcome.cache : undefined },
      status: outcome.kind === 'ok' ? SpanStatus.OK : outcome.kind === 'busy' ? SpanStatus.UNSET : SpanStatus.ERROR,
    });
  }
  const problem = (status: number, type: ProblemType, detail: string, extensions?: Record<string, unknown>) =>
    sendProblem(req, res, status, type, detail, extensions);
  switch (outcome.kind) {
    case 'busy':
      httpRequestsRejectedTotal.inc({ reason: 'concurrency_limit' });
      res.setHeader('Retry-After', '1');
      return problem(429, 'concurrency-limit', `${config.experiments.maxConcurrent} experiments are already running. Try again shortly.`);
    case 'timeout':
      return problem(504, 'experiment-timeout', `Experiment ${experimentId} exceeded its ${outcome.timeoutMs} ms deadline`);
    case 'error':
      ContextLogger.error('Experiment failed', outcome.error, { experimentId });
      return problem(500, 'internal', 'Experiment failed', { correlationId });
    case 'ok':
      res.setHeader('X-Cache', outcome.cache);
      if (definition.deterministic) res.setHeader('ETag', outcome.etag);
      if (cacheable) res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
      return res.json(outcome.body);
  }
}

function fieldsForExperiment(id: string) {
  const definition = findExperiment(id);
  return definition && experimentFields(definition);
}

app.post('/api/experiments/run', async (req, res) => {
  const { experimentId, params } = experimentInput(req.body, fieldsForExperiment);
  await respondWithRun(req, res, experimentId, params, false);
});

// Live feed of experiment runs and job state changes, resumable with Last-Event-ID.
app.get('/api/experiments/events', eventHub.handle);

// Queued alternative to /run: 202 Accepted now, the result at the job URL once a slot frees.
app.post('/api/experiments/jobs', (req, res) => {
  const { experimentId, params } = experimentInput(req.body, fieldsForExperiment);
  const definition = findExperiment(experimentId);
  if (!definition) return sendProblem(req, res, 404, 'not-found', `Unknown experimentId: ${experimentId}`);
  const idempotencyKey = req.headers['idempotency-key'];
  if (idempotencyKey !== undefined) stringInput(idempotencyKey, 'Idempotency-Key', 200);
  let submitted;
  try {
    submitted = jobQueue.submit(definition, params, String(res.getHeader('X-Correlation-ID')), idempotencyKey as string | undefined);
  } catch (err) {
    if (err instanceof IdempotencyConflictError) return sendProblem(req, res, 422, 'unprocessable', err.message);
    throw err;
  }
  if (!submitted) {
    httpRequestsRejectedTotal.inc({ reason: 'job_queue_full' });
    res.setHeader('Retry-After', '5');
    return sendProblem(req, res, 429, 'concurrency-limit', `The job queue is full (${config.jobs.maxQueued} waiting). Try again shortly.`);
  }
  const location = `/api/experiments/jobs/${submitted.job.id}`;
  res.setHeader('Location', location);
  res.setHeader('Retry-After', '1');
  if (!submitted.created) res.setHeader('X-Idempotent-Replay', 'true');
  res.status(202).json({ job: submitted.job, url: location });
});

app.get('/api/experiments/jobs/:id', (req, res) => {
  const job = /^[0-9a-f-]{36}$/.test(req.params.id) ? jobQueue.get(req.params.id) : undefined;
  if (!job) return sendProblem(req, res, 404, 'not-found', 'No such job; finished jobs expire');
  res.setHeader('Cache-Control', 'no-store');
  if (job.status === 'queued' || job.status === 'running') res.setHeader('Retry-After', '1');
  res.json({ job });
});

// Deterministic results are pure functions of their controls, so they are safe to serve over GET
// and cache in browsers and CDNs. Experiments with side effects stay POST-only.
app.get('/api/experiments/:id/result', async (req, res) => {
  const definition = findExperiment(req.params.id);
  if (!definition) return sendProblem(req, res, 404, 'not-found', `Unknown experimentId: ${req.params.id}`);
  if (!definition.deterministic) {
    res.setHeader('Allow', 'POST');
    return sendProblem(req, res, 405, 'method-not-allowed', `${definition.id} has side effects; run it with POST /api/experiments/run`);
  }
  const params: Record<string, number> = {};
  for (const [name, value] of Object.entries(req.query)) {
    if (!definition.controls.includes(name)) throw new InputError(`${name} is not a control of ${definition.id}; expected ${definition.controls.join(', ')}`);
    const [min, max] = EXPERIMENT_PARAM_BOUNDS[name];
    params[name] = queryInteger(value, name, min, min, max);
  }
  const validated = experimentInput({ experimentId: definition.id, params }, fieldsForExperiment);
  await respondWithRun(req, res, definition.id, validated.params, true);
});

// WebSocket Echo & Real-Time Stream
wss.on('connection', (ws: WebSocket) => {
  ws.on('error', err => ContextLogger.warn('WebSocket connection error', { message: err.message }));
  if (globalShutdownCoordinator.isDraining()) {
    ws.close(1012, 'Server is shutting down');
    return;
  }
  const guarded = wsGuard.accept(ws);
  if (!guarded) return;
  ws.send(JSON.stringify({ type: 'WELCOME', message: 'Connected to Modern Backend Lab WebSocket' }));

  ws.on('message', (message: string) => {
    if (!guarded.admitMessage()) return;
    try {
      const data = JSON.parse(message.toString());
      ws.send(JSON.stringify({ type: 'ACK', echo: data, timestamp: Date.now() }));
    } catch {
      ws.send(JSON.stringify({ type: 'RAW_ECHO', data: message.toString() }));
    }
  });
});

app.use((req, res) => sendProblem(req, res, 404, 'not-found', 'Not found'));
const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  const status = err instanceof InputError ? 400 : [400, 413, 415].includes(err.status) ? err.status : 500;
  if (status === 500) ContextLogger.error('HTTP request failed', err);
  const type: ProblemType = status === 413 ? 'payload-too-large' : status === 415 ? 'unsupported-media-type' : status === 400 ? 'invalid-input' : 'internal';
  sendProblem(req, res, status, type, status === 500 ? 'Internal server error' : status === 413 ? 'Request body too large' : err.message);
};
app.use(errorHandler);

globalShutdownCoordinator.registerHook('HTTP and WebSocket teardown', async () => {
  wsGuard.stop();
  lagSampler.stop();
  for (const ws of wss.clients) ws.terminate();
  await new Promise<void>((resolve, reject) => wss.close(err => err ? reject(err) : resolve()));
  await new Promise<void>((resolve, reject) => {
    server.close(err => err ? reject(err) : resolve());
    server.closeAllConnections();
  });
});
if (traceExporter) globalShutdownCoordinator.registerHook('Trace export flush', () => traceExporter.shutdown(), 3000);
globalShutdownCoordinator.registerHook('PostgreSQL pool teardown', () => globalPostgresAdapter.close());
globalShutdownCoordinator.registerHook('Redis client teardown', () => globalRedisAdapter.close());

export async function startServer(port = config.port, host = config.host): Promise<void> {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT must be an integer between 0 and 65535');
  await Promise.all([globalPostgresAdapter.initSchema(), globalRedisAdapter.connect()]);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  ContextLogger.info(`Backend Lab listening at http://${host}:${actualPort}`, {
    postgres: process.env.DATABASE_URL ? 'live' : 'in-memory',
    redis: process.env.REDIS_URL ? 'live' : 'in-memory',
    rateLimitStore: config.rateLimit.store,
  });
  if (process.env.NODE_ENV === 'production' && config.rateLimit.enabled && config.rateLimit.store === 'memory') {
    ContextLogger.warn('Rate limits apply per process. Set REDIS_URL to share one limit between replicas.');
  }
}

async function shutdown(signal: 'SIGTERM' | 'SIGINT'): Promise<void> {
  const result = await globalShutdownCoordinator.triggerShutdown(signal);
  ContextLogger.info('Shutdown finished', { ...result });
  process.exit(result.success ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  startServer().catch(async err => {
    ContextLogger.error('Server startup failed', err);
    await Promise.allSettled([globalPostgresAdapter.close(), globalRedisAdapter.close()]);
    process.exitCode = 1;
  });
}

export { app, server };
// Function hosts must receive the HTTP server so its WebSocket upgrade listener
// is preserved alongside the Express request handler.
export default server;
