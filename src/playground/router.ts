import { circuitBreaker } from './circuit-breaker.js';
import { Router } from 'express';
import { objectInput } from '../http-validation.js';
import { sendProblem } from '../platform/problem-details.js';
import { buddyAllocator } from './buddy-allocator.js';
import { bufferPool } from './buffer-pool.js';
import { consumerGroup } from './consumer-group.js';
import { controlPlaneLabs } from './control-plane.js';
import { dataLabs } from './data.js';
import { diskElevator } from './disk-elevator.js';
import { lsmTree } from './lsm-tree.js';
import { MAX_STEPS, reject, replay } from './model.js';
import { operationsLabs } from './operations.js';
import { recoveryLabs } from './recovery.js';
import { streamLabs } from './streams.js';
import { trafficLabs } from './traffic.js';
import { transactionalOutbox } from './transactional-outbox.js';

const labs = [
  ...streamLabs, ...dataLabs, ...operationsLabs, ...recoveryLabs, ...trafficLabs, ...controlPlaneLabs,
  lsmTree, bufferPool, transactionalOutbox, consumerGroup, buddyAllocator, diskElevator, circuitBreaker,
];
const catalog = labs.map(({ start, initial, ...metadata }) => ({ ...metadata, initialState: initial() }));
const byId = new Map(labs.map(lab => [lab.id, lab]));
export const playgroundRouter = Router();

playgroundRouter.get('/', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json({ maxSteps: MAX_STEPS, labs: catalog });
});

playgroundRouter.post('/:id/replay', (req, res) => {
  const lab = byId.get(req.params.id);
  if (!lab) return sendProblem(req, res, 404, 'not-found', 'Unknown simulator');
  const body = objectInput(req.body, 'Replay request');
  if (Object.keys(body).some(key => key !== 'commands')) reject('A replay accepts only a command list');
  res.json(replay(lab, body.commands));
});
