import { parentPort } from 'node:worker_threads';
import { grpc, models } from './worker-models.js';

const handlers = new Map([...models, grpc].map(definition => [definition.id, definition.run]));
// oxlint-disable-next-line typescript/no-misused-promises -- The handler catches everything and answers.
parentPort!.on('message', async ({ id, params }) => {
  try {
    const run = handlers.get(id);
    if (!run) throw new Error('Unknown worker model');
    const data = await run(params, { correlationId: 'worker' });
    parentPort!.postMessage({ ok: true, data });
  } catch (error) {
    parentPort!.postMessage({ ok: false, error });
  }
});
