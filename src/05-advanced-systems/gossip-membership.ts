import { prng } from '../shared/random.js';
import { boundedInteger, type LabResult } from './lab-result.js';

interface View { status: 'alive' | 'suspect' | 'dead'; incarnation: number; since: number }
export interface GossipOptions { members: number; lossPercent: number; suspicionRounds: number; indirectProbes: number; seed: number }

const ROUNDS = 60;
const CRASH_AT = 15;
const RUNS = 10;
const RANK = { alive: 0, suspect: 1, dead: 2 };
/** Death is final. Otherwise a higher incarnation wins, and at the same one suspicion beats alive. */
const newer = (a: View, b: View) => b.status === 'dead' ? false
  : a.status === 'dead' || a.incarnation > b.incarnation || (a.incarnation === b.incarnation && RANK[a.status] > RANK[b.status]);

/** SWIM: each member probes one other member per round, and news travels on those same messages. */
export function simulateSwim({ members, lossPercent, suspicionRounds, indirectProbes, seed }: GossipOptions) {
  const random = prng(seed);
  const crashed = 0;
  const views = Array.from({ length: members }, () => Array.from({ length: members }, (): View => ({ status: 'alive', incarnation: 0, since: 0 })));
  const order = views.map(() => [] as number[]);
  const falselyDead = new Set<number>();
  let round = 0;
  let messages = 0;
  let suspicions = 0;
  let refutations = 0;
  let detectedByAllAt: number | null = null;
  let declaredEarly = false;
  const up = (id: number) => id !== crashed || round < CRASH_AT;

  /** One message with the sender's whole view. Returns whether it arrived. */
  function deliver(from: number, to: number) {
    messages++;
    if (!up(from) || !up(to) || random() * 100 < lossPercent) return false;
    views[from].forEach((news, about) => {
      if (!newer(news, views[to][about])) return;
      if (about === to && news.status === 'suspect') {
        // "I am alive": only the member itself may raise its incarnation.
        views[to][to] = { status: 'alive', incarnation: news.incarnation + 1, since: round };
        refutations++;
      } else views[to][about] = { ...news, since: round };
    });
    return true;
  }
  const shuffle = (list: number[]) => {
    for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
    return list;
  };

  for (round = 1; round <= ROUNDS; round++) {
    for (let me = 0; me < members; me++) {
      if (!up(me)) continue;
      const mine = views[me];
      const others = () => mine.map((_, id) => id).filter(id => id !== me && mine[id].status !== 'dead');
      // Every member is probed once per pass through a shuffled list, which bounds the detection time.
      if (!order[me].length) order[me] = shuffle(others());
      const target = order[me].pop();
      if (target !== undefined && mine[target].status !== 'dead') {
        let reached = deliver(me, target) && deliver(target, me);
        if (!reached) for (const helper of shuffle(others().filter(id => id !== target)).slice(0, indirectProbes)) {
          if (deliver(me, helper) && deliver(helper, target) && deliver(target, helper) && deliver(helper, me)) reached = true;
        }
        if (!reached && mine[target].status === 'alive') { mine[target] = { ...mine[target], status: 'suspect', since: round }; suspicions++; }
      }
      mine.forEach((view, about) => {
        if (view.status === 'suspect' && about !== me && round - view.since >= suspicionRounds) mine[about] = { ...view, status: 'dead', since: round };
        if (about !== me && mine[about].status === 'dead' && up(about)) falselyDead.add(about);
      });
    }
    // Someone already believed it dead, so this run cannot show how fast a crash is found.
    if (round < CRASH_AT) declaredEarly = views.some(view => view[crashed].status === 'dead');
    else if (!declaredEarly && detectedByAllAt === null && views.every((view, id) => id === crashed || view[crashed].status === 'dead')) detectedByAllAt = round;
  }
  return { detectionRounds: detectedByAllAt === null ? null : detectedByAllAt - CRASH_AT, declaredEarly, falselyDead: falselyDead.size, suspicions, refutations, messages };
}

