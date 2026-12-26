import { readFileSync } from 'node:fs';
import { parseApiKeys, readApiKeysFile, type ApiKeyRecord } from './auth/api-keys.js';
import type { AuthMode, AuthSettings } from './auth/access.js';
import { readStorageSettings, type StorageSettings } from '../storage/settings.js';
import { isAbsolute } from 'node:path';

/**
 * Runtime configuration, read once from the environment and validated as a whole.
 *
 * Every problem is reported in one error, so an operator fixing a bad deployment sees all of
 * them at once instead of one per restart.
 */
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n- ${problems.join('\n- ')}`);
  }
}

export interface RuntimeConfig {
  readonly storage: StorageSettings;
  readonly profileDir: string;
  readonly port: number;
  readonly ordersMaxStored: number;
  /** How long PostgreSQL remembers an order's Idempotency-Key. The in-memory store keeps keys for a minute. */
  readonly idempotencyTtlHours: number;
  readonly host: string;
  readonly env: string;
  /** Express `trust proxy` hop count, so the rate limiter keys on the real client address. */
  readonly trustProxyHops: number;
  readonly rateLimit: {
    readonly enabled: boolean; readonly burst: number; readonly refillPerSecond: number; readonly maxClients: number;
    /** `redis` shares one budget per client across every replica; `memory` limits each process separately. */
    readonly store: 'memory' | 'redis';
  };
  readonly loadShedding: { readonly enabled: boolean; readonly maxEventLoopLagMs: number };
  readonly http: { readonly headersTimeoutMs: number; readonly requestTimeoutMs: number; readonly keepAliveTimeoutMs: number };
  readonly experiments: { readonly maxConcurrent: number; readonly timeoutMs: number; readonly cacheEntries: number; readonly historySize: number };
  readonly websocket: { readonly maxPerClient: number; readonly allowedOrigins: readonly string[]; readonly maxConnections: number; readonly heartbeatMs: number; readonly messagesPerSecond: number; readonly messageBurst: number };
  readonly auth: AuthSettings;
  /** Where `/.well-known/security.txt` sends people. */
  readonly securityContact: string;
  /** Security events. `file` is null for standard output. */
  readonly audit: { readonly enabled: boolean; readonly file: string | null };
  readonly hsts: boolean;
  readonly compression: { readonly enabled: boolean; readonly thresholdBytes: number };
  readonly accessLog: { readonly enabled: boolean; readonly slowRequestMs: number };
  /** OTLP/HTTP trace export; `endpoint` is null when no collector is configured. */
  readonly tracing: { readonly sampleRatio: number; readonly endpoint: string | null; readonly serviceName: string; readonly maxQueue: number; readonly batchSize: number; readonly flushIntervalMs: number };
  readonly slo: { readonly latencyMs: number; readonly targetBasisPoints: number };
  readonly jobs: { readonly maxPerClient: number; readonly maxQueued: number; readonly maxStored: number; readonly ttlMs: number; readonly leaseMs: number };
  readonly events: { readonly maxSubscribers: number; readonly maxPerClient: number; readonly heartbeatMs: number };
}

type Env = Readonly<Record<string, string | undefined>>;

export function loadRuntimeConfig(env: Env = process.env): RuntimeConfig {
  const problems: string[] = [];
  const nodeEnv = env.NODE_ENV || 'development';
  const isTest = nodeEnv === 'test';
  const isProduction = nodeEnv === 'production';

  const int = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    if (!/^\d+$/.test(raw.trim()) || Number(raw) < min || Number(raw) > max) {
      problems.push(`${name} must be an integer between ${min} and ${max} (received "${raw}")`);
      return fallback;
    }
    return Number(raw);
  };
  const bool = (name: string, fallback: boolean): boolean => {
    const raw = env[name]?.trim().toLowerCase();
    if (raw === undefined || raw === '') return fallback;
    if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
    if (['0', 'false', 'no', 'off'].includes(raw)) return false;
    problems.push(`${name} must be true or false (received "${env[name]}")`);
    return fallback;
  };

  // The value can hold key hashes, so problems describe it without repeating it.
  const loadKeys = (name: string, load: (value: string) => ApiKeyRecord[]): ApiKeyRecord[] => {
    const raw = env[name]?.trim();
    if (!raw) return [];
    try { return load(raw); } catch (error) { problems.push(`${name} ${(error as Error).message}`); return []; }
  };

  const ratio = env.OTEL_TRACES_SAMPLER_ARG?.trim() || '1';
  if (!/^(?:0(?:\.\d+)?|1(?:\.0+)?|\.\d+)$/.test(ratio)) problems.push('OTEL_TRACES_SAMPLER_ARG must be between 0 and 1');

  const url = (names: string[], suffix = ''): string | null => {
    for (const name of names) {
      const raw = env[name]?.trim();
      if (!raw) continue;
      try {
        const parsed = new URL(raw);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol');
        // The generic OTLP endpoint is a base URL; the signal path is appended to it.
        return name === 'OTEL_EXPORTER_OTLP_ENDPOINT' ? raw.replace(/\/+$/, '') + suffix : raw;
      } catch {
        problems.push(`${name} must be an http(s) URL (received "${raw}")`);
        return null;
      }
    }
    return null;
  };

  const host = env.HOST?.trim() || '127.0.0.1';
  if (!/^[A-Za-z0-9.:\-[\]]+$/.test(host)) problems.push(`HOST must be a hostname or IP address (received "${host}")`);

  const storage = readStorageSettings(env);
  problems.push(...storage.problems);
  const authMode = (env.AUTH_MODE?.trim().toLowerCase() || 'off') as AuthMode;
  if (!['off', 'optional', 'required'].includes(authMode)) problems.push(`AUTH_MODE must be off, optional or required (received "${env.AUTH_MODE}")`);
  const apiKeys = [...loadKeys('API_KEYS', parseApiKeys), ...loadKeys('API_KEYS_FILE', readApiKeysFile)];
  if (new Set(apiKeys.map(key => key.id)).size !== apiKeys.length) problems.push('API_KEYS and API_KEYS_FILE hold the same key');
  if (authMode === 'required' && !apiKeys.some(key => !key.revokedAt)) problems.push('AUTH_MODE=required needs an active key in API_KEYS or API_KEYS_FILE');

  let metricsToken = env.METRICS_TOKEN?.trim() || undefined;
  const tokenFile = env.METRICS_TOKEN_FILE?.trim();
  if (metricsToken && tokenFile) problems.push('Set METRICS_TOKEN or METRICS_TOKEN_FILE, not both');
  else if (tokenFile) {
    try { metricsToken = readFileSync(tokenFile, 'utf8').trim(); } catch { problems.push('METRICS_TOKEN_FILE cannot be read'); }
  }
  if (metricsToken !== undefined && (!/^\S{32,}$/.test(metricsToken) || /replace|change.?me|example|placeholder/i.test(metricsToken))) {
    problems.push('METRICS_TOKEN must be at least 32 random characters without spaces (generate one with `openssl rand -hex 32`)');
  }
  const allowedOrigins = (env.ALLOWED_ORIGINS ?? '').split(',').map(origin => origin.trim()).filter(Boolean);
  for (const origin of allowedOrigins) {
    if (!URL.canParse(origin) || new URL(origin).origin !== origin) problems.push(`ALLOWED_ORIGINS must hold origins such as https://app.example.com (received "${origin}")`);
  }

  const profileDir = env.PROFILE_DIR || '/tmp';
  if (!isAbsolute(profileDir) || profileDir.includes('\0')) problems.push('PROFILE_DIR must be an absolute path');
  const securityContact = env.SECURITY_CONTACT?.trim() || 'https://github.com/zznam/modern-backend-lab/blob/main/SECURITY.md#report-a-problem';
  if (!/^(?:https:\/\/|mailto:|tel:)\S+$/.test(securityContact)) problems.push('SECURITY_CONTACT must start with https://, mailto: or tel:');

  const config: RuntimeConfig = {
    storage: storage.settings,
    idempotencyTtlHours: int('IDEMPOTENCY_TTL_HOURS', 24, 1, 720),
    profileDir,
    ordersMaxStored: int('ORDERS_MAX_STORED', 50000, 10000, 1000000),
    port: int('PORT', 4000, 0, 65535),
    host,
    env: nodeEnv,
    // Vercel terminates every request at its edge proxy, which appends the client address to
    // X-Forwarded-For. Trusting that one hop keeps clients in separate rate-limit buckets there.
    trustProxyHops: int('TRUST_PROXY_HOPS', env.VERCEL ? 1 : 0, 0, 10),
    // The test suite issues hundreds of requests from one address, so limiting defaults off there.
    rateLimit: {
      enabled: bool('RATE_LIMIT_ENABLED', !isTest),
      burst: int('RATE_LIMIT_BURST', 120, 1, 100000),
      refillPerSecond: int('RATE_LIMIT_REFILL_PER_SECOND', 20, 1, 100000),
      maxClients: int('RATE_LIMIT_MAX_CLIENTS', 10000, 1, 1000000),
      store: 'memory',
    },
    // Event-loop delay only means overload when the process runs continuously. Vercel suspends the
    // instance between requests, and the sampler reads each pause as seconds of delay, so an idle
    // site would shed every request. Vercel scales instances itself; shedding is opt-in there.
    loadShedding: {
      enabled: bool('LOAD_SHEDDING_ENABLED', !isTest && !env.VERCEL),
      maxEventLoopLagMs: int('LOAD_SHEDDING_MAX_LAG_MS', 250, 10, 60000),
    },
    http: {
      headersTimeoutMs: int('HTTP_HEADERS_TIMEOUT_MS', 20000, 1000, 600000),
      requestTimeoutMs: int('HTTP_REQUEST_TIMEOUT_MS', 60000, 1000, 600000),
      keepAliveTimeoutMs: int('HTTP_KEEP_ALIVE_TIMEOUT_MS', 5000, 100, 600000),
    },
    experiments: {
      maxConcurrent: int('EXPERIMENTS_MAX_CONCURRENT', 2, 1, 64),
      timeoutMs: int('EXPERIMENT_TIMEOUT_MS', 30000, 100, 600000),
      cacheEntries: int('EXPERIMENT_CACHE_ENTRIES', 500, 1, 100000),
      historySize: int('EXPERIMENT_HISTORY_SIZE', 200, 1, 10000),
    },
    websocket: {
      maxConnections: int('WS_MAX_CONNECTIONS', 500, 1, 100000),
      maxPerClient: int('WS_MAX_PER_CLIENT', 10, 1, 100000),
      allowedOrigins,
      heartbeatMs: int('WS_HEARTBEAT_MS', 30000, 100, 600000),
      messagesPerSecond: int('WS_MESSAGES_PER_SECOND', 20, 1, 10000),
      messageBurst: int('WS_MESSAGE_BURST', 40, 1, 10000),
    },
    audit: { enabled: bool('AUDIT_LOG_ENABLED', !isTest), file: env.AUDIT_LOG_FILE?.trim() || null },
    securityContact,
    auth: { mode: authMode, keys: apiKeys, metricsToken, openDetail: !isProduction },
    hsts: bool('HSTS_ENABLED', isProduction),
    compression: {
      enabled: bool('COMPRESSION_ENABLED', true),
      thresholdBytes: int('COMPRESSION_THRESHOLD_BYTES', 1024, 0, 10 * 1024 * 1024),
    },
    // Tests issue thousands of requests; one log line each would bury failures.
    accessLog: {
      enabled: bool('ACCESS_LOG_ENABLED', !isTest),
      slowRequestMs: int('SLOW_REQUEST_MS', 1000, 1, 600000),
    },
    tracing: {
      sampleRatio: Number(ratio),
      endpoint: url(['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'JAEGER_ENDPOINT'], '/v1/traces'),
      serviceName: env.OTEL_SERVICE_NAME?.trim() || 'modern-backend-lab',
      maxQueue: int('OTEL_BSP_MAX_QUEUE_SIZE', 2048, 1, 100000),
      batchSize: int('OTEL_BSP_MAX_EXPORT_BATCH_SIZE', 512, 1, 100000),
      flushIntervalMs: int('OTEL_BSP_SCHEDULE_DELAY', 5000, 10, 600000),
    },
    slo: { latencyMs: int('SLO_LATENCY_MS', 300, 1, 60000), targetBasisPoints: int('SLO_TARGET_BASIS_POINTS', 9990, 9000, 9999) },
    jobs: {
      maxPerClient: int('EXPERIMENT_JOBS_MAX_PER_CLIENT', 5, 1, 10000),
      maxQueued: int('EXPERIMENT_JOBS_MAX_QUEUED', 20, 0, 10000),
      maxStored: int('EXPERIMENT_JOBS_MAX_STORED', 500, 1, 100000),
      ttlMs: int('EXPERIMENT_JOBS_TTL_MS', 15 * 60 * 1000, 1000, 24 * 60 * 60 * 1000),
      leaseMs: int('EXPERIMENT_JOBS_LEASE_MS', 15_000, 1000, 10 * 60 * 1000),
    },
    events: {
      maxPerClient: int('EVENT_STREAM_MAX_PER_CLIENT', 5, 1, 100000), maxSubscribers: int('EVENT_STREAM_MAX_SUBSCRIBERS', 100, 1, 100000),
      heartbeatMs: int('EVENT_STREAM_HEARTBEAT_MS', 15000, 100, 600000),
    },
  };

  const store = env.RATE_LIMIT_STORE?.trim().toLowerCase() || (env.REDIS_URL ? 'redis' : 'memory');
  if (store !== 'memory' && store !== 'redis') problems.push(`RATE_LIMIT_STORE must be memory or redis (received "${env.RATE_LIMIT_STORE}")`);
  else if (store === 'redis' && !env.REDIS_URL) problems.push('RATE_LIMIT_STORE=redis requires REDIS_URL');
  else (config.rateLimit as { store: string }).store = store;
  // A JWT secret copied from a manifest template or tutorial is public: anyone could mint tokens with it.
  const jwtSecret = env.JWT_SECRET;
  if (isProduction && jwtSecret !== undefined && (jwtSecret.length < 32 || /replace|change.?me|example|placeholder|super-secret/i.test(jwtSecret))) {
    problems.push('JWT_SECRET must be at least 32 random characters in production, not a placeholder (generate one with `openssl rand -hex 32`)');
  }
  if (config.jobs.maxStored <=config.jobs.maxQueued + config.experiments.maxConcurrent) {
    problems.push('EXPERIMENT_JOBS_MAX_STORED must exceed EXPERIMENT_JOBS_MAX_QUEUED plus EXPERIMENTS_MAX_CONCURRENT, or unfinished jobs could not be stored');
  }
    if (config.tracing.batchSize > config.tracing.maxQueue) problems.push('OTEL_BSP_MAX_EXPORT_BATCH_SIZE must not exceed OTEL_BSP_MAX_QUEUE_SIZE');

  // Node rejects a headers timeout longer than the request timeout, so catch it here with a clear message.
  if (config.http.headersTimeoutMs > config.http.requestTimeoutMs) {
    problems.push('HTTP_HEADERS_TIMEOUT_MS must not exceed HTTP_REQUEST_TIMEOUT_MS');
  }
  if (config.experiments.timeoutMs > config.http.requestTimeoutMs) {
    problems.push('EXPERIMENT_TIMEOUT_MS must not exceed HTTP_REQUEST_TIMEOUT_MS, or the socket closes before the 504 is sent');
  }
  if (problems.length) throw new ConfigError(problems);
  return Object.freeze(config);
}
