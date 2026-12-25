import { type Request } from 'express';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { outboxPublishedTotal, slowSubscribersDropped, httpRequestsRejectedTotal, experimentRunsTotal, experimentDurationSeconds, otelSpansTotal, rateLimitStoreFallbackTotal } from './04-devops-reliability/observability/metrics.js';
import { OrderDatabase } from './02-api-security-db/rest-standards/rest-controller.js';
import { globalPostgresAdapter, globalRedisAdapter } from './02-api-security-db/adapters/dual-mode-adapters.js';
import type { OrderRepository } from './storage/order-repository.js';
import { PostgresOrderRepository } from './storage/postgres-orders.js';
import { ORDER_TOPIC, OrderTotalsConsumer } from './storage/order-events.js';
import { OutboxRelay } from './storage/outbox.js';
import { RedisEventBus } from './storage/redis-events.js';
import { RedisJobQueue } from './storage/redis-jobs.js';
import { RedisResultCache, releaseId } from './storage/redis-result-cache.js';
import { createRateLimiter } from './platform/rate-limit.js';
import { createEventLoopLagSampler, createLoadShedder } from './platform/load-shedder.js';
import { OtlpTraceExporter } from './platform/otlp-exporter.js';
import { SloTracker } from './platform/slo-tracker.js';
import { EventStreamHub } from './platform/event-stream.js';
import { RedisBucketStore } from './platform/redis-bucket-store.js';
import { ExperimentRunner } from './experiments/runner.js';
import { findExperiment } from './experiments/registry.js';
import { ExperimentJobQueue, type JobQueue, type JobQueueOptions } from './experiments/jobs.js';
import { GracefulShutdownCoordinator } from './04-devops-reliability/resilience/graceful-shutdown.js';
import { createAuthenticator } from './platform/auth/access.js';
import { type RuntimeConfig } from './platform/config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

function packageVersion(): string {
  try { return JSON.parse(readFileSync(path.join(projectRoot, 'package.json'), 'utf8')).version ?? '0.0.0'; } catch { return '0.0.0'; }
}

export interface AppDependencies {
  shutdown?: GracefulShutdownCoordinator;
  orders?: OrderRepository;
  postgres?: typeof globalPostgresAdapter;
  redis?: typeof globalRedisAdapter;
  openWebSockets?: () => number;
  clock?: () => number;
}

export function createRuntime(config: RuntimeConfig, dependencies: AppDependencies) {
  const {
    shutdown = new GracefulShutdownCoordinator(),
    postgres = globalPostgresAdapter,
    redis = globalRedisAdapter,
    orders = postgres.getMode() === 'LIVE_DATABASE'
      ? new PostgresOrderRepository(postgres, { maxStored: config.ordersMaxStored, keyTtlHours: config.idempotencyTtlHours, publishChanges: redis.isLive() })
      : new OrderDatabase(undefined, config.ordersMaxStored),
    openWebSockets = () => 0,
    clock = Date.now,
  } = dependencies;
  const authenticate = createAuthenticator(config.auth.mode, config.auth.keys);
  const traceExporter = config.tracing.endpoint ? new OtlpTraceExporter({
    ...config.tracing,
    endpoint: config.tracing.endpoint,
    serviceVersion: packageVersion(),
    onResult: (result, count) => otelSpansTotal.inc({ result }, count),
  }) : null;
  const sloTracker = new SloTracker(config.slo.targetBasisPoints / 10000, clock, config.slo.latencyMs);
  const publishesOrders = postgres.getMode() === 'LIVE_DATABASE' && redis.isLive();
  const outboxRelay = publishesOrders ? new OutboxRelay(postgres, redis, ORDER_TOPIC, { onPublished: count => outboxPublishedTotal.inc(count) }) : null;
  const orderTotals = publishesOrders ? new OrderTotalsConsumer(postgres, redis) : null;
  outboxRelay?.start();
  orderTotals?.start();
  const eventBus = redis.isLive() ? new RedisEventBus(redis) : undefined;
  const eventHub = new EventStreamHub({ ...config.events, bus: eventBus, onDrop: () => slowSubscribersDropped.inc({ transport: 'sse' }) });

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
    clock,
    burst: config.rateLimit.burst,
    refillPerSecond: config.rateLimit.refillPerSecond,
    maxClients: config.rateLimit.maxClients,
    skip: req => !config.rateLimit.enabled || isProbe(req) || !isApi(req),
    onReject: () => httpRequestsRejectedTotal.inc({ reason: 'rate_limited' }),
    store: config.rateLimit.store === 'redis' ? new RedisBucketStore(redis) : undefined,
    onStoreFallback: () => rateLimitStoreFallbackTotal.inc(),
  });
  const experimentRunner = new ExperimentRunner({
    ...config.experiments,
    sharedCache: redis.isLive() ? new RedisResultCache(redis, releaseId(packageVersion())) : undefined,
    onFinish: (entry, computeSeconds) => {
      experimentRunsTotal.inc({ experiment: entry.experimentId, outcome: entry.outcome, cache: entry.cache ?? 'NONE' });
      if (computeSeconds !== null) experimentDurationSeconds.observe({ experiment: entry.experimentId }, computeSeconds);
      eventHub.publish('run', entry);
    },
  });
  const jobOptions: JobQueueOptions = {
    ...config.jobs,
    onProgress: (id, progress) => eventHub.publish('progress', { id, ...progress }),
    onChange: job => {
      // Results can be large; subscribers fetch them from the job URL.
      const { result: _result, ...summary } = job;
      eventHub.publish('job', { ...summary, url: `/api/experiments/jobs/${job.id}` });
    },
  };
  const sharedJobs = redis.isLive() ? new RedisJobQueue(redis, experimentRunner, { ...jobOptions, leaseMs: config.jobs.leaseMs, find: findExperiment }) : null;
  const jobQueue: JobQueue = sharedJobs ?? new ExperimentJobQueue(experimentRunner, jobOptions);
  shutdown.onDrainStart(() => eventHub.closeAll());

  // Before the workers close, so their jobs go back to the queue instead of failing.
  if (sharedJobs) shutdown.registerHook('Shared jobs', () => sharedJobs.stop());
  if (outboxRelay) shutdown.registerHook('Outbox relay', () => outboxRelay.stop());
  if (orderTotals) shutdown.registerHook('Order totals consumer', () => orderTotals.stop());
  if (eventBus) shutdown.registerHook('Live event reader', async () => eventBus.stop());
  shutdown.registerHook('Lab workers', () => experimentRunner.closeWorkers());
  shutdown.registerHook('Event loop sampler', async () => lagSampler.stop());
  if (traceExporter) shutdown.registerHook('Trace export flush', () => traceExporter.shutdown(), 3000);
  return {
    config, shutdown, authenticate, orders, outboxRelay, postgres, redis, openWebSockets, traceExporter, sloTracker, eventHub,
    isProbe, isApi, lagSampler, loadShedder, rateLimiter, experimentRunner, jobQueue, packageVersion,
  };
}

export type AppRuntime = ReturnType<typeof createRuntime>;
