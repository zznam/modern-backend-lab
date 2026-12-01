import { describe, expect, it } from 'vitest';
import { controlPlaneLabs } from '../src/playground/control-plane.js';
import { replay, type Command, type Lab } from '../src/playground/model.js';

const [scheduler, alerts] = controlPlaneLabs;
const cmd = (action: string, args: NonNullable<Command['args']> = {}): Command => ({ action, args });
function run(lab: Lab, ...commands: (string | Command)[]) {
  return replay(lab, commands.map(item => typeof item === 'string' ? cmd(item) : item));
}

describe('batch cluster scheduler', () => {
  it('runs the guided preemption and rescheduling scenario', () => {
    const result = replay(scheduler, scheduler.example);
    expect(result.steps[3].observation).toContain('short 3 cores');
    expect(result.steps[4].state).toMatchObject({ jobs: [
      { name: 'nightly', phase: 'queued', node: null }, { name: 'urgent', phase: 'running', node: 'worker-a' },
    ] });
    expect(result.state).toMatchObject({ jobs: [
      { phase: 'running', node: 'worker-b' }, { phase: 'running', node: 'worker-a' },
    ] });
  });

  it('scans past oversized jobs, prioritizes fitting work and breaks ties by submission order', () => {
    const result = run(scheduler, 'register-node', cmd('submit', { job: 'oversize', memory: 12, priority: 10 }),
      'submit', cmd('submit', { job: 'first', priority: 9 }), cmd('submit', { job: 'second', priority: 9 }),
      'schedule', 'schedule', 'schedule', 'schedule', cmd('explain', { job: 'oversize' }));
    expect(result.steps.slice(5, 8).map(step => step.observation)).toEqual([
      expect.stringContaining('first on worker-a'), expect.stringContaining('second on worker-a'),
      expect.stringContaining('nightly on worker-b'),
    ]);
    expect(result.steps[8].observation).toMatch(/No queued job fits a single/);
    expect(result.steps[9].observation).toContain('worker-a: short 2 cores, short 12 GiB');
  });

  it('protects reservations when resizing, releases them at completion, and permits later placements', () => {
    const running = ['submit', 'schedule'];
    expect(() => run(scheduler, ...running, cmd('resize-node', { memory: 3 }))).toThrow(/below running reservations/);
    expect(() => run(scheduler, ...running, cmd('resize-node', { cpu: 1 }))).toThrow(/below running reservations/);
    const result = run(scheduler, ...running, 'finish', cmd('resize-node', { cpu: 1, memory: 2 }),
      cmd('submit', { job: 'small', cpu: 1, memory: 2 }), 'schedule');
    expect(result.state).toMatchObject({ nodes: [{ cpu: 1, memory: 2 }], jobs: [
      { name: 'nightly', phase: 'finished', node: null }, { name: 'small', node: 'worker-a' },
    ] });
  });

  it('cordons without eviction, reopens admission and requeues all residents when drained', () => {
    const result = run(scheduler, 'submit', 'schedule', cmd('submit', { job: 'second' }), 'admission',
      cmd('explain', { job: 'second' }), 'schedule', cmd('admission', { mode: 'reopen' }), 'schedule',
      'drain', 'register-node', 'schedule', 'schedule');
    expect(result.steps[3].state).toMatchObject({ nodes: [{ accepting: false }], jobs: [{ node: 'worker-a' }, { node: null }] });
    expect(result.steps[4].observation).toMatch(/cordoned/);
    expect(result.steps[5].observation).toMatch(/remain queued/);
    expect(result.steps[8].state).toMatchObject({ nodes: [{ accepting: false }], jobs: [
      { phase: 'queued', node: null }, { phase: 'queued', node: null },
    ] });
    expect(result.state).toMatchObject({ jobs: [{ node: 'worker-b' }, { node: 'worker-b' }] });
  });

  it('prefers the candidate requiring fewer priority-ordered evictions', () => {
    const result = run(scheduler, 'register-node', 'submit', 'schedule', cmd('submit', { job: 'B' }), 'schedule',
      cmd('submit', { job: 'C', cpu: 4 }), 'schedule', cmd('submit', { job: 'urgent', cpu: 4, priority: 3 }),
      'preempt');
    expect(result.state).toMatchObject({ jobs: [
      { node: 'worker-a' }, { node: 'worker-a' }, { name: 'C', node: null }, { name: 'urgent', node: 'worker-b' },
    ] });
  });

  it('protects equal priorities, cordons and already available capacity during preemption', () => {
    const filled = [cmd('submit', { cpu: 4, priority: 5 }), 'schedule'];
    expect(() => run(scheduler, ...filled, cmd('submit', { job: 'urgent', priority: 5 }), 'preempt')).toThrow(/lower priorities/);
    expect(() => run(scheduler, ...filled, 'admission', cmd('submit', { job: 'urgent', priority: 6 }), 'preempt')).toThrow(/lower priorities/);
    expect(() => run(scheduler, ...filled, 'register-node', cmd('submit', { job: 'urgent', priority: 6 }), 'preempt')).toThrow(/Free capacity/);
    expect(() => run(scheduler, ...filled, cmd('submit', { job: 'urgent', cpu: 5, priority: 6 }), 'preempt')).toThrow(/lower priorities/);
  });

  it('rejects duplicate identities, missing entities and out-of-order transitions', () => {
    expect(() => run(scheduler, 'register-node', 'register-node')).toThrow(/already registered/);
    expect(() => run(scheduler, 'submit', 'submit')).toThrow(/unique job name/);
    expect(() => run(scheduler, 'submit', 'finish')).toThrow(/must be running/);
    expect(() => run(scheduler, 'schedule')).toThrow(/Submit a job/);
    expect(() => run(scheduler, 'finish')).toThrow(/submitted job/);
    expect(() => run(scheduler, cmd('drain', { node: 'missing' }))).toThrow(/registered node/);
  });
});

