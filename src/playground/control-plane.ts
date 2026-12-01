import { alertEvaluator } from './alert-evaluator.js';
import { batchScheduler } from './batch-scheduler.js';
import type { Lab } from './model.js';

export const controlPlaneLabs: Lab[] = [batchScheduler, alertEvaluator];
