import { prng } from '../shared/random.js';
import { boundedInteger, type LabResult } from './lab-result.js';

const POLICIES = ['no retries', 'immediate retries', 'jittered backoff', 'a 10% retry budget'] as const;
const TICK_MS = 100;
const CAPACITY_PER_TICK = 10; // 100 requests per second
const TIMEOUT_TICKS = 10; // clients give up after one second
const QUEUE_LIMIT = 500; // five seconds of work
const MAX_RETRIES = 3;
const FAULT_START_S = 10;
const DURATION_S = 180;

interface Attempt { retries: number; startedAt: number; done: boolean }

/**
 * One server with a FIFO queue stops for `faultSeconds`. Clients time out after a second, but the
 * server cannot tell, so it still spends capacity on requests nobody waits for. Retries add work
 * exactly when the queue is longest, which can keep the service down after the fault has gone.
 */
export function runRetryStormLab(retryPolicy = 1, loadPercent = 70, faultSeconds = 5) {
  boundedInteger(retryPolicy, 'retryPolicy', 0, 3);
  boundedInteger(loadPercent, 'loadPercent', 10, 95);
  boundedInteger(faultSeconds, 'faultSeconds', 1, 20);
  const random = prng(11);
  const ticks = DURATION_S * 1000 / TICK_MS;
  const faultStart = FAULT_START_S * 1000 / TICK_MS;
  const faultEnd = faultStart + faultSeconds * 1000 / TICK_MS;
  const due = new Map<number, Attempt[]>(); // retries waiting for their backoff
  const deadlines = new Map<number, Attempt[]>();
  const queue: Attempt[] = [];
  const seconds = Array.from({ length: DURATION_S }, () => ({ offered: 0, useful: 0, wasted: 0 }));
  let head = 0;
  let arrivals = 0;
  let budget = 10;
  let retriesSent = 0;
  const push = (map: Map<number, Attempt[]>, tick: number, attempt: Attempt) => {
    const list = map.get(tick);
    if (list) list.push(attempt); else map.set(tick, [attempt]);
  };

  function fail(attempt: Attempt, tick: number) {
    if (retryPolicy === 0 || attempt.retries >= MAX_RETRIES) return;
    if (retryPolicy === 3) {
      if (budget < 1) return;
      budget--;
    }
    // Full jitter: wait a random time up to 1, 2 and then 4 seconds.
    const wait = retryPolicy === 1 ? 1 : 1 + Math.floor(random() * 10 * 2 ** attempt.retries);
    push(due, tick + wait, { retries: attempt.retries + 1, startedAt: 0, done: false });
  }
  function send(attempt: Attempt, tick: number) {
    seconds[Math.floor(tick * TICK_MS / 1000)].offered++;
    attempt.startedAt = tick;
    if (queue.length - head >= QUEUE_LIMIT) return fail(attempt, tick); // refused at once
    queue.push(attempt);
    push(deadlines, tick + TIMEOUT_TICKS, attempt);
  }

  for (let tick = 0; tick < ticks; tick++) {
    const second = seconds[Math.floor(tick * TICK_MS / 1000)];
    for (const attempt of deadlines.get(tick) ?? []) if (!attempt.done) fail(attempt, tick);
    deadlines.delete(tick);
    for (const attempt of due.get(tick) ?? []) { retriesSent++; send(attempt, tick); }
    due.delete(tick);
    for (arrivals += CAPACITY_PER_TICK * loadPercent / 100; arrivals >= 1 - 1e-9; arrivals--) {
      budget = Math.min(10, budget + 0.1);
      send({ retries: 0, startedAt: tick, done: false }, tick);
    }
    if (tick >= faultStart && tick < faultEnd) continue;
    for (let slot = 0; slot < CAPACITY_PER_TICK && head < queue.length; slot++) {
      const attempt = queue[head++];
      attempt.done = true;
      if (tick - attempt.startedAt < TIMEOUT_TICKS) second.useful++; else second.wasted++;
    }
  }

  // Recovered once every later second completes at least 90% of the normal load in time.
  const faultEndS = FAULT_START_S + faultSeconds;
  let recoveredAt: number | null = null;
  for (let s = DURATION_S - 1; s >= faultEndS && seconds[s].useful >= loadPercent * 0.9; s--) recoveredAt = s;
  const recoverySeconds = recoveredAt === null ? null : recoveredAt - faultEndS;
  const mean = (key: 'offered' | 'useful' | 'wasted') => Math.round(seconds.slice(-30).reduce((sum, s) => sum + s[key], 0) / 30);
  const final = { offered: mean('offered'), useful: mean('useful'), wasted: mean('wasted') };
  const peak = Math.max(...seconds.map(s => s.offered));
  const policy = POLICIES[retryPolicy];
  const stuck = recoverySeconds === null;

  return {
    model: 'One server that completes 100 requests/s from a FIFO queue of 500, clients that time out after one second and retry at most three times, and one complete stall. No autoscaling, load shedding, deadline propagation or partial failures.',
    summary: stuck
      ? `With ${policy}, the service is still down ${DURATION_S - faultEndS} seconds after a ${faultSeconds}-second fault ended: the retries are now the overload.`
      : `With ${policy}, the service recovers ${recoverySeconds} seconds after a ${faultSeconds}-second fault ends.`,
    metrics: [
      { label: 'Recovery time', value: stuck ? 'Not within the run' : `${recoverySeconds} s`, hint: 'Measured from the end of the fault' },
      { label: 'Useful work at the end', value: `${final.useful}/s`, hint: `Clients need ${loadPercent}/s; ${final.wasted}/s is spent on requests that already timed out` },
      { label: 'Peak offered load', value: `${peak}/s`, hint: `Capacity is 100/s; ${retriesSent} retries were sent in total` },
    ],
    steps: [
      { title: 'Run normally', detail: `Clients send ${loadPercent} requests/s to a server that can complete 100/s.`, state: 'ok' },
      { title: 'Stall the server', detail: `For ${faultSeconds} s nothing completes. The queue fills and clients give up after one second.`, state: 'blocked' },
      { title: 'Apply the client policy', detail: `Clients use ${policy}. Offered load peaks at ${peak}/s.`, state: peak > 100 ? 'warning' : 'ok' },
      { title: 'End the fault', detail: `The server is healthy again at second ${faultEndS}, but the queue still holds requests that nobody waits for.`, state: 'warning' },
      { title: 'Check the last 30 seconds', detail: `Offered ${final.offered}/s, useful ${final.useful}/s, wasted ${final.wasted}/s.`, state: stuck ? 'blocked' : 'ok' },
    ],
    configuration: { retryPolicy, loadPercent, faultSeconds },
    policyName: policy, recoverySeconds, peakOfferedPerSecond: peak, retriesSent, final,
    timeline: seconds.map((s, second) => ({ second, ...s })).filter(s => s.second % 5 === 0 && s.second <= 90),
  } satisfies LabResult & Record<string, unknown>;
}