describe('metric alert evaluator', () => {
  const firing = ['record', 'evaluate', 'record', 'evaluate'];

  it('demonstrates a complete firing, notification, acknowledgement and recovery cycle', () => {
    const { state, steps } = replay(alerts, alerts.example);
    expect(steps[1].state).toMatchObject({ lastEvaluation: { status: 'pending', minute: 0 } });
    expect(steps[3].state).toMatchObject({ lastEvaluation: { status: 'firing', minute: 1 } });
    expect(steps[5].state).toMatchObject({ acknowledgedBy: 'Alex' });
    expect(state).toMatchObject({ acknowledgedBy: null, lastEvaluation: { status: 'inactive', minute: 2, breaches: 0 },
      deliveries: [{ minute: 2, receiver: 'on-call', evaluatedMinute: 1 }] });
    expect(steps.at(-1)?.observation).toContain('minute(s) 0 across 3');
  });

  it('weights each sample, includes the threshold, and expires the oldest minute at the window boundary', () => {
    const result = run(alerts, cmd('configure', { windowMinutes: 2, thresholdMs: 200, consecutive: 1 }),
      'inspect-window', cmd('record', { latencyMs: 0 }), cmd('record', { latencyMs: 600 }), 'evaluate',
      cmd('record', { latencyMs: 0 }), cmd('inspect-window', { windowMinutes: 2 }), 'evaluate', 'evaluate', 'evaluate');
    expect(result.steps[1].observation).toMatch(/no latency samples/);
    expect(result.steps[6].observation).toContain('3 samples with a mean of 200.00 ms');
    expect(result.steps[7].state).toMatchObject({ lastEvaluation: { meanMs: 200, samples: 3, status: 'firing', breaches: 2 } });
    expect(result.steps[8].state).toMatchObject({ lastEvaluation: { meanMs: 0, samples: 1, status: 'inactive' } });
    expect(result.state).toMatchObject({ lastEvaluation: { meanMs: null, samples: 0, status: 'no-data' } });
  });

  it('suppresses silence through its last included minute and deduplicates repeat deliveries', () => {
    const result = run(alerts, ...firing, cmd('delivery-policy', { receiver: 'primary', repeatMinutes: 2 }),
      cmd('silence', { minutes: 1 }), 'notify', 'record', 'evaluate', 'notify', 'notify',
      'record', 'evaluate', 'notify', 'record', 'evaluate', 'notify');
    expect(result.steps[6].observation).toContain('silence until minute 3');
    expect(result.steps[10].observation).toContain('eligible at minute 5');
    expect(result.steps[13].observation).toContain('eligible at minute 5');
    expect(result.state).toMatchObject({ silencedUntil: null, deliveries: [
      { receiver: 'primary', minute: 3 }, { receiver: 'primary', minute: 5 },
    ] });
  });

  it('clears a silence on demand and scopes acknowledgement and repeat policy to one episode', () => {
    const result = run(alerts, ...firing, 'silence', cmd('silence', { minutes: 0 }), 'notify', 'acknowledge',
      'notify', 'evaluate', ...firing, 'notify');
    expect(result.steps[8].observation).toContain('Alex');
    expect(result.steps[9].state).toMatchObject({ lastEvaluation: { status: 'no-data' }, acknowledgedBy: null, lastSent: null });
    expect(result.state).toMatchObject({ acknowledgedBy: null, deliveries: [{ minute: 2 }, { minute: 5 }] });
  });

  it('backtests closed minutes only, isolating each candidate rule from the live alert', () => {
    const result = run(alerts, ...firing, 'evaluate', 'record', 'evaluate', 'record',
      cmd('backtest', { consecutive: 1 }), cmd('backtest', { consecutive: 3 }));
    expect(result.steps[8].observation).toContain('minute(s) 0, 3 across 4');
    expect(result.steps[9].observation).toContain('never fired across 4');
    expect(result.steps[9].state).toEqual(result.steps[7].state);
  });

  it('replacing the rule resets active state and reuses historical samples in the new trailing window', () => {
    const result = run(alerts, ...firing, 'notify', 'acknowledge', cmd('configure', { windowMinutes: 3 }), 'evaluate');
    expect(result.steps[6].state).toMatchObject({ lastEvaluation: null, acknowledgedBy: null, lastSent: null });
    expect(result.state).toMatchObject({ lastEvaluation: { status: 'pending', samples: 2, breaches: 1 },
      deliveries: [{ minute: 2 }] });
  });

  it('requires historical minutes and a firing episode for the corresponding actions', () => {
    expect(() => run(alerts, 'backtest')).toThrow(/Close at least one minute/);
    expect(() => run(alerts, 'notify')).toThrow(/firing evaluation/);
    expect(() => run(alerts, 'acknowledge')).toThrow(/firing alert/);
    expect(() => run(alerts, ...firing, 'acknowledge', 'acknowledge')).toThrow(/already acknowledged/);
  });
});
