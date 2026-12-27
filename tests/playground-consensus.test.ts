import { describe, expect, it } from 'vitest';
import { apiGateway } from '../src/playground/api-gateway.js';
import { replay, type Command } from '../src/playground/model.js';
import { replicatedLog } from '../src/playground/replicated-log.js';
import { prng } from '../src/shared/random.js';

type Entry = { term: number; value: string };
type Node = { name: string; up: boolean; role: string; term: number; asked: unknown; log: Entry[]; votes: string[] };
type Message = { id: number; from: string; to: string; entries?: Entry[] };
type Cluster = { nodes: Node[]; messages: Message[]; cutOff: string | null; committed: { value: string }[]; leaders: unknown[] };

/** Picks moves that are allowed now, so runs reach elections and conflicts that fully random ones rarely do. */
function nextMove(state: Cluster, random: () => number): Command {
  const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)];
  const up = state.nodes.filter(node => node.up);
  const ready = state.messages.filter(m => ![m.from, m.to].includes(state.cutOff!) && up.some(node => node.name === m.to));
  const voters = up.filter(node => node.asked);
  const leaders = up.filter(node => node.role === 'leader');
  if (voters.length && random() < 0.6) return { action: 'vote', args: { node: pick(voters).name } };
  const roll = random();
  if (roll < 0.62 && ready.length) return { action: 'deliver', args: { message: pick(ready).id } };
  if (roll < 0.72 && leaders.length) return { action: 'propose', args: { node: pick(leaders).name, value: `v${Math.floor(random() * 1000)}` } };
  if (roll < 0.77 && state.messages.length) return { action: 'drop', args: { message: pick(state.messages).id } };
  if (roll < 0.80 && up.length > 1) return { action: 'crash', args: { node: pick(up).name } };
  if (roll < 0.86 && up.length < 3) return { action: 'restart', args: { node: state.nodes.find(node => !node.up)!.name } };
  if (roll < 0.90) return state.cutOff ? { action: 'heal' } : { action: 'partition', args: { node: pick(state.nodes).name } };
  return { action: 'time-out', args: { node: pick(up).name } };
}

