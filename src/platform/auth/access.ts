/**
 * Decides what a request may do.
 *
 * `off` lets everyone do everything, as a local lab needs, except that production keeps operational
 * detail back. `optional` gives anonymous callers `read` and `run`, so the pages keep working, and
 * asks for a key for the rest. `required` serves only public routes, such as the health probes, to
 * anonymous callers. `METRICS_TOKEN` gives a scraper the `operate` scope in every mode.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import { httpRequestsRejectedTotal } from '../../04-devops-reliability/observability/metrics.js';
import { sendProblem } from '../problem-details.js';
import type { AuditEvent } from './audit-log.js';
import { createKeyVerifier, SCOPES, type ApiKeyRecord, type Scope } from './api-keys.js';

export type AuthMode = 'off' | 'optional' | 'required';
/** `public` routes never need a key. */
export type RouteAccess = Scope | 'public';

export interface Access {
  /** The authenticated caller, or null for an anonymous one. */
  readonly key: Pick<ApiKeyRecord, 'id' | 'name'> | null;
  readonly scopes: readonly Scope[];
  /** Set when the request had an Authorization header that does not work. */
  readonly rejected?: 'malformed' | 'unknown';
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express { interface Locals { access?: Access; audit?: (event: AuditEvent, outcome: string) => void } }
}

export interface AuthSettings {
  readonly mode: AuthMode;
  readonly keys: readonly ApiKeyRecord[];
  readonly metricsToken?: string;
  /** Whether anonymous callers see operational detail while `mode` is `off`. */
  readonly openDetail: boolean;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest();

export type Authenticate = (authorization: string | undefined) => Access;

export function createAuthenticator({ mode, keys, metricsToken, openDetail }: AuthSettings): Authenticate {
  const verify = createKeyVerifier(keys);
  const anonymous: Access = { key: null, scopes: mode === 'required' ? [] : mode === 'off' && openDetail ? SCOPES : ['read', 'run'] };
  const scraper: Access = { key: { id: 'metrics-token', name: 'METRICS_TOKEN' }, scopes: ['operate'] };
  const metricsHash = metricsToken ? sha256(metricsToken) : null;
  return authorization => {
    if (authorization === undefined) return anonymous;
    if (metricsHash) {
      const token = /^Bearer +(\S+)$/i.exec(authorization)?.[1];
      if (token && timingSafeEqual(sha256(token), metricsHash)) return scraper;
    }
    if (mode === 'off') return anonymous;
    // A key that does not work is refused even where anonymous access is allowed. Otherwise a
    // revoked key would seem to work, with fewer rights.
    const token = /^Bearer +(\S+)$/i.exec(authorization)?.[1];
    if (!token) return { key: null, scopes: [], rejected: 'malformed' };
    const record = verify(token);
    return record ? { key: { id: record.id, name: record.name }, scopes: record.scopes } : { key: null, scopes: [], rejected: 'unknown' };
  };
}

export function identifyCaller(authenticate: Authenticate): RequestHandler {
  return (req, res, next) => {
    res.locals.access = authenticate(req.headers.authorization);
    next();
  };
}

/** Whether this response may include hosts, memory use and similar detail. */
export function seesDetail(res: Response): boolean {
  return res.locals.access?.scopes.includes('operate') ?? false;
}

export interface Refusal { status: 401 | 403; challenge: string; detail: string; event: AuditEvent; outcome: string }

/** Why this caller may not use a route, or null when it may. */
export function refusal(access: Access | undefined, needed: RouteAccess): Refusal | null {
  if (needed === 'public' || access?.scopes.includes(needed)) return null;
  const realm = 'Bearer realm="modern-backend-lab"';
  if (access?.rejected) {
    return {
      event: 'authentication_failed', outcome: `${access.rejected}_key`,
      status: 401, challenge: `${realm}, error="${access.rejected === 'malformed' ? 'invalid_request' : 'invalid_token'}"`,
      detail: access.rejected === 'malformed' ? 'The Authorization header must read: Bearer <API key>' : 'This API key is unknown or revoked',
    };
  }
  if (!access?.key) return { event: 'authentication_failed', outcome: 'missing_key', status: 401, challenge: realm, detail: `This request needs an API key with the ${needed} scope` };
  return { event: 'access_denied', outcome: `needs_${needed}`, status: 403, challenge: `${realm}, error="insufficient_scope", scope="${needed}"`, detail: `This API key does not have the ${needed} scope` };
}

/** Answers and returns false when the caller may not use the route. */
export function admits(needed: RouteAccess, req: Request, res: Response): boolean {
  const refused = refusal(res.locals.access, needed);
  if (!refused) return true;
  httpRequestsRejectedTotal.inc({ reason: refused.status === 401 ? 'unauthenticated' : 'forbidden' });
  res.locals.audit?.(refused.event, refused.outcome);
  res.setHeader('WWW-Authenticate', refused.challenge);
  res.setHeader('Cache-Control', 'no-store');
  sendProblem(req, res, refused.status, refused.status === 401 ? 'unauthenticated' : 'forbidden', refused.detail,
    refused.status === 403 ? { requiredScope: needed } : {});
  return false;
}
