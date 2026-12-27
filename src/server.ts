// Vercel discovers the server by its direct Express import, even when a factory builds the app.
import 'express';
import { cpuProfiler } from './platform/cpu-profile.js';
import { createServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ContextLogger } from './04-devops-reliability/observability/logger.js';
import { httpRequestsRejectedTotal, wsConnectionsActive, wsEventsTotal } from './04-devops-reliability/observability/metrics.js';
import { globalPostgresAdapter, globalRedisAdapter } from './02-api-security-db/adapters/dual-mode-adapters.js';
import { globalShutdownCoordinator } from './04-devops-reliability/resilience/graceful-shutdown.js';
import { loadRuntimeConfig } from './platform/config.js';
import { createWebSocketGuard } from './platform/websocket-guard.js';
import { attachEventSocket } from './platform/event-socket.js';
import { DistributedTracer } from './04-devops-reliability/observability/tracer.js';
import { refuseUpgrade, upgradeAddress, upgradeClient, type AdmissionOptions } from './platform/websocket-admission.js';
import { createApp } from './app-factory.js';

const __filename = fileURLToPath(import.meta.url);
// Invalid configuration stops the process here, listing every problem at once.
const config = loadRuntimeConfig();
const app = createApp(config, {
  shutdown: globalShutdownCoordinator,
  openWebSockets: () => wsGuard.openConnections(),
});
// Node looks for late requests only this often, every 30 seconds by default, whatever the limits below say.
const server = createServer({ connectionsCheckingInterval: Math.min(5000, config.http.headersTimeoutMs / 2) }, app);
// Slowloris protection: bound how long a client may take to send headers and a whole request.
server.headersTimeout = config.http.headersTimeoutMs;
server.requestTimeout = config.http.requestTimeoutMs;
server.keepAliveTimeout = config.http.keepAliveTimeoutMs;
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024,
  // Answered in the same tick, so sockets that arrive together cannot pass the limit together.
  verifyClient: ({ req }, done) => {
    const refused = refuseUpgrade(req, admission);
    if (!refused) return done(true);
    httpRequestsRejectedTotal.inc({ reason: `ws_${refused.reason}` });
    app.audit?.record({
      event: refused.event, outcome: refused.outcome, keyId: app.authenticate(req.headers.authorization).key?.id ?? null,
      address: upgradeAddress(req, config.trustProxyHops) ?? null, method: 'GET', route: '/ws', correlationId: DistributedTracer.generateTraceId(),
    });
    done(false, refused.status, refused.message, refused.headers);
  },
});
const admission: AdmissionOptions = {
  authenticate: app.authenticate, trustProxyHops: config.trustProxyHops,
  allowedOrigins: config.websocket.allowedOrigins, maxPerClient: config.websocket.maxPerClient,
  openFor: client => wsGuard.openFor(client),
};
const wsGuard = createWebSocketGuard(wss, {
  ...config.websocket,
  onEvent: event => {
    if (event === 'opened') wsConnectionsActive.inc();
    else if (event === 'closed') wsConnectionsActive.dec();
    else wsEventsTotal.inc({ event });
  },
});

// WebSocket Echo & Real-Time Stream
wss.on('connection', (ws: WebSocket, req) => {
  ws.on('error', err => ContextLogger.warn('WebSocket connection error', { message: err.message }));
  if (globalShutdownCoordinator.isDraining()) {
    ws.close(1012, 'Server is shutting down');
    return;
  }
  const guarded = wsGuard.accept(ws, upgradeClient(req, admission));
  if (!guarded) return;
  ws.send(JSON.stringify({ type: 'WELCOME', message: 'Connected to Modern Backend Lab WebSocket' }));

  attachEventSocket(ws, app.eventHub, guarded.admitMessage);
});

globalShutdownCoordinator.registerHook('HTTP and WebSocket teardown', async () => {
  wsGuard.stop();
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
  const capture = cpuProfiler(config.profileDir);
  process.on('SIGUSR2', () => {
    void capture().then(file => {
      if (file) ContextLogger.info('CPU profile saved', { file });
    }).catch(error => ContextLogger.error('CPU profile failed', error));
  });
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
