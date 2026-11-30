import { describe, expect, it } from 'vitest';
import { operationsCalculators } from '../src/workbench/operations.js';

type Example = [id: string, inputs: Record<string, number>, expected: number];

const examples: Example[] = [
  ['downtime-budget', { days: 7, target: 99.5 }, 50.4],
  ['error-budget-burn', { bad: 3, target: 99.5 }, 6],
  ['serial-availability', { first: 95, second: 90 }, 85.5],
  ['replica-availability', { availability: 80, replicas: 3 }, 99.2],
  ['repairable-availability', { uptime: 18, repair: 2 }, 90],
  ['incident-free-window', { frequency: 0.5, hours: 48 }, 36.78794411714],
  ['recovery-margin', { objective: 60, detect: 10, restore: 50, verify: 12 }, -12],
  ['customer-outage-impact', { customers: 400, full: 15, ramp: 10 }, 8000],
  ['zone-failover-load', { zones: 4, load: 90 }, 120],
  ['canary-detection-sample', { failure: 50, confidence: 90 }, 4],
  ['rollout-duration', { fleet: 11, batch: 5, wave: 8, soak: 2 }, 28],
  ['rollout-surge', { desired: 5, surge: 25 }, 7],
  ['test-shards', { work: 125, budget: 20, efficiency: 80 }, 8],
  ['ci-flake', { flake: 50, retries: 1, tests: 2 }, 43.75],
  ['ci-critical-path', { build: 7, unit: 14, integration: 10, release: 6 }, 27],
  ['canary-blast-radius', { rate: 300, share: 10, excess: 5, delay: 20 }, 30],
  ['release-backlog', { waiting: 20, trains: 3, arrivals: 5, capacity: 8 }, 11],
  ['health-probe-delay', { interval: 4, timeout: 1.5, failures: 2 }, 11],
  ['metric-cardinality', { routes: 12, statuses: 5, instances: 3 }, 180],
  ['histogram-series', { buckets: 7, labels: 12 }, 120],
  ['scrape-ingestion', { series: 500, interval: 30 }, 1_440_000],
  ['trace-sampling-budget', { traffic: 1000, spans: 5, capacity: 200 }, 4],
  ['log-index-volume', { events: 2000, bytes: 500, kept: 25 }, 21.6],
  ['synthetic-probe-traffic', { regions: 3, requests: 8, interval: 15 }, 2304],
  ['alert-forecast-precision', { prevalence: 20, sensitivity: 90, falsePositive: 10 }, 69.23076923077],
  ['percentile-rank', { samples: 101, percentile: 50 }, 51],
  ['toil-payback', { build: 15, saved: 10, frequency: 30 }, 3],
  ['serverless-compute-cost', { calls: 1000, duration: 125, quantum: 100, memory: 2, price: 0.01 }, 4],
  ['commitment-break-even', { committed: 0.84, onDemand: 1.2 }, 70],
  ['tiered-egress', { total: 1500, free: 200, width: 1000, first: 0.1, next: 0.05 }, 115],
  ['successful-request-unit-cost', { spend: 1800, millions: 20, success: 90 }, 100],
  ['period-spend-forecast', { spend: 800, elapsed: 8, remaining: 12, factor: 1.5 }, 2600],
  ['coverage-roster', { coverage: 168, seats: 2, budget: 40 }, 9],
  ['sla-credit-exposure', { accounts: 75, invoice: 200, credit: 25 }, 3750],
  ['incident-response-labor', { responders: 4, duration: 1.5, followup: 4, rate: 50 }, 500],
];

const calculators = new Map(operationsCalculators.map(calculator => [calculator.id, calculator]));

describe('Service operations workbench', () => {
  it('covers each distinct calculator with a worked example', () => {
    expect(examples.map(([id]) => id).sort()).toEqual(operationsCalculators.map(({ id }) => id).sort());
    expect(calculators.size).toBe(35);
  });

  it.each(examples)('%s matches its worked example', (id, inputs, expected) => {
    const calculator = calculators.get(id)!;
    expect(Object.keys(inputs).sort()).toEqual(calculator.inputs.map(({ key }) => key).sort());
    expect(calculator.calculate(inputs)).toBeCloseTo(expected, 8);
  });

  it.each(operationsCalculators)('$id accepts every combination of its published input limits', calculator => {
    const { inputs } = calculator;
    for (let mask = 0; mask < 2 ** inputs.length; mask++) {
      const values = Object.fromEntries(inputs.map((input, position) =>
        [input.key, (mask & (1 << position)) === 0 ? input.min : input.max]));
      expect(Number.isFinite(calculator.calculate(values))).toBe(true);
    }
  });

  it.each<Example>([
    ['canary-detection-sample', { failure: 100, confidence: 99.99 }, 1],
    ['canary-detection-sample', { failure: 50, confidence: 50 }, 1],
    ['replica-availability', { availability: 100, replicas: 2 }, 100],
    ['ci-flake', { flake: 100, retries: 10, tests: 1 }, 100],
    ['rollout-duration', { fleet: 2, batch: 8, wave: 4, soak: 3 }, 4],
    ['release-backlog', { waiting: 0, trains: 10, arrivals: 1, capacity: 10 }, 0],
    ['trace-sampling-budget', { traffic: 1, spans: 1, capacity: 50 }, 100],
    ['alert-forecast-precision', { prevalence: 0, sensitivity: 80, falsePositive: 10 }, 0],
    ['percentile-rank', { samples: 750, percentile: 100 }, 750],
    ['serverless-compute-cost', { calls: 1000, duration: 100, quantum: 100, memory: 1, price: 0.01 }, 1],
    ['tiered-egress', { total: 100, free: 100, width: 100, first: 0.1, next: 0.05 }, 0],
    ['tiered-egress', { total: 150, free: 100, width: 100, first: 0.1, next: 0.05 }, 5],
    ['coverage-roster', { coverage: 1, seats: 5, budget: 40 }, 5],
    ['coverage-roster', { coverage: 0, seats: 5, budget: 40 }, 0],
  ])('%s handles its limiting case', (id, inputs, expected) => {
    expect(calculators.get(id)!.calculate(inputs)).toBeCloseTo(expected, 8);
  });
});
