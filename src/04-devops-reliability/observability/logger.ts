/**
 * The Three Pillars of Observability - Pillar 1: Logging
 * Structured JSON Logging with Pino & Correlation / Trace ID Propagation.
 */
import pino from 'pino';
import { AsyncLocalStorage } from 'node:async_hooks';

// AsyncLocalStorage propagates Trace / Correlation IDs across asynchronous execution boundaries
export const traceStorage = new AsyncLocalStorage<{ correlationId: string; userId?: string }>();

/** Field paths whose values are replaced before a log line is written. */
export const REDACTED_LOG_PATHS = [
  'password', '*.password', 'token', '*.token', 'accessToken', '*.accessToken', 'refreshToken', '*.refreshToken',
  'secret', '*.secret', 'apiKey', '*.apiKey', 'authorization', '*.authorization', 'cookie', '*.cookie',
  'headers.authorization', 'headers.cookie', 'headers["set-cookie"]', '*.headers.authorization', '*.headers.cookie',
];

export const baseLogger = pino({
  level: process.env.LOG_LEVEL || 'info',
  formatters: {
    level: (label) => ({ level: label }),
  },
  base: {
    service: 'modern-backend-lab',
    env: process.env.NODE_ENV || 'development',
  },
  timestamp: pino.stdTimeFunctions.isoTime,
  // Credentials must never reach log storage, even when a caller logs a whole object.
  redact: { paths: REDACTED_LOG_PATHS, censor: '[REDACTED]' },
});

export class ContextLogger {
  public static info(msg: string, extra?: Record<string, any>): void {
    const store = traceStorage.getStore();
    baseLogger.info({ ...extra, correlationId: store?.correlationId, userId: store?.userId }, msg);
  }

  public static warn(msg: string, extra?: Record<string, any>): void {
    const store = traceStorage.getStore();
    baseLogger.warn({ ...extra, correlationId: store?.correlationId, userId: store?.userId }, msg);
  }

  public static error(msg: string, error?: any, extra?: Record<string, any>): void {
    const store = traceStorage.getStore();
    baseLogger.error(
      {
        ...extra,
        correlationId: store?.correlationId,
        userId: store?.userId,
        err: error ? { message: error.message, stack: error.stack } : undefined,
      },
      msg
    );
  }
}
