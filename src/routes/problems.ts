import type { ProblemType } from '../platform/problem-details.js';
import { apiRoutes } from './api-routes.js';

interface Guidance {
  meaning: string;
  cause: string;
  retry: string;
  example: string;
}

const catalog: Record<ProblemType, Guidance> = {
  'invalid-input': {
    meaning: 'The request failed validation.', cause: 'A field was missing, misspelled or out of range.',
    retry: 'Correct the request first.', example: 'An order page was requested with limit=0.',
  },
  'not-found': {
    meaning: 'The resource could not be found.', cause: 'The ID was unknown or the record expired.',
    retry: 'Check the address or refresh the listing first.', example: 'A completed job has passed its retention period.',
  },
  'method-not-allowed': {
    meaning: 'The resource does not support that HTTP method.', cause: 'A client used the wrong operation.',
    retry: 'Read the Allow header before changing the request.', example: 'DELETE was sent to the orders collection.',
  },
  conflict: {
    meaning: 'The request conflicts with existing state.', cause: 'The current order status rules prevent the transition.',
    retry: 'Read the current resource before choosing another action.', example: 'A client tried to reopen a completed order.',
  },
  'precondition-failed': {
    meaning: 'The version supplied by the client is stale.', cause: 'The record changed after it was read.',
    retry: 'Read the latest version and review the change before resubmitting.', example: 'Two clients updated the same order.',
  },
  'precondition-required': {
    meaning: 'A conditional update needs a version.', cause: 'The If-Match header is missing.',
    retry: 'Fetch the resource and include its ETag in If-Match.', example: 'An order status update omitted the validator.',
  },
  'payload-too-large': {
    meaning: 'The request body exceeds the size limit.', cause: 'The submitted JSON is too large.',
    retry: 'Reduce the payload first.', example: 'A document exceeds the 64 KiB body limit.',
  },
  'unsupported-media-type': {
    meaning: 'The server cannot decode this representation.', cause: 'A charset or content encoding is unsupported.',
    retry: 'Send UTF-8 JSON using a supported encoding.', example: 'A JSON request declares an unsupported charset.',
  },
  unprocessable: {
    meaning: 'The request cannot be applied.', cause: 'A business rule or an idempotency constraint failed.',
    retry: 'Review the details and correct the request before retrying.', example: 'A job key was reused for different parameters.',
  },
  'rate-limited': {
    meaning: 'The client used its request allowance.', cause: 'A burst exhausted available tokens.',
    retry: 'Wait for Retry-After, then slow the sending rate.', example: 'A polling client sent too many requests.',
  },
  'concurrency-limit': {
    meaning: 'All execution slots or queue places are occupied.', cause: 'Other jobs are still running.',
    retry: 'Wait for Retry-After or use the queue when slots are busy.', example: 'A run arrived while every worker was occupied.',
  },
  overloaded: {
    meaning: 'The instance is shedding load.', cause: 'The event loop is falling behind.',
    retry: 'Back off before retrying safe operations.', example: 'A CPU spike delayed request processing.',
  },
  'shutting-down': {
    meaning: 'The instance is draining requests.', cause: 'A deployment or shutdown started.',
    retry: 'Retry safe operations on a ready instance.', example: 'A request reached a retiring replica.',
  },
  'experiment-timeout': {
    meaning: 'A run exceeded its deadline.', cause: 'The work took too long or a dependency stalled.',
    retry: 'Check for side effects before rerunning with smaller inputs.', example: 'A long benchmark exceeded its time budget.',
  },
  'storage-full': {
    meaning: 'The server has reached a storage limit.', cause: 'The order or replay store has no remaining capacity.',
    retry: 'Wait for capacity to become available or contact the operator.', example: 'A new order exceeded the configured maximum.',
  },
  'dependency-unavailable': {
    meaning: 'A service that the API needs is unreachable.', cause: 'The configured database is down or cannot be reached.',
    retry: 'Wait for Retry-After. Send an Idempotency-Key when you repeat an order.', example: 'Orders were requested while PostgreSQL was restarting.',
  },
  unauthenticated: {
    meaning: 'The request needs a valid API key.', cause: 'The Authorization header is missing or malformed, or the key is unknown or revoked.',
    retry: 'Send Authorization: Bearer followed by an active key.', example: 'A revoked key requested the metrics.',
  },
  forbidden: {
    meaning: 'The API key may not do this.', cause: 'The key lacks the scope named in requiredScope.',
    retry: 'Use a key with that scope. Repeating the request does not help.', example: 'A read key tried to run an experiment.',
  },
  internal: {
    meaning: 'The server could not finish the operation.', cause: 'An unexpected error occurred during processing.',
    retry: 'Keep the correlation ID. Retry only safe operations after a delay.', example: 'An experiment reported an unexpected failure.',
  },
};

export function problemRouter() {
  const router = apiRoutes();
  const entries = Object.entries(catalog).map(([id, guidance]) => ({ type: '/problems/' + id, ...guidance }));
  router.get('/problems', 'public', (req, res) => {
    res.vary('Accept');
    if (req.accepts(['json', 'html']) !== 'html') return res.json(entries);
    res.type('html').send(page('API problems', '<ul>' + entries.map(item =>
      '<li><a href="' + item.type + '">' + item.meaning + '</a></li>').join('') + '</ul>'));
  });
  router.get('/problems/:type', 'public', (req, res) => {
    const item = entries.find(entry => entry.type === '/problems/' + req.params.type);
    if (!item) return res.status(404).json({ error: 'Unknown problem type' });
    res.vary('Accept');
    if (req.accepts(['json', 'html']) !== 'html') return res.json(item);
    // Only catalog strings are rendered. No request values enter the HTML.
    res.type('html').send(page(item.meaning, '<h2>Likely cause</h2><p>' + item.cause +
      '</p><h2>What to do</h2><p>' + item.retry + '</p><h2>Example</h2><p>' + item.example +
      '</p><a href="/problems">All problems</a>'));
  });
  return router.build();
}

function page(title: string, body: string) {
  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark">' +
    '<title>' + title + '</title><main><h1>' + title + '</h1>' + body + '</main></html>';
}
