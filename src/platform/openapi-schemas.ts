/**
 * Schemas of the JSON responses, for the OpenAPI document.
 *
 * They are strict on purpose: every field is listed, and one that the server can leave out is marked.
 * `tests/openapi-contract.test.ts` checks real responses against them, so a renamed or added field
 * fails there until it is described here.
 */
type Schema = Record<string, unknown>;

/** An object with exactly these fields. `optional` ones may be missing. */
export const fields = (required: Record<string, Schema>, optional: Record<string, Schema> = {}): Schema => ({
  type: 'object', additionalProperties: false, required: Object.keys(required), properties: { ...required, ...optional },
});
export const list = (items: Schema): Schema => ({ type: 'array', items });
export const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
/** Either null or a value of one simple type. */
const nullable = (type: string, rest: Schema = {}): Schema => ({ type: [type, 'null'], ...rest });
const either = (...schemas: Schema[]): Schema => ({ anyOf: schemas });

const text = { type: 'string' };
const number = { type: 'number' };
const integer = { type: 'integer' };
const count = { type: 'integer', minimum: 0 };
const flag = { type: 'boolean' };
const time = { type: 'string', format: 'date-time' };
const numbers = { type: 'object', additionalProperties: number };
const NULL = { type: 'null' };

const page = (pagination: Schema) => fields({ data: list(ref('Order')), pagination, scanComplexity: text });

const objective = (bad: string, share: string) => ({
  objective: number,
  windows: list(fields({ window: text, requests: count, [bad]: count, [share]: nullable('number'), burnRate: number })),
  alerts: fields({ fastBurn: flag, slowBurn: flag }),
  errorBudgetRemaining: number,
});

const input = { key: text, label: text };
const calculation = { id: text, inputs: numbers, label: text, unit: text };
const command = fields({ action: text }, { args: { type: 'object' } });

const jobStatus = { type: 'string', enum: ['queued', 'running', 'succeeded', 'failed', 'timeout', 'cancelled'] };
const job = {
  id: { type: 'string', format: 'uuid' }, experimentId: text, status: jobStatus, params: numbers, correlationId: text,
  attempts: count, nextAttemptAt: nullable('string', { format: 'date-time' }),
  progress: either(NULL, fields({ done: count, total: count, label: text })),
  createdAt: time, startedAt: nullable('string', { format: 'date-time' }), finishedAt: nullable('string', { format: 'date-time' }),
  cache: nullable('string'), error: nullable('string'),
};
const position = { ...nullable('integer'), description: 'Place in the queue, from 1, while queued' };

