import { action, choiceField, defineLab, intField, rule } from './model.js';

interface Attempt { at: number; circuit: 'closed' | 'half-open'; outcome: 'success' | 'error' | 'timeout' }
interface Response { id: number; at: number; finishedAt: number; status: number; decidedBy: string; allowedAttempts: number; attempts: Attempt[] }
interface Gateway {
  now: number;
  upstream: { healthy: boolean; latency: number; calls: number };
  limit: { burst: number; perTick: number; tokens: number; refilledAt: number };
  retries: number;
  timeout: number;
  circuit: { phase: 'closed' | 'open' | 'half-open'; threshold: number; cooldown: number; failures: number; retryAt: number | null };
  decisions: Record<string, number>;
  sent: number;
  /** The latest responses. Older ones remain in the totals. */
  responses: Response[];
}
const KEPT = 12;

function moveClock(s: Gateway, ticks: number) {
  s.now += ticks;
  if (s.circuit.phase === 'open' && s.now >= s.circuit.retryAt!) Object.assign(s.circuit, { phase: 'half-open', retryAt: null });
}
function takeToken(s: Gateway) {
  const { limit } = s;
  limit.tokens = Math.min(limit.burst, limit.tokens + (s.now - limit.refilledAt) * limit.perTick);
  limit.refilledAt = s.now;
  if (limit.tokens < 1) return false;
  limit.tokens--;
  return true;
}
function callUpstream(s: Gateway): Attempt {
  const { circuit, upstream } = s;
  const attempt: Attempt = { at: s.now, circuit: circuit.phase as Attempt['circuit'], outcome: 'success' };
  upstream.calls++;
  if (upstream.latency > s.timeout) attempt.outcome = 'timeout';
  else if (!upstream.healthy) attempt.outcome = 'error';
  moveClock(s, Math.min(upstream.latency, s.timeout));
  if (attempt.outcome === 'success') Object.assign(circuit, { phase: 'closed', failures: 0 });
  else if (++circuit.failures >= circuit.threshold || circuit.phase === 'half-open') Object.assign(circuit, { phase: 'open', retryAt: s.now + circuit.cooldown });
  return attempt;
}
function handle(s: Gateway, admitted: boolean, arrived: number): Response {
  const response: Response = { id: ++s.sent, at: arrived, finishedAt: s.now, status: 429, decidedBy: 'rate limit', allowedAttempts: s.retries + 1, attempts: [] };
  if (admitted) {
    let last: Attempt | undefined;
    while (last?.outcome !== 'success' && response.attempts.length < response.allowedAttempts && s.circuit.phase !== 'open') {
      last = callUpstream(s);
      response.attempts.push(last);
    }
    if (last?.outcome === 'success') Object.assign(response, { status: 200, decidedBy: 'upstream' });
    // The breaker decides only if it stopped an attempt that the retry limit still allowed.
    else if (response.attempts.length < response.allowedAttempts) Object.assign(response, { status: 503, decidedBy: 'circuit breaker' });
    else Object.assign(response, last!.outcome === 'timeout' ? { status: 504, decidedBy: 'timeout' } : { status: 502, decidedBy: 'retry limit' });
    response.finishedAt = s.now;
  }
  s.decisions[response.decidedBy] = (s.decisions[response.decidedBy] ?? 0) + 1;
  s.responses = [...s.responses, response].slice(-KEPT);
  return response;
}

