import { describe, expect, it } from 'vitest';
import { replay } from '../src/playground/model.js';
import type { Command } from '../src/playground/model.js';
import { operationsLabs } from '../src/playground/operations.js';

type Input = Command | string;
function run(labId: string, ...inputs: Input[]) {
  const lab = operationsLabs.find(item => item.id === labId);
  if (!lab) throw new Error(`Missing lab ${labId}`);
  return replay(lab, inputs.map(input => typeof input === 'string' ? { action: input } : input));
}
function cmd(action: string, args: NonNullable<Command['args']>): Command {
  return { action, args };
}

describe('staged deployment', () => {
  const deploy = (...inputs: Input[]) => run('staged-deployment', ...inputs);
  const canary = ['stage', 'probe', 'start-canary'];

  it('assigns boundary buckets, pauses without shifting, promotes, and restores the previous stable version', () => {
    const { steps, state } = deploy(...canary, cmd('route', { bucket: 9 }), 'pause', cmd('route', { bucket: 10 }),
      'resume', 'shift', cmd('route', { bucket: 99 }), 'promote', 'rollback', 'route');
    expect(steps[3].state).toMatchObject({ lastRequest: { bucket: 9, version: 'v2' } });
    expect(steps[5].state).toMatchObject({ lastRequest: { bucket: 10, version: 'v1' }, candidate: { phase: 'paused', trafficPercent: 10 } });
    expect(steps[8].state).toMatchObject({ lastRequest: { version: 'v2' }, candidate: { trafficPercent: 100 } });
    expect(steps[9].state).toMatchObject({ stable: 'v2', previous: 'v1', candidate: null });
    expect(state).toMatchObject({ stable: 'v1', previous: null, candidate: null, lastRequest: { version: 'v1' } });
  });

  it('withdraws a failed candidate before promotion', () => {
    const { state } = deploy(...canary, cmd('probe', { result: 'fail' }), 'rollback');
    expect(state).toMatchObject({ stable: 'v1', previous: null, candidate: null });
  });

  it.each<[Input[], RegExp]>([
    [['rollback'], /no candidate/i],
    [['stage', 'start-canary'], /passing readiness/i],
    [[...canary, 'promote'], /100%/],
    [[...canary, cmd('shift', { percent: 9 })], /higher/],
    [[...canary, 'pause', 'shift'], /serving candidate/],
    [[...canary, 'pause', cmd('probe', { result: 'fail' }), 'resume'], /passing probe/],
    [[...canary, 'shift', cmd('probe', { result: 'fail' }), 'promote'], /healthy/],
  ])('enforces release gates for sequence %j', (inputs, error) => {
    expect(() => deploy(...inputs)).toThrow(error);
  });
});

describe('incident command', () => {
  const respond = (...inputs: Input[]) => run('incident-command', ...inputs);
  const response = ['declare', 'assign-lead', 'triage', 'assess-impact', 'delegate'];

  it('hands command to another responder, records escalation and tracks assigned work through review', () => {
    const { state } = respond(...response, cmd('assign-lead', { lead: 'Jules' }), cmd('triage', { severity: 'SEV1' }),
      cmd('delegate', { owner: 'Jules', work: 'Verify recovery' }), 'mitigate', 'complete-task', cmd('complete-task', { id: 2 }), 'resolve', 'review');
    expect(state).toMatchObject({ incident: {
      phase: 'reviewed', lead: 'Jules', severity: 'SEV1', impact: 'Checkout requests in the east region',
      mitigation: 'Reverted the checkout release', followUp: 'Add checkout health to the rollout gate',
      tasks: [{ id: 1, owner: 'Morgan', done: true }, { id: 2, work: 'Verify recovery', owner: 'Jules', done: true }],
    } });
  });

  it.each<[Input[], RegExp]>([
    [['assign-lead'], /declare/i],
    [['declare', 'delegate'], /commander/],
    [['declare', 'assign-lead', 'mitigate'], /customer impact/],
    [[...response, cmd('complete-task', { id: 2 })], /existing response task/],
    [[...response, 'complete-task', 'complete-task'], /already complete/],
    [[...response, 'mitigate', 'resolve'], /every delegated task/],
    [[...response, 'review'], /resolve/i],
    [[...response, 'complete-task', 'mitigate', 'resolve', 'assign-lead'], /has been resolved/],
  ])('validates response transitions for %j', (inputs, error) => expect(() => respond(...inputs)).toThrow(error));
});

