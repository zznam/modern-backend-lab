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
import { callerKey, createRateLimiter } from './platform/rate-limit.js';
import { createEventLoopLagSampler, createLoadShedder } from './platform/load-shedder.js';
import { OtlpTraceExporter } from './platform/otlp-exporter.js';
import { SloTracker } from './platform/slo-tracker.js';
import { EventStreamHub } from './platform/event-stream.js';
import { RedisBucketStore } from './platform/redis-bucket-store.js';
import { ExperimentRunner } from './experiments/runner.js';
import { findExperiment } from './experiments/registry.js';
import { ExperimentJobQueue, type JobQueue, type JobQueueOptions } from './experiments/jobs.js';
import { GracefulShutdownCoordinator } from './04-devops-reliability/resilience/graceful-shutdown.js';
import { LRUCache } from './01-runtime-systems/data-structures/data-structures.js';
import { baseLogger } from './04-devops-reliability/observability/logger.js';
import { AuditLog } from './platform/auth/audit-log.js';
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

/** Matches requests to routes that cost more than one token. Filled when the routes are installed. */
function createCostTable() {
  const costly: { method: string; path: RegExp; cost: number }[] = [];
  return {
    add(method: string, path: string, cost: number) {
      // The same matching as Express: any letter case, and an optional slash at the end.
      const pattern = path.split('/').map(part => part.startsWith(':') ? '[^/]+' : part.replace(/[^\w-]/g, '\\$&')).join('/');
      if (cost > 1) costly.push({ method: method.toUpperCase(), path: new RegExp(`^${pattern}/?$`, 'i'), cost });
    },
    costOf(req: Request): number {
      const method = req.method === 'HEAD' ? 'GET' : req.method;
      return costly.find(route => route.method === method && route.path.test(req.path))?.cost ?? 1;
    },
  };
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
  const audit = config.audit.enabled ? new AuditLog({
    file: config.audit.file, onError: error => baseLogger.error({ message: error.message }, 'audit log cannot be written'),
  }) : null;
  // A client over its limit can send thousands of requests. One entry a minute says enough about it.
  const auditedLimits = new LRUCache<string, number>(10000);
  const authenticate = createAuthenticator(config.auth);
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
  const eventHub = new EventStreamHub({ ...config.events, clientOf: callerKey, bus: eventBus, onDrop: () => slowSubscribersDropped.inc({ transport: 'sse' }) });

  // Express ignores letter case and a final slash, so these must too: `/API/…` once skipped every limit.
  const plainPath = (req: Request) => req.path.toLowerCase().replace(/(.)\/$/, '$1');
  const isProbe = (req: Request) => ['/api/v1/health', '/api/v1/ready', '/metrics'].includes(plainPath(req));
  const isApi = (req: Request) => plainPath(req).startsWith('/api/');

  const lagSampler = createEventLoopLagSampler();
  const loadShedder = createLoadShedder({
    enabled: config.loadShedding.enabled,
    maxLagMs: config.loadShedding.maxEventLoopLagMs,
    sampler: lagSampler,
    // Probes must keep answering while shedding, and static files are cheap to serve.
    exempt: req => isProbe(req) || !isApi(req),
    onShed: () => httpRequestsRejectedTotal.inc({ reason: 'overloaded' }),
  });
  const routeCosts = createCostTable();
  const keyBudgets = new Map(config.auth.keys.flatMap(key => key.rateLimit ? [[key.id, key.rateLimit] as const] : []));
  const rateLimiter = createRateLimiter({
    clock,
    costOf: routeCosts.costOf,
    budgetFor: (_req, res) => keyBudgets.get(res.locals.access?.key?.id ?? ''),
    burst: config.rateLimit.burst,
    refillPerSecond: config.rateLimit.refillPerSecond,
    maxClients: config.rateLimit.maxClients,
    skip: req => !config.rateLimit.enabled || isProbe(req) || !isApi(req),
    onReject: (_req, res, key) => {
      httpRequestsRejectedTotal.inc({ reason: 'rate_limited' });
      if (clock() - (auditedLimits.get(key) ?? -Infinity) < 60000) return;
      auditedLimits.put(key, clock());
      res.locals.audit?.('rate_limited', 'over_budget');
    },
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

  // Release shared jobs or cancel local ones before terminating the workers.
  shutdown.registerHook(sharedJobs ? 'Shared jobs' : 'Local jobs', () => jobQueue.stop());
  if (outboxRelay) shutdown.registerHook('Outbox relay', () => outboxRelay.stop());
  if (orderTotals) shutdown.registerHook('Order totals consumer', () => orderTotals.stop());
  if (eventBus) shutdown.registerHook('Live event reader', async () => eventBus.stop());
  shutdown.registerHook('Lab workers', () => experimentRunner.closeWorkers());
  shutdown.registerHook('Event loop sampler', async () => lagSampler.stop());
  if (traceExporter) shutdown.registerHook('Trace export flush', () => traceExporter.shutdown(), 3000);
  return {
    config, shutdown, authenticate, audit, orders, outboxRelay, postgres, redis, openWebSockets, traceExporter, sloTracker, eventHub,
    isProbe, isApi, lagSampler, loadShedder, rateLimiter, routeCosts, experimentRunner, jobQueue, packageVersion,
  };
}

export type AppRuntime = ReturnType<typeof createRuntime>;
