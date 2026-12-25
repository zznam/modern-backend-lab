import express from 'express';
import type { AppRuntime } from '../app-runtime.js';

export function eventsRouter(runtime: AppRuntime) {
  const router = express.Router();
  const { eventHub } = runtime;
  // Live feed of experiment runs and job state changes, resumable with Last-Event-ID.
  router.get('/api/experiments/events', eventHub.handle);
  return router;
}
