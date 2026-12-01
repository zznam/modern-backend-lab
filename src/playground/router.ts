import { Router } from 'express';
import { objectInput } from '../http-validation.js';
import { controlPlaneLabs } from './control-plane.js';
import { dataLabs } from './data.js';
import { MAX_STEPS, reject, replay } from './model.js';
import { operationsLabs } from './operations.js';
import { recoveryLabs } from './recovery.js';
import { streamLabs } from './streams.js';
import { trafficLabs } from './traffic.js';

const labs = [...streamLabs, ...dataLabs, ...operationsLabs, ...recoveryLabs, ...trafficLabs, ...controlPlaneLabs];
const catalog = labs.map(({ start, initial, ...metadata }) => ({ ...metadata, initialState: initial() }));
const byId = new Map(labs.map(lab => [lab.id, lab]));
export const playgroundRouter = Router();

playgroundRouter.get('/', (_req, res) => {
  res.json({ maxSteps: MAX_STEPS, labs: catalog });
});

playgroundRouter.post('/:id/replay', (req, res) => {
  const lab = byId.get(req.params.id);
  if (!lab) return res.status(404).json({ error: 'Unknown simulator' });
  const body = objectInput(req.body, 'Replay request');
  if (Object.keys(body).some(key => key !== 'commands')) reject('A replay accepts only a command list');
  res.json(replay(lab, body.commands));
});
