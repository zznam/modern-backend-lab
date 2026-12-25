import { apiRoutes } from './api-routes.js';
import { experimentInput, stringInput } from '../http-validation.js';
import { httpRequestsRejectedTotal } from '../04-devops-reliability/observability/metrics.js';
import { sendProblem } from '../platform/problem-details.js';
import { findExperiment } from '../experiments/registry.js';
import { IdempotencyConflictError } from '../experiments/jobs.js';
import type { AppRuntime } from '../app-runtime.js';
import { fieldsForExperiment } from './fields.js';

export function jobsRouter(runtime: AppRuntime) {
  const router = apiRoutes();
  const { config, jobQueue } = runtime;
  // Queued alternative to /run: 202 Accepted now, the result at the job URL once a slot frees.
  router.post('/api/experiments/jobs', (req, res) => {
    const { experimentId, params } = experimentInput(req.body, fieldsForExperiment);
    const definition = findExperiment(experimentId);
    if (!definition) return sendProblem(req, res, 404, 'not-found', `Unknown experimentId: ${experimentId}`);
    const idempotencyKey = req.headers['idempotency-key'];
    if (idempotencyKey !== undefined) stringInput(idempotencyKey, 'Idempotency-Key', 200);
    let submitted;
    try {
      submitted = jobQueue.submit(definition, params, String(res.getHeader('X-Correlation-ID')), idempotencyKey as string | undefined);
    } catch (err) {
      if (err instanceof IdempotencyConflictError) return sendProblem(req, res, 422, 'unprocessable', err.message);
      throw err;
    }
    if (!submitted) {
      httpRequestsRejectedTotal.inc({ reason: 'job_queue_full' });
      res.setHeader('Retry-After', '5');
      return sendProblem(req, res, 429, 'concurrency-limit', `The job queue is full (${config.jobs.maxQueued} waiting). Try again shortly.`);
    }
    const location = `/api/experiments/jobs/${submitted.job.id}`;
    res.setHeader('Location', location);
    res.setHeader('Retry-After', '1');
    if (!submitted.created) res.setHeader('X-Idempotent-Replay', 'true');
    res.status(202).json({ job: submitted.job, url: location });
  });

  router.get('/api/experiments/jobs/:id', (req, res) => {
    const job = /^[0-9a-f-]{36}$/.test(req.params.id) ? jobQueue.get(req.params.id) : undefined;
    if (!job) return sendProblem(req, res, 404, 'not-found', 'No such job; finished jobs expire');
    res.setHeader('Cache-Control', 'no-store');
    if (job.status === 'queued' || job.status === 'running') res.setHeader('Retry-After', '1');
    res.json({ job });
  });
  return router.build();
}
