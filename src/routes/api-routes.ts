import { Router, type RequestHandler } from 'express';
import { sendProblem } from '../platform/problem-details.js';

/** Store the verbs when installing a handler. No inspection of Express internals or second path list. */
export function apiRoutes() {
  const router = Router();
  const methods = new Map<string, Set<string>>();
  const register = (method: 'get' | 'post' | 'patch' | 'delete') =>
    (path: string, handler: RequestHandler<Record<string, string>>) => {
      router[method](path, handler);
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
      return router;
    },
  };
}
