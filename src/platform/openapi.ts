/**
 * OpenAPI 3.1 description of the HTTP API, generated from the same tables the server enforces:
 * the experiment registry and the numeric control bounds. A new experiment or bound appears in the
 * document without a separate edit.
 */
import { orderIdPattern, orderStatuses } from '../02-api-security-db/rest-standards/rest-controller.js';
import { maxAmountMinor, orderCurrencies } from '../02-api-security-db/rest-standards/order-money.js';
import { EXPERIMENTS, TRACKS, experimentFields } from '../experiments/registry.js';
import type { DeclaredRoute } from '../routes/api-routes.js';
import { EXPERIMENT_PARAM_BOUNDS } from '../http-validation.js';

const json = (schema: object) => ({ 'application/json': { schema } });
const error = (description: string) => ({
  description,
  content: {
    ...json({ $ref: '#/components/schemas/Error' }),
    'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } },
  },
});
const ok = (description: string, schema: object = { type: 'object' }) => ({ description, content: json(schema) });

const experimentResult = {
  ...ok('Result', { $ref: '#/components/schemas/ExperimentResult' }),
  headers: {
    'X-Cache': { schema: { type: 'string', enum: ['HIT', 'MISS', 'COALESCED', 'BYPASS'] } },
    ETag: { schema: { type: 'string' } },
  },
};

export function buildOpenApiDocument(version: string, routes: readonly DeclaredRoute[]) {
  return describeAccess(describeApi(version), routes);
}

interface Operation { summary: string; responses: Record<string, unknown>; security?: Record<string, readonly string[]>[] }

/** Adds the scope of each operation, from the declaration that the server enforces. */
function describeAccess<Document extends { paths: object }>(document: Document, routes: readonly DeclaredRoute[]): Document {
  const paths = document.paths as Record<string, Record<string, Operation> | undefined>;
  for (const { path, method, access } of routes) {
    const operation = paths[path.replace(/:(\w+)/g, '{$1}')]?.[method];
    if (!operation) continue;
    // An empty requirement means that anonymous access can be enough, depending on AUTH_MODE.
    operation.security = access === 'public' ? [] : [{ apiKey: [access] }, {}];
    if (access !== 'public') Object.assign(operation.responses, { 401: error('An API key is needed, or the one sent does not work'), 403: error(`The API key lacks the ${access} scope`) });
  }
  return document;
}

