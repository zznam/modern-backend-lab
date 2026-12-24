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
import { readFileSync } from 'node:fs';
import { workbenchRouter } from './workbench/router.js';
import { playgroundRouter } from './playground/router.js';
import { catalog as artifactTools } from '../public/artifact-tools/catalog.js';
import { experimentControls, experimentInput, EXPERIMENT_PARAM_BOUNDS, InputError, knownKeys, objectInput, queryInteger, stringInput } from './http-validation.js';
import { createServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Observability
import { ContextLogger, traceStorage } from './04-devops-reliability/observability/logger.js';
import {
  metricsRegistry,
  ordersStored,
  orderIdempotencyRecords,
  httpRequestsTotal,
  httpRequestDurationSeconds,
  httpRequestsRejectedTotal,
  experimentRunsTotal,
  experimentDurationSeconds,
  wsConnectionsActive,
  wsEventsTotal,
  eventLoopLagMs,
  getPrometheusMetricsText,
} from './04-devops-reliability/observability/metrics.js';
import { DistributedTracer } from './04-devops-reliability/observability/tracer.js';
import { MemoryDiagnostics } from './01-runtime-systems/memory-gc/memory-leak-lab.js';
import { StorageFullError } from './02-api-security-db/rest-standards/idempotency.js';
import { OrderDatabase, orderTag } from './02-api-security-db/rest-standards/rest-controller.js';
import { globalPostgresAdapter, globalRedisAdapter } from './02-api-security-db/adapters/dual-mode-adapters.js';
import { globalShutdownCoordinator } from './04-devops-reliability/resilience/graceful-shutdown.js';

// Platform
import { loadRuntimeConfig } from './platform/config.js';
import { securityHeaders } from './platform/security-headers.js';
import { createRateLimiter } from './platform/rate-limit.js';
import { createEventLoopLagSampler, createLoadShedder } from './platform/load-shedder.js';
import { traceContext } from './platform/trace-context.js';
import { sendProblem, type ProblemType } from './platform/problem-details.js';
import { createWebSocketGuard } from './platform/websocket-guard.js';
import { buildOpenApiDocument } from './platform/openapi.js';
import { EXPERIMENTS, TRACKS, experimentFields, findExperiment } from './experiments/registry.js';
import { ExperimentRunner } from './experiments/runner.js';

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
});
const experimentRunner = new ExperimentRunner({
  ...config.experiments,
  onFinish: (entry, computeSeconds) => {
    experimentRunsTotal.inc({ experiment: entry.experimentId, outcome: entry.outcome, cache: entry.cache ?? 'NONE' });
    if (computeSeconds !== null) experimentDurationSeconds.observe({ experiment: entry.experimentId }, computeSeconds);
  },
});
const wsGuard = createWebSocketGuard(wss, {
  ...config.websocket,
  onEvent: event => {
    if (event === 'opened') wsConnectionsActive.inc();
    else if (event === 'closed') wsConnectionsActive.dec();
    else wsEventsTotal.inc({ event });
  },
});

app.use(traceContext());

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

  let completed = false;
  const onComplete = () => {
    if (completed) return;
    completed = true;
    globalShutdownCoordinator.trackRequestEnd();
    const duration = (performance.now() - start) / 1000;
    const route = req.route?.path || (res.statusCode === 404 ? 'unmatched' : 'static');
    httpRequestsTotal.inc({ method: req.method, route, status_code: res.writableFinished ? res.statusCode : 499 });
    httpRequestDurationSeconds.observe({ method: req.method, route }, duration);
  };
  res.once('finish', onComplete);
  res.once('close', onComplete);

  traceStorage.run({ correlationId }, () => next());
});

app.use(securityHeaders({ hsts: config.hsts }));
app.use(loadShedder);
app.use(rateLimiter);
app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(projectRoot, 'public')));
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

