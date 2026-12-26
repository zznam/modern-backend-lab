import { apiRoutes, RUN_COST, SWEEP_COST } from './api-routes.js';
import express, { type Request } from 'express';
import { experimentControls, experimentInput, EXPERIMENT_PARAM_BOUNDS, InputError, knownKeys, queryInteger, stringInput, integerInput, objectInput } from '../http-validation.js';
import { ContextLogger } from '../04-devops-reliability/observability/logger.js';
import { httpRequestsRejectedTotal } from '../04-devops-reliability/observability/metrics.js';
import { withActiveSpan } from '../platform/storage-spans.js';
import { DistributedTracer } from '../04-devops-reliability/observability/tracer.js';
import { sendProblem, type ProblemType } from '../platform/problem-details.js';
import { SpanKind, SpanStatus, nowUnixNano } from '../platform/otlp-exporter.js';
import { EXPERIMENTS, TRACKS, findExperiment } from '../experiments/registry.js';
import type { AppRuntime } from '../app-runtime.js';
import { fieldsForExperiment } from './fields.js';

export function experimentsRouter(runtime: AppRuntime) {
  const router = apiRoutes();
  const { config, traceExporter, experimentRunner } = runtime;
  // Numeric control bounds the dispatcher enforces, so clients can validate before submitting.
  router.get('/api/experiments/controls', 'read', (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json({ params: experimentControls() });
  });

  // The catalog is generated from the registry the dispatcher uses, so it cannot drift from it.
  router.get('/api/experiments', 'read', (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json({
      tracks: TRACKS,
      limits: { maxConcurrent: config.experiments.maxConcurrent, timeoutMs: config.experiments.timeoutMs },
      experiments: [...EXPERIMENTS.values()].map(experiment => ({
        id: experiment.id,
        track: experiment.track,
        trackName: TRACKS[experiment.track],
        title: experiment.title,
        deterministic: experiment.deterministic,
        controls: experiment.controls.map(name => {
          const [min, max] = EXPERIMENT_PARAM_BOUNDS[name];
          return { name, type: 'integer', min, max };
        }),
        resultUrl: experiment.deterministic ? `/api/experiments/${experiment.id}/result` : null,
      })),
    });
  });

  router.get('/api/experiments/history', 'read', (req, res) => {
    knownKeys(req.query, 'history query', ['limit']);
    const limit = queryInteger(req.query.limit, 'limit', 50, 1, config.experiments.historySize);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ runs: experimentRunner.recent(limit), activeRuns: experimentRunner.activeRuns(), cachedResults: experimentRunner.cachedResults() });
  });

  async function respondWithRun(req: Request, res: express.Response, experimentId: string, params: Record<string, any>, cacheable: boolean,
    sweep?: { control: string; points: Record<string, number>[] }) {
    const definition = findExperiment(experimentId);
    // Unknown IDs are refused before admission control, so they never occupy a slot or earn a 429.
    if (!definition) return sendProblem(req, res, 404, 'not-found', `Unknown experimentId: ${experimentId}`);
    const correlationId = String(res.getHeader('X-Correlation-ID'));
    const spanStart = nowUnixNano();
    const trace = res.locals.trace;
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    res.once('close', disconnect);
    const context = {
      correlationId, traceId: trace?.traceId, traceExported: Boolean(traceExporter && trace?.sampled), signal: controller.signal,
    };
    const start = () => sweep
      ? experimentRunner.sweep(definition, sweep.control, sweep.points, context)
      : experimentRunner.run(definition, params, context);
    // Chosen before the run, so that database calls made during it can name it as their parent.
    const spanId = DistributedTracer.generateSpanId();
    const outcome = await (traceExporter && trace ? withActiveSpan({ ...trace, spanId }, start) : start()).finally(() => res.off('close', disconnect));
    if (traceExporter && trace) {
      trace.children.push({
        traceState: trace.traceState,
        traceId: trace.traceId, spanId, parentSpanId: trace.spanId,
        name: `experiment ${definition.id}`, kind: SpanKind.INTERNAL, startTimeUnixNano: spanStart, endTimeUnixNano: nowUnixNano(),
        attributes: { 'experiment.id': definition.id, 'experiment.outcome': outcome.kind, 'experiment.cache': outcome.kind === 'ok' ? outcome.cache : undefined },
        status: outcome.kind === 'ok' ? SpanStatus.OK : outcome.kind === 'busy' ? SpanStatus.UNSET : SpanStatus.ERROR,
      });
    }
    const problem = (status: number, type: ProblemType, detail: string, extensions?: Record<string, unknown>) =>
      sendProblem(req, res, status, type, detail, extensions);
    switch (outcome.kind) {
      case 'cancelled': return; // The response socket closed.
      case 'busy':
        httpRequestsRejectedTotal.inc({ reason: 'concurrency_limit' });
        res.setHeader('Retry-After', '1');
        return problem(429, 'concurrency-limit', `${config.experiments.maxConcurrent} experiments are already running. Try again shortly.`);
      case 'timeout':
        return problem(504, 'experiment-timeout', `Experiment ${experimentId} exceeded its ${outcome.timeoutMs} ms deadline`);
      case 'error':
        ContextLogger.error('Experiment failed', outcome.error, { experimentId });
        return problem(500, 'internal', 'Experiment failed', { correlationId });
      case 'ok':
        res.setHeader('X-Cache', outcome.cache);
        if (definition.deterministic) res.setHeader('ETag', outcome.etag);
        // A shared cache must not hand a result to callers without a key.
        if (cacheable) res.setHeader('Cache-Control', `${config.auth.mode === 'required' ? 'private' : 'public'}, max-age=86400, immutable`);
        return res.json(outcome.body);
    }
  }

  router.post('/api/experiments/sweeps', 'run', async (req, res) => {
    const body = objectInput(req.body, 'request');
    knownKeys(body, 'request', ['experimentId', 'control', 'start', 'end', 'step', 'params']);
    const experimentId = stringInput(body.experimentId, 'experimentId', 80);
    const definition = findExperiment(experimentId);
    if (!definition) return sendProblem(req, res, 404, 'not-found', 'Unknown experiment');
    const control = stringInput(body.control, 'control', 80);
    if (!definition.deterministic || !definition.controls.includes(control)) {
      throw new InputError('Choose a numeric control on a deterministic experiment');
    }
    const params = body.params === undefined ? {} : objectInput(body.params, 'params');
    if (Object.hasOwn(params, control)) throw new InputError('Omit the swept control from params');
    const bounds = EXPERIMENT_PARAM_BOUNDS[control];
    const start = integerInput(body.start, 'start', ...bounds);
    const end = integerInput(body.end, 'end', ...bounds);
    const step = integerInput(body.step, 'step', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    const intervals = (end - start) / step;
    if (!step || !Number.isInteger(intervals) || intervals < 0 || intervals >= 50) {
      throw new InputError('Use a nonzero step reaching the endpoint in at most 50 points');
    }
    // Validate every combination before using any worker time or cache space.
    const points = Array.from({ length: intervals + 1 }, (_, i) =>
      experimentInput({ experimentId, params: { ...params, [control]: start + step * i } }, fieldsForExperiment).params);
    await respondWithRun(req, res, experimentId, params, false, { control, points });
  }, SWEEP_COST);

  router.post('/api/experiments/run', 'run', async (req, res) => {
    const { experimentId, params } = experimentInput(req.body, fieldsForExperiment);
    await respondWithRun(req, res, experimentId, params, false);
  }, RUN_COST);

  // Deterministic results are pure functions of their controls, so they are safe to serve over GET
  // and cache in browsers and CDNs. Experiments with side effects stay POST-only.
  router.get('/api/experiments/:id/result', 'run', async (req, res) => {
    const definition = findExperiment(req.params.id);
    if (!definition) return sendProblem(req, res, 404, 'not-found', `Unknown experimentId: ${req.params.id}`);
    if (!definition.deterministic) {
      res.setHeader('Allow', 'POST');
      return sendProblem(req, res, 405, 'method-not-allowed', `${definition.id} has side effects; run it with POST /api/experiments/run`);
    }
    const params: Record<string, number> = {};
    for (const [name, value] of Object.entries(req.query)) {
      if (!definition.controls.includes(name)) throw new InputError(`${name} is not a control of ${definition.id}; expected ${definition.controls.join(', ')}`);
      const [min, max] = EXPERIMENT_PARAM_BOUNDS[name];
      params[name] = queryInteger(value, name, min, min, max);
    }
    const validated = experimentInput({ experimentId: definition.id, params }, fieldsForExperiment);
    await respondWithRun(req, res, definition.id, validated.params, true);
  }, RUN_COST);
  return router.build();
}
