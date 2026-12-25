import { Router, type RequestHandler } from 'express';
import { sendProblem } from '../platform/problem-details.js';
import { admits, type RouteAccess } from '../platform/auth/access.js';
import { SCOPES } from '../platform/auth/api-keys.js';

/** Rate-limit tokens for work that keeps a lab worker busy. Other requests take one token. */
export const RUN_COST = 5;
export const SWEEP_COST = 10;

export interface DeclaredRoute { method: string; path: string; access: RouteAccess; /** Rate-limit tokens that one request takes. */ cost: number }

/** Store the verbs when installing a handler. No inspection of Express internals or second path list. */
export function apiRoutes() {
  const router = Router();
  const methods = new Map<string, Set<string>>();
  const declared: DeclaredRoute[] = [];
  const register = (method: 'get' | 'post' | 'patch' | 'delete') =>
    (path: string, access: RouteAccess, handler: RequestHandler<Record<string, string>>, cost = 1) => {
      // Fail at startup: a route without a scope would be open to everyone.
      if (access !== 'public' && !SCOPES.includes(access)) throw new Error(`${method.toUpperCase()} ${path} declares no valid scope`);
      declared.push({ method, path, access, cost });
      router[method]<Record<string, string>>(path, (req, res, next) => { if (admits(access, req, res)) next(); }, handler);
      const allowed = methods.get(path) ?? new Set<string>();
      allowed.add(method.toUpperCase());
      if (method === 'get') allowed.add('HEAD');
      methods.set(path, allowed);
    };

  return {
    get: register('get'),
    delete: register('delete'),
    post: register('post'),
    patch: register('patch'),
    build() {
      // Install these last so paths with several handlers retain normal dispatch.
      for (const [path, allowed] of methods) {
        const allow = [...allowed, 'OPTIONS'].join(', ');
        router.all(path, (req, res) => {
          res.setHeader('Allow', allow);
          if (req.method === 'OPTIONS') return res.status(204).end();
          sendProblem(req, res, 405, 'method-not-allowed', 'This resource accepts ' + allow);
        });
      }
      return Object.assign(router, { declared });
    },
  };
}