const op = action<Gateway>;
export const apiGateway = defineLab<Gateway>({
  id: 'api-gateway', title: 'API gateway policies', area: 'Traffic management',
  description: 'Send requests through a rate limit, a circuit breaker, a timeout and retries, and see which policy decided each response.',
  initial: () => ({
    now: 0, upstream: { healthy: true, latency: 1, calls: 0 }, limit: { burst: 5, perTick: 1, tokens: 5, refilledAt: 0 },
    retries: 2, timeout: 3, circuit: { phase: 'closed', threshold: 3, cooldown: 10, failures: 0, retryAt: null },
    decisions: {}, sent: 0, responses: [],
  }),
  invariants: [
    rule('Attempts never exceed the retry limit', s => s.responses.every(response => response.attempts.length <= response.allowedAttempts)),
    rule('An open breaker sends nothing upstream', (s, before) => before.circuit.phase !== 'open' || s.now >= before.circuit.retryAt!
      || s.circuit.phase !== 'open' || s.upstream.calls === before.upstream.calls),
    rule('Every request has exactly one deciding policy', s => Object.values(s.decisions).reduce((sum, count) => sum + count, 0) === s.sent),
    rule('The rate limit never holds more tokens than its burst', s => s.limit.tokens >= 0 && s.limit.tokens <= s.limit.burst),
  ],
  actions: [
    op('send', 'Send requests', 'They arrive together, and the gateway handles them one after another.', [intField('count', 'Requests', 1, 1, 10)], (s, a) => {
      const arrived = s.now;
      const calls = s.upstream.calls;
      const admitted = Array.from({ length: Number(a.count) }, () => takeToken(s));
      const responses = admitted.map(allowed => handle(s, allowed, arrived));
      return `${responses.map(response => `Request ${response.id}: ${response.status}, decided by the ${response.decidedBy}`).join('. ')}. Upstream calls: ${s.upstream.calls - calls}.`;
    }),
    op('advance', 'Advance time', 'Refill rate-limit tokens and let the breaker cool down.', [intField('ticks', 'Ticks', 10, 1, 100)], (s, a) => {
      moveClock(s, Number(a.ticks));
      return `Tick ${s.now}. The circuit is ${s.circuit.phase}.`;
    }),
    op('upstream-health', 'Fail or repair the upstream', 'A failing upstream answers with an error after its usual delay.', [choiceField('health', 'Health', 'failing', ['failing', 'healthy'])], (s, a) => {
      s.upstream.healthy = a.health === 'healthy';
      return `The upstream is ${a.health}.`;
    }),
    op('upstream-speed', 'Change the upstream delay', 'A delay above the timeout makes every attempt time out, even on a healthy upstream.', [intField('latency', 'Delay in ticks', 5, 1, 20)], (s, a) => {
      s.upstream.latency = Number(a.latency);
      return s.upstream.latency > s.timeout ? `The upstream now takes ${s.upstream.latency} ticks, longer than the timeout of ${s.timeout}.` : `The upstream now takes ${s.upstream.latency} ticks.`;
    }),
    op('rate-limit', 'Set the rate limit', 'Refill the bucket and choose how many requests it admits.', [intField('burst', 'Burst', 5, 1, 20), intField('perTick', 'Tokens per tick', 1, 1, 10)], (s, a) => {
      s.limit = { burst: Number(a.burst), perTick: Number(a.perTick), tokens: Number(a.burst), refilledAt: s.now };
      return `Up to ${s.limit.burst} requests at once, then ${s.limit.perTick} per tick.`;
    }),
    op('retry-policy', 'Set the retry limit', 'Every retry is another upstream call, and every failed one counts toward the breaker.', [intField('retries', 'Retries', 0, 0, 5)], (s, a) => {
      s.retries = Number(a.retries);
      return `Each request may make ${s.retries + 1} ${s.retries ? 'attempts' : 'attempt'}.`;
    }),
    op('breaker-policy', 'Set the circuit breaker', 'Close the circuit and choose when it opens.', [intField('threshold', 'Failures in a row', 5, 1, 20), intField('cooldown', 'Cooldown ticks', 10, 1, 60)], (s, a) => {
      s.circuit = { phase: 'closed', threshold: Number(a.threshold), cooldown: Number(a.cooldown), failures: 0, retryAt: null };
      return `The circuit opens after ${s.circuit.threshold} failures in a row, for ${s.circuit.cooldown} ticks.`;
    }),
    op('timeout-policy', 'Set the timeout', 'Limit how long one attempt may take.', [intField('ticks', 'Ticks', 5, 1, 20)], (s, a) => {
      s.timeout = Number(a.ticks);
      return `Each attempt may take ${s.timeout} ticks.`;
    }),
    op('report', 'Summarize decisions', 'Compare client requests with the upstream calls they caused.', [], s => {
      const decided = Object.entries(s.decisions).map(([policy, count]) => `${policy} ${count}`).join(', ') || 'none yet';
      return `${s.sent} requests sent, ${s.upstream.calls} upstream calls made. Decisions: ${decided}.`;
    }),
  ],
  example: [
    { action: 'send' }, { action: 'upstream-health' }, { action: 'send' }, { action: 'send' }, { action: 'report' },
    { action: 'upstream-health', args: { health: 'healthy' } }, { action: 'advance' }, { action: 'send' },
    { action: 'retry-policy' }, { action: 'upstream-speed' }, { action: 'send' }, { action: 'send', args: { count: 6 } }, { action: 'report' },
  ],
});