app.get('/api/v1/ready', async (req, res) => {
  const [pgHealth, redisHealth] = await Promise.all([
    globalPostgresAdapter.healthCheck(),
    globalRedisAdapter.healthCheck(),
  ]);

  const allHealthy = pgHealth.status !== 'DISCONNECTED' && redisHealth.status !== 'DISCONNECTED';
  // An overloaded instance reports not-ready so the load balancer sends traffic elsewhere until it recovers.
  const overloaded = loadShedder.overloaded();
  res.status(allHealthy && !overloaded ? 200 : 503).json({
    status: overloaded ? 'OVERLOADED' : allHealthy ? 'READY' : 'DEGRADED',
    load: {
      eventLoopLagMs: Math.round(loadShedder.lagMs() * 100) / 100,
      maxEventLoopLagMs: config.loadShedding.maxEventLoopLagMs,
      sheddingEnabled: config.loadShedding.enabled,
      activeExperiments: experimentRunner.activeRuns(),
      openWebSockets: wsGuard.openConnections(),
    },
    deployment: {
      id: process.env.VERCEL_DEPLOYMENT_ID || null,
      commitSha: process.env.VERCEL_GIT_COMMIT_SHA || null,
    },
    adapters: {
      postgres: pgHealth,
      redis: redisHealth,
    },
  });
});

app.get('/metrics', async (req, res) => {
  ordersStored.set(globalOrderDb.count());
  orderIdempotencyRecords.set(globalOrderDb.keyCount());
  eventLoopLagMs.set(lagSampler.lagMs());
  res.setHeader('Content-Type', metricsRegistry.contentType);
  res.send(await getPrometheusMetricsText());
});

let openApiDocument: ReturnType<typeof buildOpenApiDocument> | undefined;
app.get('/api/openapi.json', (req, res) => {
  if (!openApiDocument) {
    let version = '0.0.0';
    try { version = JSON.parse(readFileSync(path.join(projectRoot, 'package.json'), 'utf8')).version ?? version; } catch { /* keep default */ }
    openApiDocument = buildOpenApiDocument(version);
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
  if (status !== undefined && (typeof status !== 'string' || !['PENDING', 'PROCESSING', 'COMPLETED', 'CANCELLED'].includes(status))) {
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
  if (!/^ord_\d{1,12}$/.test(id)) throw new InputError('id must look like ord_000123');
  const order = globalOrderDb.getById(id);
  if (!order) return sendProblem(req, res, 404, 'not-found', `Order ${id} does not exist`);
  res.setHeader('Cache-Control', 'private, no-cache');
  res.setHeader('ETag', orderTag(order));
  res.json(order);
});

app.patch('/api/v1/orders/:id', (req, res) => {
  const { id } = req.params;
  if (!/^ord_\d{1,12}$/.test(id)) throw new InputError('id must look like ord_000123');
  knownKeys(objectInput(req.body, 'Order update'), 'order update', ['status']);
  if (!['PENDING', 'PROCESSING', 'COMPLETED', 'CANCELLED'].includes(req.body.status)) {
    throw new InputError('Provide only status, one of PENDING, PROCESSING, COMPLETED or CANCELLED');
  }
  const result = globalOrderDb.changeStatus(id, req.body.status, req.headers['if-match']);
  switch (result.kind) {
    case 'missing': return sendProblem(req, res, 404, 'not-found', `Order ${id} does not exist`);
    case 'required': return sendProblem(req, res, 428, 'precondition-required', 'Send the order ETag in If-Match');
    case 'stale': return sendProblem(req, res, 412, 'precondition-failed', 'Read the latest order and retry with its ETag');
    case 'forbidden': return sendProblem(req, res, 409, 'conflict', 'Order status transition is not allowed');
    case 'updated':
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
  knownKeys(params, 'params', experimentFields(definition));
  const correlationId = String(res.getHeader('X-Correlation-ID'));
  const outcome = await experimentRunner.run(definition, params, { correlationId });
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

app.post('/api/experiments/run', async (req, res) => {
  const { experimentId, params } = experimentInput(req.body);
  await respondWithRun(req, res, experimentId, params, false);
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
  const validated = experimentInput({ experimentId: definition.id, params });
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
  ContextLogger.info(`Backend Lab listening at http://${host}:${actualPort}`);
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
