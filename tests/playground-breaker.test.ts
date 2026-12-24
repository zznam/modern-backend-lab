import { describe, expect, it } from 'vitest';
import { circuitBreaker } from '../src/playground/circuit-breaker.js';
import { replay } from '../src/playground/model.js';

const start = { action: 'start' };
const advance = (ticks: number) => ({ action: 'advance', args: { ticks } });

describe('Circuit breaker replay', () => {
  it('expires calls at the exact deadline and admits one recovery probe', () => {
    const { steps, state } = replay(circuitBreaker, [start, start, advance(2), advance(1), start, advance(5), start, start, advance(3)]);
    expect(steps[2].state).toMatchObject({ timedOut: 0 });
    expect(steps[3].state).toMatchObject({ phase: 'open', timedOut: 2, retryAt: 8 });
    expect(steps[7].state).toMatchObject({ phase: 'half-open', started: 3, blocked: 2 });
    expect(state).toMatchObject({ phase: 'open', retryAt: 16, timedOut: 3 });
  });
  it('counts old replies without allowing them to close a new circuit', () => {
    const { state } = replay(circuitBreaker, [start, { action: 'trip' }, { action: 'succeed' }]);
    expect(state).toMatchObject({ phase: 'open', succeeded: 1, pending: [] });
    expect(() => replay(circuitBreaker, [start, { action: 'fail' }, { action: 'fail' }])).toThrow('Step 3');
  });
  it('follows the configured policy through multiple timer events in one advance', () => {
    const policy = { action: 'policy', args: { threshold: 1, cooldown: 2, timeout: 1 } };
    expect(replay(circuitBreaker, [policy, start, advance(4)]).state).toMatchObject({ phase: 'half-open', now: 4 });
    expect(() => replay(circuitBreaker, [start, policy])).toThrow('Step 2');
    expect(replay(circuitBreaker, [start, { action: 'reset' }, { action: 'fail' }]).state).toMatchObject({ failures: 0 });
  });
});