function describeApi(version: string) {
  const orderResponse = (description: string) => ({
    ...ok(description, { $ref: '#/components/schemas/Order' }),
    headers: { ETag: { schema: { type: 'string' }, description: 'Strong validator for status changes' } },
  });
  const experimentIds = [...EXPERIMENTS.keys()];
  const deterministicIds = [...EXPERIMENTS.values()].filter(e => e.deterministic).map(e => e.id);
  const controlSchemas = Object.fromEntries(
    Object.entries(EXPERIMENT_PARAM_BOUNDS).map(([name, [minimum, maximum]]) => [name, { type: 'integer', minimum, maximum }]),
  );
  const controlQueryParameters = Object.entries(EXPERIMENT_PARAM_BOUNDS).map(([name, [minimum, maximum]]) => ({
    name, in: 'query', required: false, schema: { type: 'integer', minimum, maximum },
    description: `Used by: ${[...EXPERIMENTS.values()].filter(e => e.deterministic && e.controls.includes(name)).map(e => e.id).join(', ')}`,
  })).filter(parameter => !parameter.description.endsWith(': '));
  const orderFields = {
    customerName: { type: 'string', minLength: 1, maxLength: 200 },
    amountMinor: { type: 'integer', minimum: 1, maximum: maxAmountMinor },
    currency: { type: 'string', enum: orderCurrencies, default: 'USD' },
    amount: { type: 'number', deprecated: true, exclusiveMinimum: 0, description: 'Major units, exact to the currency precision' },
  };
  const admission = { 429: error('Rate limit or concurrency limit reached; see Retry-After'), 503: error('Overloaded, shutting down, or missing a required service; see Retry-After') };

  return {
    openapi: '3.1.0',
    info: {
      title: 'Modern Backend Lab API',
      version,
      description: 'Runnable backend-engineering experiments, calculators and simulators. Send `Accept: application/problem+json` to receive RFC 9457 error documents.',
    },
    tags: Object.values(TRACKS).map(name => ({ name })),
    paths: {
      '/api/v1/health': { get: { summary: 'Liveness probe', responses: { 200: ok('Process is running') } } },
      '/api/v1/ready': { get: { summary: 'Readiness probe: storage adapters, load shedding and drain state', responses: { 200: ok('Ready, or DEGRADED while an optional dependency is down'), 503: ok('A required dependency is down, or the server is overloaded or draining') } } },
      '/metrics': { get: { summary: 'Prometheus metrics', responses: { 200: { description: 'Text exposition format', content: { 'text/plain': { schema: { type: 'string' } } } } } } },
      '/api/csp-reports': { post: { summary: 'Receives Content Security Policy violation reports from browsers', requestBody: { required: true, content: {
        'application/csp-report': { schema: { type: 'object', required: ['csp-report'], properties: { 'csp-report': { type: 'object' } } } },
        'application/reports+json': { schema: { type: 'array', maxItems: 20, items: { type: 'object' } } },
      } }, responses: { 204: { description: 'Counted' }, 400: error('Not a report'), 413: error('Larger than 16 KB') } } },
      '/.well-known/security.txt': { get: { summary: 'Where to report security problems (RFC 9116)', responses: { 200: { description: 'Contact and expiry date', content: { 'text/plain': { schema: { type: 'string' } } } } } } },
      '/api/openapi.json': { get: { summary: 'This document', responses: { 200: ok('OpenAPI 3.1 document') } } },
      '/api/v1/orders': {
        get: {
          summary: 'List orders with offset or keyset cursor pagination',
          parameters: [
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 10 } },
            { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
            { name: 'cursor', in: 'query', schema: { type: 'string' }, description: 'Base64-encoded order ID; switches to keyset pagination' },
            { name: 'status', in: 'query', schema: { $ref: '#/components/schemas/OrderStatus' } },
          ],
          responses: { 200: ok('A page of orders'), 400: error('Invalid pagination'), ...admission },
        },
        post: {
          summary: 'Create an order; replays safely with Idempotency-Key',
          parameters: [{ name: 'Idempotency-Key', in: 'header', schema: { type: 'string', maxLength: 200 } }],
          requestBody: { required: true, content: json({
            type: 'object', additionalProperties: false, required: ['customerName'], properties: orderFields,
            oneOf: [{ required: ['amountMinor'] }, { required: ['amount'] }],
          }) },
          responses: { 201: orderResponse('Created'), 400: error('Unknown field or malformed request'), 507: error('Order or idempotency storage is full'), 409: error('Same key, request in flight'), 422: error('Invalid order or key reused with a different payload'), ...admission },
        },
      },
      '/api/v1/orders/{id}': {
        patch: {
          summary: 'Advance or cancel an order using its current strong ETag',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: orderIdPattern.source } },
            { name: 'If-Match', in: 'header', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: true, content: json({
            type: 'object', required: ['status'], additionalProperties: false,
            properties: { status: { $ref: '#/components/schemas/OrderStatus' } },
          }) },
          responses: {
            200: orderResponse('Updated order'), 400: error('Malformed ID or status'), 404: error('No such order'),
            409: error('Invalid transition'), 412: error('Stale ETag'), 428: error('Missing If-Match'), ...admission,
          },
        },
        get: {
          summary: 'Read one order; supports If-None-Match',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: orderIdPattern.source } }],
          responses: { 200: orderResponse('The order'), 304: { description: 'Not modified' }, 400: error('Malformed ID'), 404: error('No such order'), ...admission },
        },
      },
      '/api/experiments': { get: { summary: 'Experiment catalog', responses: { 200: ok('Every experiment with its track, controls and cacheability') } } },
      '/api/experiments/controls': { get: { summary: 'Numeric control bounds', responses: { 200: ok('Bounds keyed by control name') } } },
      '/api/experiments/history': {
        get: {
          summary: 'Most recent experiment runs, newest first',
          parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } }],
          responses: { 200: ok('Run history') },
        },
      },
      '/api/experiments/sweeps': {
        post: {
          summary: 'Sweep a deterministic control over up to 50 inclusive points on one slot',
          requestBody: { required: true, content: json({
            type: 'object', additionalProperties: false, required: ['experimentId', 'control', 'start', 'end', 'step'],
            properties: {
              experimentId: { type: 'string' }, control: { type: 'string' }, params: { type: 'object' },
              start: { type: 'integer' }, end: { type: 'integer' }, step: { type: 'integer', not: { const: 0 } },
            },
          }) },
          responses: {
            200: experimentResult, 400: error('Invalid sweep'), 404: error('Unknown experiment'),
            500: error('Experiment failed'), 504: error('Sweep exceeded its deadline'), ...admission,
          },
        },
      },
      '/api/experiments/run': {
        post: {
          summary: 'Run an experiment',
          requestBody: { required: true, content: json({ $ref: '#/components/schemas/ExperimentRequest' }) },
          responses: {
            200: experimentResult,
            400: error('Invalid input'), 404: error('Unknown experiment'), 500: error('Experiment failed'), 504: error('Experiment exceeded its deadline'), ...admission,
          },
        },
      },
      '/api/v1/slo': { get: { summary: 'Live availability and latency objectives with observation start, window burn rates and alert state', responses: { 200: ok('SLO snapshot') } } },
      '/api/experiments/jobs': {
        get: {
          summary: 'Newest retained jobs first, without results',
          parameters: [
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
            { name: 'cursor', in: 'query', schema: { type: 'string', pattern: '^[0-9]+$' } },
            { name: 'status', in: 'query', schema: { type: 'string', enum: ['queued', 'running', 'succeeded', 'failed', 'timeout', 'cancelled'] } },
            { name: 'experimentId', in: 'query', schema: { type: 'string' } },
          ],
          responses: {
            200: ok('Job summaries', { type: 'object', required: ['jobs', 'nextCursor'], properties: {
              jobs: { type: 'array', items: { $ref: '#/components/schemas/Job', not: { required: ['result'] } } },
              nextCursor: { type: ['string', 'null'] },
            } }),
            400: error('Invalid filter or page'),
          },
        },
        post: {
          summary: 'Queue an experiment; the result appears at the returned URL',
          parameters: [{ name: 'Idempotency-Key', in: 'header', schema: { type: 'string', maxLength: 200 } }],
          requestBody: { required: true, content: json({ $ref: '#/components/schemas/ExperimentRequest' }) },
          responses: {
            202: { ...ok('Accepted', { type: 'object', properties: { job: { $ref: '#/components/schemas/Job' }, url: { type: 'string' } } }), headers: { Location: { schema: { type: 'string' } } } },
            400: error('Invalid input'), 404: error('Unknown experiment'), 422: error('Idempotency-Key reused for a different request'), 429: error('Job queue is full'),
          },
        },
      },
      '/api/experiments/jobs/{id}': {
        delete: {
          summary: 'Cancel a queued or running job',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: { 200: ok('Cancelled', { type: 'object', properties: { job: { $ref: '#/components/schemas/Job' } } }),
            404: error('Unknown or expired job'), 409: error('Already finished') },
        },
        get: {
          summary: 'Job status, queue position and, once finished, the result',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: { 200: ok('The job', { type: 'object', properties: { job: { $ref: '#/components/schemas/Job' } } }), 404: error('Unknown or expired job') },
        },
      },
      '/api/experiments/events': {
        get: {
          summary: 'Server-Sent Events: `run` for each experiment run, `job` for each job state change and `progress` for work updates',
          parameters: [{ name: 'Last-Event-ID', in: 'header', schema: { type: 'string' }, description: 'Opaque event ID from an earlier event. When replicas share Redis, any of them accepts it. An unavailable cursor causes a reset event.' }],
          responses: { 200: { description: 'Event stream', content: { 'text/event-stream': { schema: { type: 'string' } } } }, 429: error('Subscriber limit reached') },
        },
      },
      '/api/experiments/{id}/result': {
        get: {
          summary: 'Cacheable result of a deterministic experiment',
          description: 'Only deterministic experiments are available here, because GET must not change state. Responses are immutable for a given set of controls.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', enum: deterministicIds } }, ...controlQueryParameters],
          responses: { 200: experimentResult, 304: { description: 'Not modified' }, 400: error('Invalid controls'), 404: error('Unknown experiment'), 405: error('Experiment is not deterministic; use POST /api/experiments/run'), ...admission },
        },
      },
      '/api/workbench': { get: { summary: 'Calculator catalog', responses: { 200: ok('Calculators with fields, units and bounds') } } },
      '/api/workbench/{id}': { post: { summary: 'Run a calculator', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { content: json({ type: 'object' }) }, responses: { 200: ok('Result'), 400: error('Invalid input'), 404: error('Unknown calculator') } } },
      '/api/workbench/chain': { post: { summary: 'Run up to eight calculators, feeding results into later steps', requestBody: { content: json({ type: 'object', required: ['steps'], properties: { steps: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, inputs: { type: 'object' }, from: { type: 'object', additionalProperties: { type: 'integer' }, description: 'Input key to the zero-based position of an earlier step' } } } } } }) }, responses: { 200: ok('Inputs and result of every step'), 400: error('Invalid step, unit mismatch or cycle') } } },
      '/api/workbench/{id}/compare': {
        post: {
          summary: 'Compare alternative values of one calculator input',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json({
            type: 'object', additionalProperties: false, required: ['inputs', 'field'],
            description: 'Send either values or a range. In a range, a point with no finite result has a null value.',
            properties: {
              inputs: { type: 'object', additionalProperties: { type: 'number' } },
              field: { type: 'string' },
              values: { type: 'array', minItems: 2, maxItems: 12, items: { type: 'number' } },
              range: { type: 'object', additionalProperties: false, required: ['from', 'to', 'points'], properties: {
                from: { type: 'number' }, to: { type: 'number' }, points: { type: 'integer', minimum: 2, maximum: 100 },
              } },
            },
          }) },
          responses: {
            200: ok('Results in the supplied order with changes relative to the reference', {
              type: 'object', properties: {
                id: { type: 'string' }, inputs: { type: 'object' }, field: { type: 'string' },
                label: { type: 'string' }, unit: { type: 'string' }, reference: { type: 'number' },
                rows: { type: 'array', items: { type: 'object', properties: {
                  input: { type: 'number' }, value: { type: 'number' }, delta: { type: 'number' },
                } } },
              },
            }),
            400: error('Invalid comparison'), 404: error('Unknown calculator'),
          },
        },
      },
      '/api/playground': { get: { summary: 'Simulator catalog', responses: { 200: ok('Simulators with operations and defaults') } } },
      '/api/playground/{id}/replay': { post: { summary: 'Replay simulator commands', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { content: json({ type: 'object', properties: { commands: { type: 'array', maxItems: 60 } } }) }, responses: { 200: ok('Steps and final state'), 400: error('Invalid transition'), 404: error('Unknown simulator') } } },
      '/api/playground/{id}/challenge': { post: { summary: 'Check a solution to the simulator\'s challenge', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { content: json({ type: 'object', properties: { commands: { type: 'array', maxItems: 60 } } }) }, responses: { 200: ok('Whether the goal was reached within the step limit'), 400: error('Invalid transition, or a timeline without the challenge setup'), 404: error('Unknown simulator') } } },
      '/api/artifact-tools': { get: { summary: 'Artifact toolkit catalog', responses: { 200: ok('Tool metadata and examples') } } },
    },
    components: {
      securitySchemes: {
        apiKey: { type: 'http', scheme: 'bearer', description: 'An API key. Its scopes are `read` (list and show), `run` (compute and change) and `operate` (operational detail). The server setting AUTH_MODE decides what works without a key.' },
      },
      schemas: {
        Error: { type: 'object', required: ['error'], properties: { error: { type: 'string' } } },
        Problem: {
          type: 'object', required: ['type', 'title', 'status', 'detail'],
          properties: { type: { type: 'string' }, title: { type: 'string' }, status: { type: 'integer' }, detail: { type: 'string' }, instance: { type: 'string' }, correlationId: { type: 'string' } },
        },
        OrderStatus: { type: 'string', enum: orderStatuses },
        Order: {
          type: 'object',
          properties: { id: { type: 'string' }, orderNumber: { type: 'integer' }, ...orderFields, status: { $ref: '#/components/schemas/OrderStatus' }, createdAt: { type: 'string', format: 'date-time' } },
        },
        ExperimentRequest: {
          type: 'object', additionalProperties: false, required: ['experimentId'],
          allOf: [...EXPERIMENTS.values()].map(definition => {
            const fields = experimentFields(definition);
            return {
              if: { properties: { experimentId: { const: definition.id } } },
              // oxlint-disable-next-line unicorn/no-thenable -- A JSON Schema keyword.
              then: { properties: { params: { propertyNames: fields.length ? { enum: fields } : false } } },
            };
          }),
          properties: { experimentId: { type: 'string', enum: experimentIds }, params: { type: 'object', properties: controlSchemas } },
        },
        Job: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' }, experimentId: { type: 'string' },
            status: { type: 'string', enum: ['queued', 'running', 'succeeded', 'failed', 'timeout', 'cancelled'] },
            attempts: { type: 'integer', minimum: 0 },
            nextAttemptAt: { type: ['string', 'null'], format: 'date-time' },
            progress: { type: ['object', 'null'], properties: { done: { type: 'integer' }, total: { type: 'integer' }, label: { type: 'string' } } },
            position: { type: ['integer', 'null'] }, params: { type: 'object' }, correlationId: { type: 'string' },
            createdAt: { type: 'string', format: 'date-time' }, startedAt: { type: ['string', 'null'] }, finishedAt: { type: ['string', 'null'] },
            cache: { type: ['string', 'null'] }, result: { oneOf: [{ $ref: '#/components/schemas/ExperimentResult' }, { type: 'null' }] }, error: { type: ['string', 'null'] },
          },
        },
        ExperimentResult: {
          type: 'object', required: ['experimentId', 'executionDurationMs', 'data'],
          properties: { experimentId: { type: 'string' }, executionDurationMs: { type: 'number' }, data: {} },
        },
      },
    },
  };
}