export const responseSchemas = {
  Job: fields({ ...job, result: either(NULL, ref('ExperimentResult')) }, { position }),
  JobPage: fields({ jobs: list(fields({ ...job, position })), nextCursor: nullable('string') }),
  Error: fields({ error: text }, { correlationId: text, requiredScope: text }),
  Health: fields({ status: { const: 'HEALTHY' }, timestamp: time }, {
    uptimeSeconds: count,
    memory: fields({
      rssMb: number, heapTotalMb: number, heapUsedMb: number, externalMb: number, heapLimitMb: number,
      v8Spaces: list(fields({ spaceName: text, sizeMb: number, usedMb: number, availableMb: number })),
    }),
  }),
  Readiness: fields({
    status: { type: 'string', enum: ['READY', 'DEGRADED', 'OVERLOADED'] },
    load: fields({
      eventLoopLagMs: number, maxEventLoopLagMs: number, sheddingEnabled: flag, activeExperiments: count,
      queuedJobs: count, openWebSockets: count, eventSubscribers: count,
    }),
    deployment: fields({ id: nullable('string'), commitSha: nullable('string') }),
    adapters: { type: 'object', additionalProperties: fields({
      mode: { type: 'string', enum: ['LIVE_DATABASE', 'IN_MEMORY_FALLBACK'] },
      status: { type: 'string', enum: ['CONNECTED', 'FALLBACK_READY', 'DISCONNECTED'] },
    }, { service: text, required: flag, endpoint: text, latencyMs: number, error: text }) },
  }),
  ServiceObjectives: fields({
    ...objective('errors', 'availability'), observedSince: time,
    latency: fields({ ...objective('slow', 'fractionUnderTarget'), targetMs: number }),
  }, {
    tracing: fields({ endpoint: nullable('string') }, { queued: count, exported: count, dropped: count, failed: count }),
  }),
  OrderPage: either(
    page(fields({ offset: count, limit: count, total: count, hasMore: flag })),
    page(fields({ nextCursor: nullable('string'), limit: count, hasMore: flag })),
  ),
  ExperimentCatalog: fields({
    tracks: { type: 'object', additionalProperties: text },
    limits: fields({ maxConcurrent: count, timeoutMs: count }),
    experiments: list(fields({
      id: text, track: integer, trackName: text, title: text, deterministic: flag, resultUrl: nullable('string'),
      controls: list(fields({ name: text, type: { const: 'integer' }, min: integer, max: integer })),
    })),
  }),
  ControlBounds: fields({ params: { type: 'object', additionalProperties: fields({ type: { const: 'integer' }, min: integer, max: integer }) } }),
  RunHistory: fields({
    runs: list(fields({
      experimentId: text, outcome: { type: 'string', enum: ['cancelled', 'ok', 'busy', 'timeout', 'error'] }, cache: nullable('string'),
      durationMs: number, correlationId: text, params: numbers, finishedAt: time,
    })),
    activeRuns: count, cachedResults: count,
  }),
  JobEnvelope: fields({ job: ref('Job') }),
  AcceptedJob: fields({ job: ref('Job'), url: text }),
  // `data` differs for each experiment. Every deterministic one has a model, a summary, metrics and steps.
  ExperimentResult: fields({ experimentId: text, executionDurationMs: number, data: {} }),
  CalculatorCatalog: fields({ calculators: list(fields({
    id: text, name: text, group: text, domain: text, description: text, assumption: text,
    inputs: list(fields({ ...input, unit: text, min: number, max: number, default: number }, { integer: flag })),
    output: fields({ label: text, unit: text }),
  })) }),
  Calculation: fields({ ...calculation, value: number }),
  CalculationChain: fields({ steps: list(fields({ ...calculation, from: { type: 'object', additionalProperties: count }, value: number })) }),
  Comparison: fields({
    ...calculation, field: text, reference: number,
    rows: list(fields({ input: number, value: nullable('number'), delta: nullable('number') })),
  }),
  SimulatorCatalog: fields({ maxSteps: count, labs: list(fields({
    id: text, title: text, area: text, description: text, invariants: list(text), example: list(command), initialState: {},
    actions: list(fields({ id: text, title: text, description: text, fields: list(either(
      fields({ ...input, type: { const: 'text' }, default: text, maxLength: count }),
      fields({ ...input, type: { const: 'integer' }, default: integer, min: integer, max: integer }),
      fields({ ...input, type: { const: 'choice' }, default: text, choices: list(text) }),
    )) })),
    challenge: either(NULL, fields({ title: text, goal: text, start: list(command), maxSteps: count, hints: list(text) })),
  })) }),
  Replay: fields({ steps: list(fields({ action: text, args: { type: 'object' }, observation: text, state: {} }, { violations: list(text) })), state: {} }),
  ChallengeCheck: fields({ solved: flag, reached: flag, steps: count, maxSteps: count }),
  ToolCatalog: fields({ tools: list(fields(
    { id: text, title: text, description: text, group: text, example: text, format: text, sourceLimit: count },
    { parameter: fields({ label: text, example: text }) },
  )) }),
  ProblemGuidance: fields({ type: text, meaning: text, cause: text, retry: text, example: text }),
  SimulatedTrace: fields({
    traceId: text, w3cHeader: text, totalDurationMs: number,
    spans: list(fields({
      traceId: text, spanId: text, name: text, service: text, startTime: number, durationMs: number, attributes: { type: 'object' },
      status: { type: 'string', enum: ['OK', 'ERROR'] },
    }, { parentSpanId: text, events: list({ type: 'object' }) })),
  }),
  Document: { type: 'object', required: ['openapi', 'info', 'paths', 'components'], properties: { openapi: { const: '3.1.0' } } },
};
