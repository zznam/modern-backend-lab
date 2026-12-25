import { prng } from '../shared/random.js';
import { boundedInteger, type LabResult } from './lab-result.js';

export interface Hlc { wall: number; counter: number }
export const compareHlc = (a: Hlc, b: Hlc) => a.wall - b.wall || a.counter - b.counter;
const show = (t: Hlc) => `${t.wall}.${t.counter}`;

/** A node with a skewed physical clock that stamps each event in three ways. */
export class ClockNode {
  private lamport = 0;
  private hlc: Hlc = { wall: 0, counter: 0 };
  constructor(private readonly skewMs: number) {}

  /** Stamps a local event, or the receipt of a message when its stamps are given. */
  stamp(realMs: number, received?: { lamport: number; hlc: Hlc }) {
    const physical = realMs + this.skewMs;
    this.lamport = Math.max(this.lamport, received?.lamport ?? 0) + 1;
    const wall = Math.max(this.hlc.wall, received?.hlc.wall ?? -Infinity, physical);
    // The counter orders events that share the largest wall time seen so far.
    const counters = [this.hlc, received?.hlc].filter(t => t?.wall === wall).map(t => t!.counter);
    this.hlc = { wall, counter: counters.length ? Math.max(...counters) + 1 : 0 };
    return { wall: physical, lamport: this.lamport, hlc: { ...this.hlc } };
  }
}

/** Random local events and messages between three nodes, checked against known causes. */
export function simulateMessages(skews: readonly number[], delayMs: number, seed: number, events = 300) {
  const random = prng(seed);
  const nodes = skews.map(skew => new ClockNode(skew));
  const inFlight: { at: number; to: number; sent: ReturnType<ClockNode['stamp']> }[] = [];
  const totals = { messages: 0, wallReversed: 0, lamportReversed: 0, hlcReversed: 0, maxHlcDriftMs: 0 };
  let now = 1000;
  for (let i = 0; i < events; i++) {
    now += Math.floor(random() * 10);
    const ready = inFlight.findIndex(message => message.at <= now);
    if (ready >= 0) {
      const [{ to, sent }] = inFlight.splice(ready, 1);
      const got = nodes[to].stamp(now, sent);
      totals.messages++;
      if (got.wall <= sent.wall) totals.wallReversed++;
      if (got.lamport <= sent.lamport) totals.lamportReversed++;
      if (compareHlc(got.hlc, sent.hlc) <= 0) totals.hlcReversed++;
      totals.maxHlcDriftMs = Math.max(totals.maxHlcDriftMs, Math.abs(got.hlc.wall - now));
      continue;
    }
    const from = Math.floor(random() * nodes.length);
    const sent = nodes[from].stamp(now);
    totals.maxHlcDriftMs = Math.max(totals.maxHlcDriftMs, Math.abs(sent.hlc.wall - now));
    const to = (from + 1 + Math.floor(random() * (nodes.length - 1))) % nodes.length;
    inFlight.push({ at: now + Math.max(1, Math.round(delayMs * (0.5 + random()))), to, sent });
  }
  return totals;
}

/**
 * Node A's clock runs ahead. It writes a value, B reads it and then writes a newer one. Keeping the
 * write with the larger timestamp is only correct if timestamps respect that order.
 */
export function runHybridClocksLab(clockSkewMs = 200, messageDelayMs = 20) {
  boundedInteger(clockSkewMs, 'clockSkewMs', 0, 1000);
  boundedInteger(messageDelayMs, 'messageDelayMs', 1, 500);
  const a = new ClockNode(clockSkewMs);
  const b = new ClockNode(0);
  const first = a.stamp(1000);
  b.stamp(1000 + messageDelayMs, first);
  const second = b.stamp(1000 + messageDelayMs + 10);
  // A tie is also a loss: nothing says which write is newer.
  const lost = {
    wall: second.wall <= first.wall, lamport: second.lamport <= first.lamport, hlc: compareHlc(second.hlc, first.hlc) <= 0,
  };
  const messages = simulateMessages([clockSkewMs, 0, -Math.floor(clockSkewMs / 2)], messageDelayMs, 5);

  return {
    model: 'Fixed clock offsets, reliable messages and last-write-wins on one key. No clock drift or corrections, no message loss, and no bound that rejects a timestamp from a badly wrong clock, which a real system needs.',
    summary: lost.wall
      ? `A clock ${clockSkewMs} ms ahead makes last-write-wins discard the newer value. Lamport and hybrid timestamps both keep it.`
      : `The message took longer than the ${clockSkewMs} ms of skew, so even wall clocks kept the newer value this time.`,
    metrics: [
      { label: 'Newer write lost with wall clocks', value: lost.wall ? 'Yes' : 'No', hint: `Timestamps ${first.wall} then ${second.wall}` },
      { label: 'Messages received before they were sent', value: `${messages.wallReversed} of ${messages.messages}`, hint: `By wall clock. Lamport: ${messages.lamportReversed}. Hybrid: ${messages.hlcReversed}.` },
      { label: 'Largest distance from real time', value: `${messages.maxHlcDriftMs} ms`, hint: `Hybrid timestamps stay within the ${clockSkewMs} ms of skew. A Lamport number says nothing about time.` },
    ],
    steps: [
      { title: 'A writes v1', detail: `At real time 1000, A's clock reads ${first.wall}. Lamport ${first.lamport}, hybrid ${show(first.hlc)}.`, state: clockSkewMs ? 'warning' : 'ok' },
      { title: 'B reads v1', detail: `The message arrives after ${messageDelayMs} ms. B merges A's timestamps into its own.`, state: 'ok' },
      { title: 'B writes v2', detail: `10 ms later B's clock reads ${second.wall}. Lamport ${second.lamport}, hybrid ${show(second.hlc)}.`, state: 'ok' },
      { title: 'Keep the larger wall-clock timestamp', detail: lost.wall ? 'v1 wins, so the newer write disappears without an error.' : 'v2 wins.', state: lost.wall ? 'blocked' : 'ok' },
      { title: 'Keep the larger hybrid timestamp', detail: 'v2 wins: a timestamp made after reading v1 is always larger.', state: 'ok' },
    ],
    configuration: { clockSkewMs, messageDelayMs },
    writes: { first, second }, newerWriteLost: lost, messages,
  } satisfies LabResult & Record<string, unknown>;
}
