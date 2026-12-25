import { apiRoutes } from '../routes/api-routes.js';
import { objectInput } from '../http-validation.js';
import { sendProblem } from '../platform/problem-details.js';
import { checkChallenge, publicChallenge } from './challenges.js';
import { labs } from './labs.js';
import { MAX_STEPS, reject, replay } from './model.js';

const catalog = labs.map(({ start, initial, ...metadata }) => ({ ...metadata, initialState: initial(), challenge: publicChallenge(metadata.id) }));
const byId = new Map(labs.map(lab => [lab.id, lab]));
const routes = apiRoutes();

routes.get('/', 'read', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json({ maxSteps: MAX_STEPS, labs: catalog });
});

routes.post('/:id/replay', 'run', (req, res) => {
  const lab = byId.get(req.params.id);
  if (!lab) return sendProblem(req, res, 404, 'not-found', 'Unknown simulator');
  const body = objectInput(req.body, 'Replay request');
  if (Object.keys(body).some(key => key !== 'commands')) reject('A replay accepts only a command list');
  res.json(replay(lab, body.commands));
});

routes.post('/:id/challenge', 'run', (req, res) => {
  const lab = byId.get(req.params.id);
  if (!lab) return sendProblem(req, res, 404, 'not-found', 'Unknown simulator');
  const body = objectInput(req.body, 'Challenge request');
  if (Object.keys(body).some(key => key !== 'commands')) reject('A challenge check accepts only a command list');
  res.json(checkChallenge(lab, body.commands));
});

export const playgroundRouter = routes.build();
