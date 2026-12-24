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
  readonly port: number;
  readonly ordersMaxStored: number;
  readonly host: string;
  readonly env: string;
  /** Express `trust proxy` hop count, so the rate limiter keys on the real client address. */
  readonly trustProxyHops: number;
  readonly rateLimit: { readonly enabled: boolean; readonly burst: number; readonly refillPerSecond: number; readonly maxClients: number };
  readonly loadShedding: { readonly enabled: boolean; readonly maxEventLoopLagMs: number };
  readonly http: { readonly headersTimeoutMs: number; readonly requestTimeoutMs: number; readonly keepAliveTimeoutMs: number };
  readonly experiments: { readonly maxConcurrent: number; readonly timeoutMs: number; readonly cacheEntries: number; readonly historySize: number };
  readonly websocket: { readonly maxConnections: number; readonly heartbeatMs: number; readonly messagesPerSecond: number; readonly messageBurst: number };
  readonly hsts: boolean;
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

  const host = env.HOST?.trim() || '127.0.0.1';
  if (!/^[A-Za-z0-9.:\-[\]]+$/.test(host)) problems.push(`HOST must be a hostname or IP address (received "${host}")`);

  const config: RuntimeConfig = {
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
    },
    loadShedding: {
      enabled: bool('LOAD_SHEDDING_ENABLED', !isTest),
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
      heartbeatMs: int('WS_HEARTBEAT_MS', 30000, 100, 600000),
      messagesPerSecond: int('WS_MESSAGES_PER_SECOND', 20, 1, 10000),
      messageBurst: int('WS_MESSAGE_BURST', 40, 1, 10000),
    },
    hsts: bool('HSTS_ENABLED', isProduction),
  };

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
