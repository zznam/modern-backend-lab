/**
 * Decides what a request may do.
 *
 * `off` lets everyone do everything, as a local lab needs. `optional` gives anonymous callers `read`
 * and `run`, so the pages keep working, and asks for a key for the rest. `required` serves only
 * public routes, such as the health probes, to anonymous callers.
 */
import type { Request, RequestHandler, Response } from 'express';
import { httpRequestsRejectedTotal } from '../../04-devops-reliability/observability/metrics.js';
import { sendProblem } from '../problem-details.js';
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
  namespace Express { interface Locals { access?: Access } }
}

const ANONYMOUS: Record<AuthMode, Access> = {
  off: { key: null, scopes: SCOPES },
  optional: { key: null, scopes: ['read', 'run'] },
  required: { key: null, scopes: [] },
};

export type Authenticate = (authorization: string | undefined) => Access;

export function createAuthenticator(mode: AuthMode, keys: readonly ApiKeyRecord[]): Authenticate {
  const verify = createKeyVerifier(keys);
  return authorization => {
    if (mode === 'off' || authorization === undefined) return ANONYMOUS[mode];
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

export interface Refusal { status: 401 | 403; challenge: string; detail: string }

/** Why this caller may not use a route, or null when it may. */
export function refusal(access: Access | undefined, needed: RouteAccess): Refusal | null {
  if (needed === 'public' || access?.scopes.includes(needed)) return null;
  const realm = 'Bearer realm="modern-backend-lab"';
  if (access?.rejected) {
    return {
      status: 401, challenge: `${realm}, error="${access.rejected === 'malformed' ? 'invalid_request' : 'invalid_token'}"`,
      detail: access.rejected === 'malformed' ? 'The Authorization header must read: Bearer <API key>' : 'This API key is unknown or revoked',
    };
  }
  if (!access?.key) return { status: 401, challenge: realm, detail: `This request needs an API key with the ${needed} scope` };
  return { status: 403, challenge: `${realm}, error="insufficient_scope", scope="${needed}"`, detail: `This API key does not have the ${needed} scope` };
}

/** Answers and returns false when the caller may not use the route. */
export function admits(needed: RouteAccess, req: Request, res: Response): boolean {
  const refused = refusal(res.locals.access, needed);
  if (!refused) return true;
  httpRequestsRejectedTotal.inc({ reason: refused.status === 401 ? 'unauthenticated' : 'forbidden' });
  res.setHeader('WWW-Authenticate', refused.challenge);
  res.setHeader('Cache-Control', 'no-store');
  sendProblem(req, res, refused.status, refused.status === 401 ? 'unauthenticated' : 'forbidden', refused.detail,
    refused.status === 403 ? { requiredScope: needed } : {});
  return false;
}
