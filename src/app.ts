import express, { type ErrorRequestHandler } from 'express';
import { existsSync } from 'node:fs';
import { workbenchRouter } from './workbench/router.js';
import { playgroundRouter } from './playground/router.js';
import { problemRouter } from './routes/problems.js';
import { InputError } from './http-validation.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { baseLogger, ContextLogger, traceStorage } from './04-devops-reliability/observability/logger.js';
import { httpRequestsTotal, httpRequestDurationSeconds, latencyOutcomes } from './04-devops-reliability/observability/metrics.js';
import { DistributedTracer } from './04-devops-reliability/observability/tracer.js';
import { reviveOrderNumber } from './02-api-security-db/rest-standards/order-money.js';
import { securityHeaders } from './platform/security-headers.js';
import { withActiveSpan } from './platform/storage-spans.js';
import { shouldExport, traceContext } from './platform/trace-context.js';
import { sendProblem, type ProblemType } from './platform/problem-details.js';
import { compression } from './platform/compression.js';
import { SpanKind, SpanStatus, nowUnixNano } from './platform/otlp-exporter.js';
import { staticAssets } from './platform/static-assets.js';
import { type RuntimeConfig } from './platform/config.js';
import { DependencyUnavailableError } from './storage/postgres-errors.js';
import { identifyCaller } from './platform/auth/access.js';
import type { DeclaredRoute } from './routes/api-routes.js';
import { createRuntime, type AppDependencies } from './app-runtime.js';
import { healthRouter } from './routes/health.js';
import { ordersRouter } from './routes/orders.js';
import { experimentsRouter } from './routes/experiments.js';
import { eventsRouter } from './routes/events.js';
import { CSP_REPORT_PATH, CSP_REPORT_TYPES, reportsRouter } from './routes/reports.js';
import { jobsRouter } from './routes/jobs.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

export function createApp(config: RuntimeConfig, dependencies: AppDependencies = {}) {
  const runtime = createRuntime(config, dependencies);
  const { shutdown, traceExporter, sloTracker, isProbe, isApi, loadShedder, rateLimiter } = runtime;
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxyHops > 0) app.set('trust proxy', config.trustProxyHops);

  app.use(traceContext(config.tracing.sampleRatio));

  // Tracing and Metrics Middleware
  app.use((req, res, next) => {
    const incomingId = req.headers['x-correlation-id'];
    // Without a caller-supplied ID, the W3C trace ID doubles as the correlation ID, so logs and traces join.
    const correlationId = typeof incomingId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(incomingId)
      ? incomingId : res.locals.trace?.traceId ?? DistributedTracer.generateTraceId();
    res.setHeader('X-Correlation-ID', correlationId);

    const start = performance.now();
    if (shutdown.isDraining()) {
      res.setHeader('Connection', 'close');
      sendProblem(req, res, 503, 'shutting-down', 'Server is shutting down');
      return;
    }
    shutdown.trackRequestStart();

    const startNano = nowUnixNano();
    let completed = false;
    const onComplete = () => {
      if (completed) return;
      completed = true;
      shutdown.trackRequestEnd();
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
          clientIp: req.ip, keyId: res.locals.access?.key?.id, userAgent: req.headers['user-agent'],
        };
        if (status >= 500) baseLogger.error(entry, 'request failed');
        else if (durationMs >= config.accessLog.slowRequestMs) baseLogger.warn(entry, 'slow request');
        else baseLogger.info(entry, 'request completed');
      }
    };
    res.once('finish', onComplete);
    res.once('close', onComplete);

    traceStorage.run({ correlationId, traceId: res.locals.trace?.traceId, spanId: res.locals.trace?.spanId }, () => {
      const trace = res.locals.trace;
      // A trace that the caller chose not to sample is never exported. Others may be, if the request fails.
      if (traceExporter && trace && (trace.sampled || trace.parentSpanId === null)) withActiveSpan(trace, next);
      else next();
    });
  });

  if (config.compression.enabled) app.use(compression({ thresholdBytes: config.compression.thresholdBytes }));
  app.use(securityHeaders({ hsts: config.hsts }));
  app.use(identifyCaller(runtime.authenticate));
  app.use((req, res, next) => {
    res.locals.audit = (event, outcome) => runtime.audit?.record({
      event, outcome, keyId: res.locals.access?.key?.id ?? null, address: req.ip ?? null, method: req.method,
      route: req.route ? req.baseUrl + req.route.path : req.path, correlationId: String(res.getHeader('X-Correlation-ID')),
    });
    next();
  });
  app.use(loadShedder);
  app.use(rateLimiter);
  app.post('/api/v1/orders', express.json({ limit: '64kb', reviver: reviveOrderNumber }));
  app.post(CSP_REPORT_PATH, express.json({ limit: '16kb', type: CSP_REPORT_TYPES }));
  app.use(express.json({ limit: '64kb' }));
  const builtPages = path.join(__dirname, 'public');
  app.use(...staticAssets(existsSync(builtPages) ? builtPages : path.join(projectRoot, 'public')));
  const routes: DeclaredRoute[] = [];
  for (const [prefix, router] of [
    ['/api/workbench', workbenchRouter], ['/api/playground', playgroundRouter], ['', problemRouter()],
    ['', healthRouter(runtime, () => routes)], ['', ordersRouter(runtime)], ['', experimentsRouter(runtime)],
    ['', eventsRouter(runtime)], ['', jobsRouter(runtime)], ['', reportsRouter(runtime)],
  ] as const) {
    app.use(prefix || '/', router);
    for (const { method, path: route, cost } of router.declared) runtime.routeCosts.add(method, prefix + route, cost);
    routes.push(...router.declared.map(route => ({ ...route, path: (prefix + route.path).replace(/(.)\/$/, '$1') })));
  }
  app.use((req, res) => sendProblem(req, res, 404, 'not-found', 'Not found'));
  const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
    if (err instanceof DependencyUnavailableError) {
      ContextLogger.warn('Database unavailable', { cause: err.cause instanceof Error ? err.cause.message : undefined });
      res.setHeader('Retry-After', '1');
      return sendProblem(req, res, 503, 'dependency-unavailable', 'A service that this request needs is unavailable. Try again shortly.');
    }
    const status = err instanceof InputError ? 400 : [400, 413, 415].includes(err.status) ? err.status : 500;
    if (status === 500) ContextLogger.error('HTTP request failed', err);
    const type: ProblemType = status === 413 ? 'payload-too-large' : status === 415 ? 'unsupported-media-type' : status === 400 ? 'invalid-input' : 'internal';
    sendProblem(req, res, status, type, status === 500 ? 'Internal server error' : status === 413 ? 'Request body too large'
      // Reading prices exactly walks the JSON recursively, so extreme nesting exhausts the stack there.
      : err instanceof RangeError || /call stack/i.test(err.message) ? 'The JSON is nested too deeply' : err.message);
  };
  app.use(errorHandler);
  return Object.assign(app, { shutdownCoordinator: shutdown, eventHub: runtime.eventHub, authenticate: runtime.authenticate, audit: runtime.audit, declaredRoutes: routes });
}
