import { Router } from 'express';
import { InputError, integerInput, objectInput } from '../http-validation.js';
import { sendProblem } from '../platform/problem-details.js';
import { dataCalculators } from './data.js';
import { mediaCalculators } from './media.js';
import { messagingCalculators } from './messaging.js';
import { operationsCalculators } from './operations.js';
import { runtimeCalculators } from './runtime.js';
import { searchCalculators } from './search.js';
import type { Calculator } from './types.js';

const collections = [
  { domain: 'Runtime & networking', calculators: runtimeCalculators },
  { domain: 'Data systems', calculators: dataCalculators },
  { domain: 'Service operations', calculators: operationsCalculators },
  { domain: 'Messaging systems', calculators: messagingCalculators },
  { domain: 'Search engineering', calculators: searchCalculators },
  { domain: 'Media delivery', calculators: mediaCalculators },
];

const catalog = collections.flatMap(({ domain, calculators }) =>
  calculators.map(({ calculate, ...metadata }) => ({ ...metadata, domain })),
);
const byId = new Map(collections.flatMap(({ calculators }) =>
  calculators.map(calculator => [calculator.id, calculator] as const),
));

function readValues(calculator: Calculator, supplied: unknown): Record<string, number> {
  const overrides = objectInput(supplied, 'Request body');
  for (const key of Object.keys(overrides)) {
    if (!calculator.inputs.some(input => input.key === key)) throw new InputError(`Unknown input: ${key}`);
  }
  return Object.fromEntries(calculator.inputs.map(input => {
    const value = Object.hasOwn(overrides, input.key) ? overrides[input.key] : input.default;
    if (input.integer) return [input.key, integerInput(value, input.label, input.min, input.max)];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < input.min || value > input.max) {
      throw new InputError(`${input.label} must be a number between ${input.min} and ${input.max}`);
    }
    return [input.key, value];
  }));
}

function calculate(calculator: Calculator, inputs: Record<string, number>) {
  const value = calculator.calculate(inputs);
  if (!Number.isFinite(value)) throw new InputError('These inputs have no finite result for this model');
  return value;
}

export const workbenchRouter = Router();

workbenchRouter.get('/', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json({ calculators: catalog });
});

workbenchRouter.post('/:id', (req, res) => {
  const calculator = byId.get(req.params.id);
  if (!calculator) return sendProblem(req, res, 404, 'not-found', 'Unknown calculator');
  const inputs = readValues(calculator, req.body);
  const value = calculate(calculator, inputs);
  res.json({ id: calculator.id, inputs, ...calculator.output, value });
});

workbenchRouter.post('/:id/compare', (req, res) => {
  const calculator = byId.get(req.params.id);
  if (!calculator) return sendProblem(req, res, 404, 'not-found', 'Unknown calculator');
  const body = objectInput(req.body, 'Comparison');
  if (Object.keys(body).some(key => !['inputs', 'field', 'values'].includes(key))) {
    throw new InputError('Unexpected comparison property');
  }
  const field = calculator.inputs.find(input => input.key === body.field);
  if (!field) throw new InputError('Select a calculator input to vary');
  if (!Array.isArray(body.values) || body.values.length < 2 || body.values.length > 12) {
    throw new InputError('Compare 2 to 12 values');
  }
  const inputs = readValues(calculator, body.inputs);
  const reference = calculate(calculator, inputs);
  const rows = body.values.map((input: unknown, index: number) => {
    try {
      const variant = readValues(calculator, { ...inputs, [field.key]: input });
      const value = calculate(calculator, variant);
      const delta = value - reference;
      if (!Number.isFinite(delta)) throw new InputError('Difference exceeds numeric range');
      return { input, value, delta };
    } catch (error) {
      if (error instanceof InputError) throw new InputError(`Value ${index + 1}: ${error.message}`);
      throw error;
    }
  });
  res.json({ id: calculator.id, inputs, field: field.key, ...calculator.output, reference, rows });
});
