import { apiRoutes } from '../routes/api-routes.js';
import { InputError, integerInput, objectInput } from '../http-validation.js';
import { sendProblem } from '../platform/problem-details.js';
import { dataCalculators } from './data.js';
import { mediaCalculators } from './media.js';
import { messagingCalculators } from './messaging.js';
import { operationsCalculators } from './operations.js';
import { runtimeCalculators } from './runtime.js';
import { searchCalculators } from './search.js';
import type { Calculator, CalculatorInput } from './types.js';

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

/** Evenly spaced inputs from `from` to `to`. Whole-number inputs are rounded, without repeats. */
function rangeValues(raw: unknown, input: CalculatorInput): number[] {
  const range = objectInput(raw, 'Range');
  if (Object.keys(range).some(key => !['from', 'to', 'points'].includes(key))) throw new InputError('Unexpected range property');
  const points = integerInput(range.points, 'Points', 2, 100);
  for (const end of ['from', 'to'] as const) {
    const value = range[end];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < input.min || value > input.max) {
      throw new InputError(`The range of ${input.label} must stay between ${input.min} and ${input.max}`);
    }
  }
  const [from, to] = [range.from as number, range.to as number];
  if (from >= to) throw new InputError('The range must start below its end');
  const values = Array.from({ length: points }, (_, i) => i === points - 1 ? to : from + (to - from) * (i / (points - 1)));
  if (!input.integer) return values;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) throw new InputError(`${input.label} must use whole numbers`);
  return [...new Set(values.map(Math.round))];
}

function calculate(calculator: Calculator, inputs: Record<string, number>) {
  const value = calculator.calculate(inputs);
  if (!Number.isFinite(value)) throw new InputError('These inputs have no finite result for this model');
  return value;
}

function sweep(calculator: Calculator, input: CalculatorInput, supplied: unknown, range: unknown) {
  const inputs = readValues(calculator, supplied);
  const reference = calculate(calculator, inputs);
  const rows = rangeValues(range, input).map(at => {
    // Part of a range may have no answer: a model can reject a combination or divide by zero.
    // Report that point as empty, so the rest of the range is still useful.
    try {
      const value = calculate(calculator, { ...inputs, [input.key]: at });
      const delta = value - reference;
      if (Number.isFinite(delta)) return { input: at, value, delta };
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
    }
    return { input: at, value: null, delta: null };
  });
  return { id: calculator.id, inputs, field: input.key, ...calculator.output, reference, rows };
}

const MAX_CHAIN = 8;
/**
 * Runs up to eight calculators in order. `from` maps an input to the position of the step that
 * supplies it, starting at 0. Only earlier steps are allowed, so a chain can never form a cycle.
 */
function runChain(raw: unknown) {
  const body = objectInput(raw, 'Chain');
  if (Object.keys(body).some(key => key !== 'steps')) throw new InputError('A chain accepts only a list of steps');
  if (!Array.isArray(body.steps) || !body.steps.length || body.steps.length > MAX_CHAIN) throw new InputError(`A chain needs 1 to ${MAX_CHAIN} steps`);
  const results: { id: string; inputs: Record<string, number>; from: Record<string, number>; label: string; unit: string; value: number }[] = [];
  body.steps.forEach((rawStep: unknown, index: number) => {
    try {
      const step = objectInput(rawStep, 'Step');
      if (Object.keys(step).some(key => !['id', 'inputs', 'from'].includes(key))) throw new InputError('Unexpected step property');
      const calculator = byId.get(step.id);
      if (!calculator) throw new InputError('Unknown calculator');
      const links = objectInput(step.from ?? {}, 'Links');
      const supplied = { ...objectInput(step.inputs ?? {}, 'Inputs') };
      for (const [key, source] of Object.entries(links)) {
        const input = calculator.inputs.find(item => item.key === key);
        if (!input) throw new InputError(`Unknown input: ${key}`);
        if (!Number.isSafeInteger(source) || source < 0 || source >= body.steps.length) throw new InputError(`${input.label} refers to a step that does not exist`);
        if (source >= index) throw new InputError(`${input.label} cannot use step ${source + 1}: a step may use only earlier results, or the chain would form a cycle`);
        const { unit, value } = results[source];
        if (unit !== input.unit) throw new InputError(`${input.label} needs ${input.unit}, but step ${source + 1} gives ${unit}`);
        supplied[key] = value;
      }
      const inputs = readValues(calculator, supplied);
      results.push({ id: calculator.id, inputs, from: links, ...calculator.output, value: calculate(calculator, inputs) });
    } catch (error) {
      if (error instanceof InputError) throw new InputError(`Step ${index + 1}: ${error.message}`);
      throw error;
    }
  });
  return { steps: results };
}

const routes = apiRoutes();

routes.post('/chain', 'run', (req, res) => { res.json(runChain(req.body)); });

routes.get('/', 'read', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json({ calculators: catalog });
});

routes.post('/:id', 'run', (req, res) => {
  const calculator = byId.get(req.params.id);
  if (!calculator) return sendProblem(req, res, 404, 'not-found', 'Unknown calculator');
  const inputs = readValues(calculator, req.body);
  const value = calculate(calculator, inputs);
  res.json({ id: calculator.id, inputs, ...calculator.output, value });
});

routes.post('/:id/compare', 'run', (req, res) => {
  const calculator = byId.get(req.params.id);
  if (!calculator) return sendProblem(req, res, 404, 'not-found', 'Unknown calculator');
  const body = objectInput(req.body, 'Comparison');
  if (Object.keys(body).some(key => !['inputs', 'field', 'values', 'range'].includes(key))) {
    throw new InputError('Unexpected comparison property');
  }
  const field = calculator.inputs.find(input => input.key === body.field);
  if (!field) throw new InputError('Select a calculator input to vary');
  if (body.range !== undefined && body.values !== undefined) throw new InputError('Send either values or a range');
  if (body.range !== undefined) return res.json(sweep(calculator, field, body.inputs, body.range));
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

export const workbenchRouter = routes.build();
