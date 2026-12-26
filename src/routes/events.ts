import { apiRoutes } from './api-routes.js';
import type { AppRuntime } from '../app-runtime.js';

export function eventsRouter(runtime: AppRuntime) {
  const router = apiRoutes();
  const { eventHub } = runtime;
  // Live feed of experiment runs and job state changes, resumable with Last-Event-ID.
  router.get('/api/experiments/events', 'read', eventHub.handle);
  return router.build();
}
