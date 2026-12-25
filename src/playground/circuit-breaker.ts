import { action, choiceField, defineLab, intField, reject, rule } from './model.js';

interface Breaker {
  phase: 'closed' | 'open' | 'half-open';
  now: number;
  threshold: number;
  cooldown: number;
  timeout: number;
  retryAt: number | null;
  failures: number;
  fallback: string;
  started: number;
  pending: { id: number; deadline: number; generation: number }[];
  generation: number;
  succeeded: number;
  failed: number;
  timedOut: number;
  blocked: number;
  fallbacks: number;
}

function open(s: Breaker) {
  s.phase = 'open';
  s.retryAt = s.now + s.cooldown;
  s.generation++;
}

function finish(s: Breaker, id: number, outcome: 'success' | 'failure' | 'timeout') {
  const index = s.pending.findIndex(call => call.id === id);
  if (index < 0) reject('Choose an outstanding request ID.');
  const [call] = s.pending.splice(index, 1);
  if (outcome === 'success') s.succeeded++;
  else if (outcome === 'timeout') s.timedOut++;
  else s.failed++;
  // A late reply still counts in totals, but must not influence a newer recovery attempt.
  if (call.generation !== s.generation) return 'Prior generation. The breaker did not change.';
  if (outcome === 'success') {
    s.phase = 'closed';
    s.failures = 0;
  } else if (++s.failures >= s.threshold || s.phase === 'half-open') {
    open(s);
  }
  return 'Circuit is ' + s.phase + '.';
}

const op = action<Breaker>;
const id = intField('id', 'Request ID', 1, 1, 60);
export const circuitBreaker = defineLab<Breaker>({
  id: 'circuit-breaker', title: 'Circuit breaker recovery', area: 'Traffic management',
  description: 'Trip a circuit with consecutive failures, shed traffic during cooldown and let one probe test recovery. Time advances only when you move the clock.',
  initial: () => ({
    phase: 'closed', now: 0, threshold: 2, cooldown: 5, timeout: 3, retryAt: null,
    failures: 0, fallback: 'reject', started: 0, pending: [], generation: 0,
    succeeded: 0, failed: 0, timedOut: 0, blocked: 0, fallbacks: 0,
  }),
  invariants: [
    rule('Every request is still pending or has exactly one outcome', s =>
      s.started === s.pending.length + s.succeeded + s.failed + s.timedOut),
    rule('An open breaker sends nothing upstream', (s, before) => before.phase !== 'open' || s.phase !== 'open' || s.started === before.started),
    rule('A half-open breaker allows one probe at a time', s => s.phase !== 'half-open'
      || s.pending.filter(call => call.generation === s.generation).length <= 1),
  ],
  actions: [
    op('start', 'Start a request', 'Admit a normal request or one recovery probe. A blocked call never reaches the dependency.', [], s => {
      if (s.phase === 'open' || (s.phase === 'half-open' && s.pending.some(c => c.generation === s.generation))) {
        s.blocked++;
        if (s.fallback === 'cached') {
          s.fallbacks++;
          return 'Blocked upstream call. Served a cached response.';
        }
        return 'Rejected immediately without an upstream call.';
      }
      const call = { id: ++s.started, deadline: s.now + s.timeout, generation: s.generation };
      s.pending.push(call);
      return `Started ${s.phase === 'half-open' ? 'probe' : 'request'} ${call.id}. Deadline at tick ${call.deadline}.`;
    }),
    op('succeed', 'Return success', 'A current success clears consecutive failures and closes a half-open circuit.', [id],
      (s, a) => finish(s, Number(a.id), 'success')),
    op('fail', 'Return failure', 'Fail a pending request. A single failed probe restarts cooldown.', [id],
      (s, a) => finish(s, Number(a.id), 'failure')),
    op('advance', 'Advance time', 'Process deadlines and cooldowns in order, including events at the final tick.',
      [intField('ticks', 'Ticks', 5, 1, 100)], (s, a) => {
        const before = s.timedOut;
        for (let i = 0; i < Number(a.ticks); i++) {
          s.now++;
          if (s.retryAt === s.now) {
            s.phase = 'half-open';
            s.retryAt = null;
          }
          for (const call of s.pending.filter(c => c.deadline === s.now)) finish(s, call.id, 'timeout');
        }
        return `Tick ${s.now}. ${s.timedOut - before} timed out. Circuit is ${s.phase}.`;
      }),
    op('policy', 'Configure the breaker', 'Set limits on an idle closed circuit. This clears the consecutive failure count.', [
      intField('threshold', 'Consecutive failures', 2, 1, 10), intField('cooldown', 'Cooldown ticks', 5, 1, 60),
      intField('timeout', 'Request timeout ticks', 3, 1, 60),
    ], (s, a) => {
      if (s.phase !== 'closed' || s.pending.length) reject('Close the circuit and finish outstanding requests first.');
      s.threshold = Number(a.threshold);
      s.cooldown = Number(a.cooldown);
      s.timeout = Number(a.timeout);
      s.failures = 0;
      return 'Updated failure threshold, cooldown and request deadline.';
    }),
    op('fallback', 'Choose a fallback', 'Decide how to handle blocked requests.',
      [choiceField('mode', 'Blocked request policy', 'cached', ['cached', 'reject'])], (s, a) => {
        s.fallback = String(a.mode);
        return 'Blocked request policy set to ' + s.fallback + '.';
      }),
    op('trip', 'Force open', 'Start a fresh cooldown. Outstanding calls can finish without changing the new circuit.', [], s => {
      open(s);
      return 'Manually opened until tick ' + s.retryAt + '.';
    }),
    op('reset', 'Force closed', 'Allow traffic again. Keep previous request totals and isolate old replies.', [], s => {
      s.generation++;
      s.phase = 'closed';
      s.retryAt = null;
      s.failures = 0;
      return 'Manually closed. New requests are admitted.';
    }),
    op('report', 'Inspect dependency health', 'Measure completed upstream requests separately from blocked requests.', [], s => {
      const total = s.succeeded + s.failed + s.timedOut;
      return `${s.succeeded} of ${total} completed calls succeeded. ${s.blocked} blocked, ${s.fallbacks} served from cache.`;
    }),
  ],
  example: [
    { action: 'fallback' }, { action: 'start' }, { action: 'fail' }, { action: 'start' },
    { action: 'advance', args: { ticks: 3 } }, { action: 'start' }, { action: 'advance' },
    { action: 'start' }, { action: 'start' }, { action: 'succeed', args: { id: 3 } }, { action: 'report' },
  ],
});
