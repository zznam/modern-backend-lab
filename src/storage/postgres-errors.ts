/** A service that this request needs cannot be reached. The API answers 503. */
export class DependencyUnavailableError extends Error {
  constructor(message: string, cause?: unknown) { super(message, { cause }); }
}

/** Thrown instead of the driver's error, whose message can name hosts and users. The original is in `cause`. */
export class DatabaseUnavailableError extends DependencyUnavailableError {
  constructor(cause?: unknown) { super('PostgreSQL is configured but unavailable', cause); }
}

const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN']);

/** Every connection stayed busy for the whole time limit. Overload here, not an outage of the database. */
export const isPoolExhausted = (error: unknown): boolean => error instanceof Error && error.message === 'timeout exceeded when trying to connect';

/**
 * True when an error means the database itself is unreachable. A rejected statement, a deadlock or a
 * statement timeout proves that it answered. Waiting too long for a free pool connection is
 * overload in this process, so it does not count either.
 */
export function isDatabaseUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') {
    if (NETWORK_CODES.has(code)) return true;
    // SQLSTATE: connection exceptions, server shutting down or starting, and no connection slots left.
    if (/^[0-9A-Z]{5}$/.test(code)) return code.startsWith('08') || /^57P0[123]$/.test(code) || code === '53300';
  }
  return /^Connection terminated|^Query read timeout|^timeout expired$/.test(error.message);
}
