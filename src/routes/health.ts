import { catalog as artifactTools } from '../../public/artifact-tools/catalog.js';
import { seesDetail } from '../platform/auth/access.js';
import { apiRoutes, type DeclaredRoute } from './api-routes.js';
import { experimentJobsQueued, outboxPending, outboxLagSeconds, ordersStored, orderIdempotencyRecords, dbPoolConnections, eventLoopLagMs, eventStreamSubscribers, sloBurnRate, scrapeRegistry } from '../04-devops-reliability/observability/metrics.js';
import { DistributedTracer } from '../04-devops-reliability/observability/tracer.js';
import { MemoryDiagnostics } from '../01-runtime-systems/memory-gc/memory-leak-lab.js';
import { buildOpenApiDocument } from '../platform/openapi.js';
import { DependencyMonitor } from '../platform/readiness.js';
import type { AppRuntime } from '../app-runtime.js';

export function healthRouter(runtime: AppRuntime, routes: () => readonly DeclaredRoute[]) {
  const router = apiRoutes();
  const { config, orders, outboxRelay, postgres, redis, openWebSockets, traceExporter, sloTracker, eventHub, lagSampler, loadShedder, experimentRunner, jobQueue, packageVersion } = runtime;
  router.get('/api/artifact-tools', 'read', (_req, res) => res.json({ tools: artifactTools }));
  router.get('/api/v1/health', 'public', (req, res) => {
    res.json({
      status: 'HEALTHY',
      timestamp: new Date().toISOString(),
      ...(seesDetail(res) ? { uptimeSeconds: Math.round(process.uptime()), memory: MemoryDiagnostics.getReport() } : {}),
    });
  });

  const dependencyMonitor = new DependencyMonitor({
    postgres: { service: 'PostgreSQL', required: true, check: () => postgres.healthCheck() },
    // Rate limits fall back to this process and only the live Redis labs fail, so the API can serve without it.
    redis: { service: 'Redis', required: false, check: () => redis.healthCheck() },
  });

  router.get('/api/v1/ready', 'public', async (req, res) => {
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
        openWebSockets: openWebSockets(),
        eventSubscribers: eventHub.subscriberCount(),
      },
      deployment: {
        id: process.env.VERCEL_DEPLOYMENT_ID || null,
        commitSha: process.env.VERCEL_GIT_COMMIT_SHA || null,
      },
      // Hosts, database names and error messages help an operator, and an attacker.
      adapters: seesDetail(res) ? dependencies : Object.fromEntries(Object.entries(dependencies).map(([name, { mode, status }]) => [name, { mode, status }])),
    });
  });

  router.get('/api/v1/slo', 'read', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const tracing = traceExporter ? { endpoint: 'configured', ...traceExporter.getStats() } : { endpoint: null };
    // The Live operations page shows the objectives to everyone.
    res.json({ ...sloTracker.snapshot(), ...(seesDetail(res) ? { tracing } : {}) });
  });

  router.get('/metrics', 'operate', async (req, res) => {
    // Without its database this metric is unknown. The rest of the page must still be served.
    const [stored, keys] = await Promise.allSettled([(async () => orders.count())(), (async () => orders.keyCount())()]);
    ordersStored.set(stored.status === 'fulfilled' ? stored.value : NaN);
    orderIdempotencyRecords.set(keys.status === 'fulfilled' ? keys.value : NaN);
    if (outboxRelay) {
      const { pending, oldestSeconds } = await outboxRelay.lag().catch(() => ({ pending: NaN, oldestSeconds: NaN }));
      outboxPending.set(pending);
      outboxLagSeconds.set(oldestSeconds);
    }
    for (const [state, count] of Object.entries(postgres.poolStats() ?? {})) dbPoolConnections.set({ state }, count);
    experimentJobsQueued.set(jobQueue.queuedCount());
    eventLoopLagMs.set(lagSampler.lagMs());
    eventStreamSubscribers.set(eventHub.subscriberCount());
    for (const window of sloTracker.snapshot().windows) sloBurnRate.set({ window: window.window }, window.burnRate);
    const registry = scrapeRegistry(req.accepts(['text/plain', 'application/openmetrics-text']) === 'application/openmetrics-text');
    res.vary('Accept');
    res.setHeader('Content-Type', registry.contentType);
    res.send(await registry.metrics());
  });

  let openApiDocument: ReturnType<typeof buildOpenApiDocument> | undefined;
  router.get('/api/openapi.json', 'public', (req, res) => {
    if (!openApiDocument) {
      openApiDocument = buildOpenApiDocument(packageVersion(), routes(), config.experiments);
    }
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(openApiDocument);
  });

  router.get('/api/telemetry/trace', 'read', (req, res) => {
    res.json(DistributedTracer.simulateDistributedOrderTrace());
  });
  return router.build();
}