describe('replicated log simulator', () => {
  it('keeps every rule over 4,000 long random runs', () => {
    const reached = { committed: 0, leaders: 0 };
    for (let seed = 1; seed <= 4000; seed++) {
      const random = prng(seed);
      const session = replicatedLog.start();
      let state = replicatedLog.initial() as Cluster;
      const commands: Command[] = [];
      for (let i = 0; i < 80; i++) {
        const command = nextMove(state, random);
        commands.push(command);
        const step = session.apply(command);
        state = step.state as Cluster;
        if (step.violations) throw new Error(`Seed ${seed}: ${step.violations.join('; ')}\n${JSON.stringify(commands)}`);
      }
      reached.committed += +(state.committed.length > 1);
      reached.leaders += +(state.leaders.length > 1);
    }
    // The runs must get past the first election to prove anything.
    expect(reached.committed).toBeGreaterThan(200);
    expect(reached.leaders).toBeGreaterThan(1000);
  }, 60_000);

  it('does not commit an entry of an older term by counting copies (Raft, figure 8)', () => {
    const session = replicatedLog.start();
    let state = replicatedLog.initial() as Cluster;
    const act = (action: string, args: Record<string, string | number> = {}) => { state = session.apply({ action, args }).state as Cluster; };
    /** Delivers the latest message on one route. */
    const pass = (from: string, to: string) => act('deliver', { message: state.messages.filter(m => m.from === from && m.to === to).at(-1)!.id });
    const elect = (node: string) => { act('time-out', { node }); pass(node, 'n2'); act('vote', { node: 'n2' }); pass('n2', node); };
    elect('n1'); act('propose', { node: 'n1', value: 'old' }); act('crash', { node: 'n1' });
    // The first attempt reuses a term in which n2 has already voted, so it takes two.
    elect('n3'); elect('n3'); act('propose', { node: 'n3', value: 'newer' }); act('crash', { node: 'n3' });
    act('restart', { node: 'n1' }); elect('n1'); elect('n1');
    act('time-out', { node: 'n1' });
    pass('n1', 'n2'); pass('n2', 'n1'); // refused: n2 lacks the entry before
    pass('n1', 'n2'); pass('n2', 'n1');
    expect(state.nodes[1].log.map(entry => entry.value)).toEqual(['old']); // stored by n1 and n2, a majority
    expect(state.committed).toEqual([]);
  });

  it('loses the uncommitted entry in its example and keeps the committed one', () => {
    const { steps, state } = replay(replicatedLog, replicatedLog.example) as { steps: { state: Cluster }[]; state: Cluster };
    const values = (cluster: Cluster) => cluster.nodes[0].log.map(entry => entry.value);
    expect(values(steps[8].state)).toEqual(['paid', 'refunded']);
    expect(values(state)).toEqual(['paid', 'shipped']);
    expect(state.committed.map(entry => entry.value)).toEqual(['paid', 'shipped']);
  });

  it('isolates a returned proposal from the log and in-flight messages of the next step', () => {
    const session = replicatedLog.start();
    for (const command of replicatedLog.example.slice(0, 4)) session.apply(command);
    const proposal = session.apply({ action: 'propose' }).state as Cluster;
    const entry = proposal.messages.find(item => item.id === 4)!.entries![0];
    expect(entry).toBe(proposal.nodes[0].log[0]);
    entry.value = 'edited';
    proposal.nodes[0].votes.length = 0;
    const next = session.apply({ action: 'deliver', args: { message: 4 } }).state as Cluster;
    expect(next.nodes[0].votes).toEqual(['n1', 'n2']);
    expect(next.nodes.slice(0, 2).map(node => node.log[0].value)).toEqual(['paid', 'paid']);
  });

  it('preserves the original commit term when the next leader commits a longer log', () => {
    const { state } = replay(replicatedLog, replicatedLog.example);
    expect((state as Cluster).committed).toEqual([
      { term: 1, value: 'paid', committedIn: 1 },
      { term: 2, value: 'shipped', committedIn: 2 },
    ]);
  });

  it('does not elect a node whose log is behind', () => {
    const { steps } = replay(replicatedLog, [...replicatedLog.example.slice(0, 7), { action: 'time-out', args: { node: 'n3' } }, { action: 'time-out', args: { node: 'n3' } },
      { action: 'deliver', args: { message: 10 } }, { action: 'vote', args: { node: 'n2' } }]);
    expect(steps.at(-1)!.observation).toContain('its own log is more current');
  });

  it.each([
    [[{ action: 'propose' }], 'not a leader'],
    [[{ action: 'vote' }], 'no vote request'],
    [[{ action: 'crash' }, { action: 'time-out' }], 'Restart it first'],
    [[{ action: 'time-out' }, { action: 'partition' }, { action: 'deliver' }], 'cut off'],
    [[{ action: 'heal' }], 'no partition'],
  ])('refuses %j', (commands, message) => {
    expect(() => replay(replicatedLog, commands)).toThrow(message);
  });
});

describe('API gateway simulator', () => {
  type Gateway = { circuit: { phase: string }; upstream: { calls: number }; responses: { status: number; decidedBy: string; attempts: unknown[] }[]; decisions: Record<string, number> };
  const run = (commands: Command[]) => replay(apiGateway, commands).state as Gateway;
  const failing: Command = { action: 'upstream-health' };

  it('lets the retries of one request trip the breaker', () => {
    const state = run([failing, { action: 'send' }, { action: 'send' }]);
    expect(state.responses.map(r => [r.status, r.decidedBy, r.attempts.length])).toEqual([[502, 'retry limit', 3], [503, 'circuit breaker', 0]]);
    expect(state.circuit.phase).toBe('open');
    expect(state.upstream.calls).toBe(3);
  });
  it('needs three failing requests to trip it without retries', () => {
    const noRetries = [failing, { action: 'retry-policy' }];
    expect(run([...noRetries, { action: 'send', args: { count: 2 } }]).circuit.phase).toBe('closed');
    expect(run([...noRetries, { action: 'send', args: { count: 3 } }]).circuit.phase).toBe('open');
  });
  it('limits a burst before it reaches the other policies', () => {
    const state = run([{ action: 'send', args: { count: 8 } }]);
    expect(state.decisions).toEqual({ upstream: 5, 'rate limit': 3 });
    expect(state.upstream.calls).toBe(5);
  });
  it('opens again after one failed probe', () => {
    const state = run([failing, { action: 'send' }, { action: 'advance' }, { action: 'send' }]);
    expect(state.responses.at(-1)).toMatchObject({ status: 503, decidedBy: 'circuit breaker', attempts: [{ circuit: 'half-open', outcome: 'error' }] });
    expect(state.upstream.calls).toBe(4);
  });
  it('times out on a healthy but slow upstream', () => {
    expect(run([{ action: 'retry-policy' }, { action: 'upstream-speed' }, { action: 'send' }]).responses[0]).toMatchObject({ status: 504, decidedBy: 'timeout' });
  });
});
