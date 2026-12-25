import { apiRoutes, RUN_COST } from './api-routes.js';
import { experimentInput, stringInput, knownKeys, InputError, queryInteger } from '../http-validation.js';
import { httpRequestsRejectedTotal } from '../04-devops-reliability/observability/metrics.js';
import { sendProblem } from '../platform/problem-details.js';
import { findExperiment } from '../experiments/registry.js';
import { callerKey } from '../platform/rate-limit.js';
import { IdempotencyConflictError, ClientQueueFull, jobStatuses } from '../experiments/jobs.js';
import type { AppRuntime } from '../app-runtime.js';
import { fieldsForExperiment } from './fields.js';

export function jobsRouter(runtime: AppRuntime) {
  const router = apiRoutes();
  const { config, jobQueue } = runtime;
  router.get('/api/experiments/jobs', 'read', async (req, res) => {
    knownKeys(req.query, 'query', ['status', 'experimentId', 'limit', 'cursor']);
    const limit = queryInteger(req.query.limit, 'limit', 20, 1, 100);
    const cursor = queryInteger(req.query.cursor, 'cursor', Number.MAX_SAFE_INTEGER, 1, Number.MAX_SAFE_INTEGER);
    const status = req.query.status === undefined ? undefined : stringInput(req.query.status, 'status', 32);
    if (status && !jobStatuses.some(value => value === status)) throw new InputError('Unknown job status');
    const experimentId = req.query.experimentId === undefined ? undefined : stringInput(req.query.experimentId, 'experimentId', 100);
    if (experimentId && !findExperiment(experimentId)) throw new InputError('Unknown experimentId');
    res.setHeader('Cache-Control', 'no-store');
    res.json(await jobQueue.list({ limit, cursor, status, experimentId }));
  });

  // Queued alternative to /run: 202 Accepted now, the result at the job URL once a slot frees.
  router.post('/api/experiments/jobs', 'run', async (req, res) => {
    const { experimentId, params } = experimentInput(req.body, fieldsForExperiment);
    const definition = findExperiment(experimentId);
    if (!definition) return sendProblem(req, res, 404, 'not-found', `Unknown experimentId: ${experimentId}`);
    const idempotencyKey = req.headers['idempotency-key'];
    if (idempotencyKey !== undefined) stringInput(idempotencyKey, 'Idempotency-Key', 200);
    let submitted;
    try {
      submitted = await jobQueue.submit(definition, params, String(res.getHeader('X-Correlation-ID')), idempotencyKey as string | undefined, callerKey(req, res));
    } catch (err) {
      if (err instanceof ClientQueueFull) {
        httpRequestsRejectedTotal.inc({ reason: 'job_client_limit' });
        res.setHeader('Retry-After', '5');
        return sendProblem(req, res, 429, 'concurrency-limit', err.message);
      }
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
  }, RUN_COST);

  router.get('/api/experiments/jobs/:id', 'read', async (req, res) => {
    const job = /^[0-9a-f-]{36}$/.test(req.params.id) ? await jobQueue.get(req.params.id) : undefined;
    if (!job) return sendProblem(req, res, 404, 'not-found', 'No such job; finished jobs expire');
    res.setHeader('Cache-Control', 'no-store');
    if (job.status === 'queued' || job.status === 'running') res.setHeader('Retry-After', '1');
    res.json({ job });
  });
  router.delete('/api/experiments/jobs/:id', 'run', async (req, res) => {
    const job = await jobQueue.cancel(req.params.id);
    if (!job) return sendProblem(req, res, 404, 'not-found', 'No such job; finished jobs expire');
    if (job === 'finished') return sendProblem(req, res, 409, 'conflict', 'This job has already finished');
    res.setHeader('Cache-Control', 'no-store');
    res.json({ job });
  });
  return router.build();
}