/** Every member sends a heartbeat to every other one each round, and nobody shares what they see. */
export function simulateHeartbeats({ members, lossPercent, suspicionRounds, seed }: Omit<GossipOptions, 'indirectProbes'>) {
  const random = prng(seed);
  const missed = Array.from({ length: members }, () => new Array<number>(members).fill(0));
  const falselyDead = new Set<number>();
  let messages = 0;
  let detectedByAllAt: number | null = null;
  for (let round = 1; round <= ROUNDS; round++) {
    for (let from = 0; from < members; from++) for (let to = 0; to < members; to++) {
      if (from === to || (to === 0 && round >= CRASH_AT)) continue;
      const sent = from !== 0 || round < CRASH_AT;
      if (sent) messages++;
      if (sent && random() * 100 >= lossPercent) missed[to][from] = 0;
      else if (++missed[to][from] >= suspicionRounds && sent) falselyDead.add(from);
    }
    if (detectedByAllAt === null && round >= CRASH_AT && missed.every((row, id) => id === 0 || row[0] >= suspicionRounds)) detectedByAllAt = round;
  }
  return { detectionRounds: detectedByAllAt === null ? null : detectedByAllAt - CRASH_AT, declaredEarly: false, falselyDead: falselyDead.size, messages };
}

function average(runs: { detectionRounds: number | null; declaredEarly: boolean; falselyDead: number; messages: number }[], members: number) {
  const mean = (values: number[]) => values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length * 10) / 10 : null;
  const detected = runs.flatMap(run => run.detectionRounds ?? []);
  return { detectionRounds: mean(detected), missedCrashes: runs.filter(run => run.detectionRounds === null && !run.declaredEarly).length, falselyDead: mean(runs.map(run => run.falselyDead))!, messagesPerMemberRound: mean(runs.map(run => run.messages / members / ROUNDS))! };
}

export function runGossipMembershipLab(members = 20, packetLossPercent = 20, suspicionRounds = 6, indirectProbes = 3) {
  boundedInteger(members, 'members', 5, 30);
  boundedInteger(packetLossPercent, 'packetLossPercent', 0, 50);
  boundedInteger(suspicionRounds, 'suspicionRounds', 1, 20);
  boundedInteger(indirectProbes, 'indirectProbes', 0, 3);
  const options = { members, lossPercent: packetLossPercent, suspicionRounds };
  const seeds = Array.from({ length: RUNS }, (_, i) => i + 1);
  const swim = average(seeds.map(seed => simulateSwim({ ...options, indirectProbes, seed })), members);
  const heartbeats = average(seeds.map(seed => simulateHeartbeats({ ...options, seed })), members);
  const example = simulateSwim({ ...options, indirectProbes, seed: 1 });
  const rounds = (value: number | null) => value === null ? 'no measurement' : `${value} rounds`;
  return {
    model: `Averages of ${RUNS} runs of ${ROUNDS} rounds with one crash. Every message carries the sender's whole member list. Losses are independent, and a member declared dead stays dead. No network partitions, slow members, or rejoining.`,
    summary: swim.falselyDead
      ? `SWIM declared ${swim.falselyDead} healthy members dead per run. Time until everyone knew of the real crash: ${rounds(swim.detectionRounds)}.`
      : `SWIM found the crash in ${rounds(swim.detectionRounds)} and declared no healthy member dead.`,
    metrics: [
      { label: 'Until every member knows', value: rounds(swim.detectionRounds), hint: `Heartbeats: ${rounds(heartbeats.detectionRounds)}` },
      { label: 'Healthy members declared dead', value: swim.falselyDead, hint: `Average per run, by at least one member. Heartbeats: ${heartbeats.falselyDead}` },
      { label: 'Messages per member and round', value: swim.messagesPerMemberRound, hint: `Heartbeats: ${heartbeats.messagesPerMemberRound}, which grows with the cluster` },
    ],
    steps: [
      { title: 'Probe one member per round', detail: `Each of the ${members} members sends a ping and waits for the reply.`, state: 'ok' },
      { title: 'Ask others to try', detail: indirectProbes ? `If no reply arrives, ${indirectProbes} other members probe the target as well.` : 'Indirect probes are turned off.', state: indirectProbes ? 'ok' : 'warning' },
      { title: 'Suspect before declaring', detail: `In the first run, ${example.suspicions} suspicions were raised and members answered them ${example.refutations} times.`, state: example.suspicions ? 'warning' : 'ok' },
      { title: 'Declare the crash', detail: `A suspicion that stands for ${suspicionRounds} rounds becomes final. Time until every member knew of the crash: ${rounds(swim.detectionRounds)}.`, state: swim.missedCrashes ? 'blocked' : 'ok' },
      { title: 'Count the mistakes', detail: `${swim.falselyDead} healthy members per run were declared dead.`, state: swim.falselyDead ? 'blocked' : 'ok' },
    ],
    configuration: { members, packetLossPercent, suspicionRounds, indirectProbes },
    swim, heartbeats, exampleRun: example,
  } satisfies LabResult & Record<string, unknown>;
}
