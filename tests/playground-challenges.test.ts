import { describe, expect, it } from 'vitest';
import { challenges, checkChallenge, publicChallenge } from '../src/playground/challenges.js';
import { labs } from '../src/playground/labs.js';
import { replay, type Command } from '../src/playground/model.js';

const cmd = (action: string, args?: Command['args']): Command => args ? { action, args } : { action };
const solutions: Record<string, Command[]> = {
  'work-queue': [cmd('tick', { ticks: 3 }), cmd('lease'), cmd('ack', { receipt: 2 }), cmd('lease'), cmd('ack', { job: 'invoice-8' })],
  'partitioned-log': [cmd('poll', { limit: 3 }), cmd('commit')],
  'workflow-dag': [cmd('retry'), cmd('dispatch'), cmd('complete'), cmd('dispatch'), cmd('complete', { task: 'load' })],
  'event-windows': [cmd('idle', { source: 'west' }), cmd('watermark', { source: 'east', time: 15 })],
  'ledger-transactions': [cmd('rollback-to'), cmd('adjust', { delta: -300 }), cmd('commit')],
  'index-planner': [cmd('create-index'), cmd('build-batch', { size: 8 }), cmd('analyze'), cmd('execute')],
  'schema-rollout': [cmd('dual-write'), cmd('backfill', { size: 10 }), cmd('validate'), cmd('switch-reads'), cmd('enforce'), cmd('contract')],
  'versioned-bucket': [cmd('restore', { version: 2 }), cmd('read')],
  'staged-deployment': [cmd('rollback'), cmd('route')],
  'incident-command': [cmd('triage'), cmd('assess-impact'), cmd('delegate'), cmd('delegate', { work: 'Tell customers', owner: 'Sam' }),
    cmd('complete-task'), cmd('complete-task', { id: 2 }), cmd('mitigate'), cmd('resolve')],
  'flag-release': [cmd('pin', { value: 'off' }), cmd('evaluate'), cmd('evaluate', { subject: 'user-7' })],
  'service-discovery': [cmd('heartbeat'), cmd('heartbeat', { id: 'api-b' }), cmd('drain'), cmd('advance', { ticks: 2 }), cmd('route')],
  'point-in-time-recovery': [cmd('lose-primary'), cmd('prepare-restore'), cmd('replay-batch'), cmd('open-copy')],
  'slotted-page': [cmd('compact'), cmd('insert', { value: 'x'.repeat(40) })],
  'http-cache': [cmd('get'), cmd('availability', { status: 'online' }), cmd('get')],
  'connection-pool': [cmd('release'), cmd('drain'), cmd('release', { client: 'ledger' }), cmd('release', { client: 'report' })],
  'cluster-scheduler': [cmd('register-node'), cmd('drain'), cmd('schedule')],
  'alert-evaluator': [cmd('delivery-policy'), cmd('notify'), cmd('record', { latencyMs: 50 }), cmd('evaluate')],
  'lsm-tree': [cmd('compact', { count: 3 })],
  'buffer-pool': [cmd('flush'), cmd('unpin'), cmd('evict')],
  'transactional-outbox': [cmd('claim'), cmd('publish', { receipt: 2 }), cmd('confirm', { receipt: 2 }), cmd('consume'), cmd('consume')],
  'consumer-group': [cmd('advance'), cmd('join', { member: 'worker-b' }), cmd('rebalance'), cmd('poll', { member: 'worker-b', epoch: 2 }), cmd('commit', { member: 'worker-b', epoch: 2, offset: 3 })],
  'buddy-allocator': [cmd('compact'), cmd('allocate', { name: 'big', kib: 32 })],
  'disk-elevator': [cmd('set-policy', { policy: 'LOOK', direction: 'down' }), cmd('run-batch')],
  'circuit-breaker': [cmd('advance'), cmd('start'), cmd('succeed', { id: 3 })],
  'replicated-log': [cmd('time-out', { node: 'n2' }), cmd('deliver', { message: 8 }), cmd('vote', { node: 'n3' }), cmd('deliver', { message: 9 }), cmd('propose', { node: 'n2', value: 'shipped' }),
    cmd('deliver', { message: 11 }), cmd('deliver', { message: 12 }), cmd('deliver', { message: 13 }), cmd('deliver', { message: 14 })],
  'api-gateway': [cmd('retry-policy'), cmd('breaker-policy'), cmd('send', { count: 3 }), cmd('upstream-health', { health: 'healthy' }), cmd('send')],
};

describe('playground challenges', () => {
  it('exist for every simulator', () => {
    expect(Object.keys(challenges).sort()).toEqual(labs.map(lab => lab.id).sort());
    expect(Object.keys(solutions).sort()).toEqual(Object.keys(challenges).sort());
  });
  it.each(labs.map(lab => [lab.id, lab] as const))('%s can be solved, and not by doing nothing', (id, lab) => {
    const { start, maxSteps, hints } = challenges[id];
    expect(hints.length).toBeGreaterThan(0);
    expect(checkChallenge(lab, start)).toEqual({ solved: false, reached: false, steps: 0, maxSteps });
    const debug = () => JSON.stringify(replay(lab, [...start, ...solutions[id]]).steps.map(step => step.observation), null, 1);
    const result = checkChallenge(lab, [...start, ...solutions[id]]);
    expect(result.reached, debug()).toBe(true);
    expect(result.solved, `${result.steps} of ${maxSteps} steps`).toBe(true);
    // Every step matters: stopping one step early must not count.
    expect(checkChallenge(lab, [...start, ...solutions[id].slice(0, -1)]).solved).toBe(false);
  });
  it('refuses a timeline that skips the setup, and one with too many steps', () => {
    const lab = labs.find(item => item.id === 'circuit-breaker')!;
    const { start } = challenges[lab.id];
    expect(() => checkChallenge(lab, solutions[lab.id].slice(0, 2))).toThrow('challenge setup');
    expect(() => checkChallenge(lab, [])).toThrow('challenge setup');
    expect(checkChallenge(lab, [...start, cmd('report'), ...solutions[lab.id]])).toEqual({ solved: false, reached: true, steps: 4, maxSteps: 3 });
  });
  it('accepts a setup with its default inputs written out, as the browser sends it', () => {
    const lab = labs.find(item => item.id === 'work-queue')!;
    const explicit = replay(lab, challenges[lab.id].start).steps.map(({ action, args }) => ({ action, args }));
    expect(checkChallenge(lab, [...explicit, ...solutions[lab.id]]).solved).toBe(true);
  });
  it('does not publish the check', () => {
    expect(publicChallenge('work-queue')).not.toHaveProperty('solved');
  });
});
