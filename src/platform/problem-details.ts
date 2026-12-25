/**
 * Error responses with optional RFC 9457 Problem Details.
 *
 * Existing clients read `{ "error": "..." }`, so that stays the default body. A client that sends
 * `Accept: application/problem+json` receives a Problem Details document instead, which carries the
 * same message in `detail` plus a stable `type`, the HTTP `status`, and the correlation ID.
 */
import type { Request, Response } from 'express';

const TITLES: Record<number, string> = {
  400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed', 409: 'Conflict', 413: 'Content Too Large', 415: 'Unsupported Media Type',
  412: 'Precondition Failed', 428: 'Precondition Required',
  422: 'Unprocessable Content', 429: 'Too Many Requests', 500: 'Internal Server Error', 503: 'Service Unavailable',
  504: 'Gateway Timeout', 507: 'Insufficient Storage',
};

/** Short, stable identifiers for each failure class, published under `type`. */
export type ProblemType =
  | 'storage-full' | 'dependency-unavailable' | 'precondition-failed' | 'precondition-required'
  | 'unauthenticated' | 'forbidden' | 'invalid-input' | 'not-found' | 'method-not-allowed' | 'conflict' | 'payload-too-large' | 'unsupported-media-type' | 'unprocessable'
  | 'rate-limited' | 'concurrency-limit' | 'overloaded' | 'shutting-down' | 'experiment-timeout' | 'internal';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

export function wantsProblemJson(req: Request): boolean {
  return (req.headers.accept ?? '').toLowerCase().includes(PROBLEM_CONTENT_TYPE);
}

export function sendProblem(
  req: Request,
  res: Response,
  status: number,
  type: ProblemType,
  detail: string,
  extensions: Record<string, unknown> = {},
): void {
  if (res.headersSent) return;
  if (!wantsProblemJson(req)) {
    res.status(status).json({ error: detail, ...extensions });
    return;
  }
  const correlationId = res.getHeader('X-Correlation-ID');
  res.status(status).type(PROBLEM_CONTENT_TYPE).send(JSON.stringify({
    type: `/problems/${type}`,
    title: TITLES[status] ?? 'Error',
    status,
    detail,
    instance: req.originalUrl.split('?')[0],
    ...(correlationId ? { correlationId } : {}),
    ...extensions,
  }));
}