describe('feature flag release', () => {
  const evaluate = (...inputs: Input[]) => run('flag-release', ...inputs);

  it('observes precedence, preserves a paused configuration, and retires targeting', () => {
    const { steps, state } = evaluate('create', 'rollout', 'cohort-rule', 'evaluate', 'activate', 'evaluate',
      cmd('pin', { value: 'off' }), 'evaluate', 'emergency-off', 'evaluate', 'activate', 'evaluate',
      'unpin', 'evaluate', 'emergency-off', 'retire', 'evaluate');
    expect(steps[3].state).toMatchObject({ lastDecision: { enabled: false, reason: 'draft' } });
    expect(steps[5].state).toMatchObject({ lastDecision: { enabled: true, reason: 'cohort rule' } });
    expect(steps[7].state).toMatchObject({ lastDecision: { enabled: false, reason: 'subject pin' } });
    expect(steps[9].state).toMatchObject({ lastDecision: { reason: 'paused' } });
    expect(steps[11].state).toMatchObject({ lastDecision: { enabled: false, reason: 'subject pin' } });
    expect(steps[13].state).toMatchObject({ lastDecision: { enabled: true, reason: 'cohort rule' } });
    expect(state).toMatchObject({ flag: { phase: 'retired', rollout: 0, cohorts: [], pins: [] }, lastDecision: { enabled: false, reason: 'retired' } });
  });

  it('assigns subjects to reproducible buckets and changes exposure at the configured cutoff', () => {
    const { steps } = evaluate('create', 'activate', cmd('rollout', { percent: 8 }),
      cmd('evaluate', { subject: 'alice' }), cmd('evaluate', { subject: 'bob' }),
      cmd('rollout', { percent: 9 }), cmd('evaluate', { subject: 'alice' }));
    expect(steps[3].state).toMatchObject({ lastDecision: { enabled: false, reason: 'rollout bucket 8' } });
    expect(steps[4].state).toMatchObject({ lastDecision: { enabled: true, reason: 'rollout bucket 3' } });
    expect(steps[6].state).toMatchObject({ lastDecision: { enabled: true, reason: 'rollout bucket 8' } });
  });

  it.each<[Input[], RegExp]>([
    [['evaluate'], /create a flag/i],
    [['create', 'unpin'], /existing pin/],
    [['create', 'activate', 'retire'], /stop exposure/i],
    [['create', 'retire', 'activate'], /closed to changes/],
  ])('validates flag lifecycle for %j', (inputs, error) => expect(() => evaluate(...inputs)).toThrow(error));
});

describe('service discovery', () => {
  const registry = (...inputs: Input[]) => run('service-discovery', ...inputs);
  const eastAndWest = ['register', 'probe', cmd('register', { id: 'api-b', zone: 'west' }), cmd('probe', { id: 'api-b' })];

  it('resolves local-first and round-robin traffic and excludes quarantined, draining and unregistered endpoints', () => {
    const { steps, state } = registry(...eastAndWest, 'route', 'route', 'set-policy', 'route', 'zone-health', 'route',
      cmd('zone-health', { availability: 'available' }), 'route', 'drain', 'route', cmd('unregister', { id: 'api-b' }), 'route');
    expect(steps[4].state).toMatchObject({ lastRoute: { endpoint: 'api-a' } });
    expect(steps[5].state).toMatchObject({ lastRoute: { endpoint: 'api-a' } });
    expect(steps[7].state).toMatchObject({ lastRoute: { endpoint: 'api-b' } });
    expect(steps[9].state).toMatchObject({ lastRoute: { endpoint: 'api-b' } });
    expect(steps[11].state).toMatchObject({ lastRoute: { endpoint: 'api-a' } });
    expect(steps[13].state).toMatchObject({ lastRoute: { endpoint: 'api-b' } });
    expect(state).toMatchObject({ endpoints: [{ id: 'api-a', draining: true }], lastRoute: { endpoint: null } });
  });

  it('requires passing readiness and a live lease, including after an expired registration is replaced', () => {
    const { steps } = registry('register', 'route', 'probe', 'advance', 'heartbeat', cmd('advance', { ticks: 2 }),
      'route', 'advance', 'route', 'register', 'route', 'probe', 'route', cmd('probe', { result: 'fail' }), 'route');
    expect(steps[1].state).toMatchObject({ lastRoute: { endpoint: null } });
    expect(steps[4].state).toMatchObject({ endpoints: [{ expiresAt: 4 }] });
    expect(steps[6].state).toMatchObject({ clock: 3, lastRoute: { endpoint: 'api-a' } });
    expect(steps[8].state).toMatchObject({ clock: 4, lastRoute: { endpoint: null } });
    expect(steps[10].state).toMatchObject({ lastRoute: { endpoint: null }, endpoints: [{ health: 'unchecked' }] });
    expect(steps[12].state).toMatchObject({ lastRoute: { endpoint: 'api-a' } });
    expect(steps[14].state).toMatchObject({ lastRoute: { endpoint: null } });
  });

  it.each<[Input[], RegExp]>([
    [['heartbeat'], /register the instance/i],
    [['register', 'register'], /current lease/],
    [['register', cmd('advance', { ticks: 3 }), 'heartbeat'], /lease has expired/],
    [['register', 'drain', 'drain'], /already draining/],
    [['zone-health', 'zone-health'], /already has that availability/],
  ])('validates registry transitions for %j', (inputs, error) => expect(() => registry(...inputs)).toThrow(error));
});

it.each(operationsLabs)('exposes nine distinct operations and exercises its published $id example', lab => {
  expect(new Set(lab.actions.map(operation => operation.id)).size).toBe(9);
  expect(replay(lab, lab.example).steps).toHaveLength(lab.example.length);
});
