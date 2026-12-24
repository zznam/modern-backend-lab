import { prng } from '../shared/random.js';
import { boundedInteger, type LabResult } from './lab-result.js';

type Role = 'follower' | 'candidate' | 'leader';
interface Entry { term: number; command: string }
type Message =
  | { type: 'vote'; term: number; lastIndex: number; lastTerm: number }
  | { type: 'voteReply'; term: number; granted: boolean }
  | { type: 'append'; term: number; prevIndex: number; prevTerm: number; entries: Entry[]; commit: number }
  | { type: 'appendReply'; term: number; success: boolean; matchIndex: number };

interface RaftNode {
  id: number; role: Role; term: number; votedFor: number | null; log: Entry[]; commit: number;
  electionAt: number; votes: Set<number>; next: number[]; match: number[];
}

export interface RaftOptions { nodes: number; lossPercent: number; isolateLeader: boolean; seed: number }

const TICKS = 600;
const HEARTBEAT = 4;
const PARTITION = { from: 150, to: 300 };
const CLIENT_STOPS = 450; // leaves time to converge
const letter = (id: number) => String.fromCharCode(65 + id);

/**
 * Raft leader election and log replication in ticks. Messages take one to three ticks, can overtake
 * each other and can be lost. Log positions start at 1; position 0 is the empty log.
 */
export function simulateRaft({ nodes: count, lossPercent, isolateLeader, seed }: RaftOptions) {
  const random = prng(seed);
  const timeout = () => 12 + Math.floor(random() * 12);
  const nodes = Array.from({ length: count }, (_, id): RaftNode => ({
    id, role: 'follower', term: 0, votedFor: null, log: [], commit: 0, electionAt: timeout(), votes: new Set(), next: [], match: [],
  }));
  const majority = Math.floor(count / 2) + 1;
  const mail = new Map<number, { from: number; to: number; message: Message }[]>();
  const leaders = new Map<number, Set<number>>(); // term → everyone who led in it
  const elections = new Set<number>(); // terms in which someone stood
  const committed: (Entry & { committedIn: number })[] = []; // the first value seen committed at each position
  const violations: string[] = [];
  const events: { tick: number; text: string }[] = [];
  const timeline: { tick: number; nodes: string[] }[] = [];
  let isolated = -1;
  let uncommittedOnReturn = 0;
  let commands = 0;
  let messages = 0;
  let lostMessages = 0;
  let now = 0;

  const lastTerm = (node: RaftNode) => node.log.at(-1)?.term ?? 0;
  const note = (text: string) => { if (events.length < 60) events.push({ tick: now, text }); };
  function send(from: number, to: number, message: Message) {
    messages++;
    const cut = isolated !== -1 && (from === isolated || to === isolated);
    if (cut || random() * 100 < lossPercent) { lostMessages++; return; }
    const at = now + 1 + Math.floor(random() * 3);
    const list = mail.get(at);
    if (list) list.push({ from, to, message }); else mail.set(at, [{ from, to, message }]);
  }
  const broadcast = (node: RaftNode, make: (to: number) => Message) => {
    for (const other of nodes) if (other !== node) send(node.id, other.id, make(other.id));
  };
  function stepDown(node: RaftNode, term: number) {
    if (node.role === 'leader') note(`${letter(node.id)} steps down after seeing term ${term}`);
    node.role = 'follower'; node.term = term; node.votedFor = null; node.electionAt = now + timeout();
  }
  function setCommit(node: RaftNode, commit: number) {
    for (let index = node.commit + 1; index <= commit; index++) {
      const entry = node.log[index - 1];
      const known = committed[index - 1];
      if (!known) committed[index - 1] = { ...entry, committedIn: node.term };
      else if (known.term !== entry?.term || known.command !== entry.command) violations.push(`position ${index} was committed twice with different values`);
    }
    node.commit = Math.max(node.commit, commit);
  }
  const heartbeat = (node: RaftNode) => broadcast(node, to => {
    const prevIndex = node.next[to] - 1;
    return { type: 'append', term: node.term, prevIndex, prevTerm: node.log[prevIndex - 1]?.term ?? 0, entries: node.log.slice(prevIndex), commit: node.commit };
  });
  function lead(node: RaftNode) {
    node.role = 'leader';
    node.next = nodes.map(() => node.log.length + 1);
    node.match = nodes.map(() => 0);
    const others = leaders.get(node.term) ?? new Set();
    leaders.set(node.term, others.add(node.id));
    if (others.size > 1) violations.push(`term ${node.term} has two leaders`);
    // Leader completeness: a new leader holds every entry committed in an earlier term. A delayed vote
    // can still elect the leader of an older term, which can no longer commit anything.
    committed.forEach((entry, i) => { if (entry.committedIn < node.term && node.log[i]?.term !== entry.term) violations.push(`the leader of term ${node.term} lacks committed position ${i + 1}`); });
    note(`${letter(node.id)} becomes leader of term ${node.term}`);
    heartbeat(node);
  }
  function stand(node: RaftNode) {
    node.role = 'candidate'; node.term++; node.votedFor = node.id; node.votes = new Set([node.id]); node.electionAt = now + timeout();
    elections.add(node.term);
    note(`${letter(node.id)} stands for election in term ${node.term}`);
    broadcast(node, () => ({ type: 'vote', term: node.term, lastIndex: node.log.length, lastTerm: lastTerm(node) }));
  }
  function receive(node: RaftNode, from: number, message: Message) {
    if (message.term > node.term) stepDown(node, message.term);
    const current = message.term === node.term;
    if (message.type === 'vote') {
      const upToDate = message.lastTerm > lastTerm(node) || (message.lastTerm === lastTerm(node) && message.lastIndex >= node.log.length);
      const granted = current && upToDate && (node.votedFor === null || node.votedFor === from);
      if (granted) { node.votedFor = from; node.electionAt = now + timeout(); }
      send(node.id, from, { type: 'voteReply', term: node.term, granted });
    } else if (message.type === 'voteReply') {
      if (!current || node.role !== 'candidate' || !message.granted) return;
      node.votes.add(from);
      if (node.votes.size >= majority) lead(node);
    } else if (message.type === 'append') {
      if (!current) return send(node.id, from, { type: 'appendReply', term: node.term, success: false, matchIndex: 0 });
      node.role = 'follower'; node.electionAt = now + timeout();
      const matches = message.prevIndex === 0 || node.log[message.prevIndex - 1]?.term === message.prevTerm;
      if (!matches) return send(node.id, from, { type: 'appendReply', term: node.term, success: false, matchIndex: Math.min(node.log.length, message.prevIndex - 1) });
      message.entries.forEach((entry, i) => {
        const at = message.prevIndex + i;
        // Only a conflict truncates the log. A delayed message must not remove newer entries.
        if (node.log[at] && node.log[at].term !== entry.term) node.log.length = at;
        node.log[at] ??= entry;
      });
      const matchIndex = message.prevIndex + message.entries.length;
      if (message.commit > node.commit) setCommit(node, Math.max(node.commit, Math.min(message.commit, matchIndex)));
      send(node.id, from, { type: 'appendReply', term: node.term, success: true, matchIndex });
    } else {
      if (!current || node.role !== 'leader') return;
      if (!message.success) { node.next[from] = Math.max(node.match[from] + 1, Math.min(node.next[from] - 1, message.matchIndex + 1)); return; }
      node.match[from] = Math.max(node.match[from], message.matchIndex);
      node.next[from] = node.match[from] + 1;
      node.match[node.id] = node.log.length;
      const agreed = [...node.match].sort((a, b) => b - a)[majority - 1];
      // A leader counts copies only for entries of its own term (Raft, section 5.4.2).
      if (agreed > node.commit && node.log[agreed - 1].term === node.term) setCommit(node, agreed);
    }
  }

  for (now = 1; now <= TICKS; now++) {
    if (isolateLeader && now >= PARTITION.from && now < PARTITION.to && isolated === -1) {
      const leader = nodes.filter(node => node.role === 'leader').sort((a, b) => b.term - a.term)[0];
      if (leader) { isolated = leader.id; note(`The network cuts off leader ${letter(isolated)}`); }
    }
    if (now === PARTITION.to && isolated !== -1) {
      const old = nodes[isolated];
      uncommittedOnReturn = old.log.length - old.commit;
      note(`${letter(isolated)} reconnects with ${uncommittedOnReturn} uncommitted entries`);
      isolated = -1;
    }
    for (const { from, to, message } of mail.get(now) ?? []) receive(nodes[to], from, message);
    mail.delete(now);
    if (now % 10 === 0 && now < CLIENT_STOPS) {
      // Clients write to every node that believes it leads, including one that has been cut off.
      for (const node of nodes) if (node.role === 'leader') node.log.push({ term: node.term, command: `c${++commands}` });
    }
    for (const node of nodes) {
      if (node.role === 'leader') { if (now % HEARTBEAT === 0) heartbeat(node); } else if (now >= node.electionAt) stand(node);
    }
    if (now % 30 === 0) timeline.push({ tick: now, nodes: nodes.map(node => `${letter(node.id)} ${node.role} term ${node.term} log ${node.log.length} committed ${node.commit}`) });
  }

  const leader = nodes.find(node => node.role === 'leader' && nodes.every(other => other.term <= node.term));
  return {
    leader: leader ? letter(leader.id) : null, finalTerm: Math.max(...nodes.map(node => node.term)), elections: elections.size,
    failedElections: [...elections].filter(term => !leaders.has(term)).length,
    committed: committed.length, converged: nodes.every(node => node.commit === committed.length && node.log.length === nodes[0].log.length),
    violations, events, timeline, messages, lostMessages, uncommittedOnReturn,
    logs: nodes.map(node => ({ node: letter(node.id), role: node.role, term: node.term, committed: node.commit, tail: node.log.slice(-5).map(entry => `${entry.term}:${entry.command}`) })),
  };
}

export function runRaftSimulationLab(clusterSize = 5, packetLossPercent = 10, isolateLeader = 1, seed = 1) {
  boundedInteger(clusterSize, 'clusterSize', 3, 9);
  boundedInteger(packetLossPercent, 'packetLossPercent', 0, 50);
  boundedInteger(isolateLeader, 'isolateLeader', 0, 1);
  boundedInteger(seed, 'seed', 1, 1000);
  const run = simulateRaft({ nodes: clusterSize, lossPercent: packetLossPercent, isolateLeader: isolateLeader === 1, seed });
  const majority = Math.floor(clusterSize / 2) + 1;
  const cutOff = run.events.some(event => event.text.includes('cuts off'));
  const skipped = isolateLeader ? 'No leader could be cut off, because none was elected in time.' : 'Skipped in this run.';
  return {
    model: 'Leader election and log replication with random timeouts, delayed, reordered and lost messages, and one network partition. No crashes, disk writes, snapshots, membership changes or client retries.',
    summary: `${run.elections} elections produced a leader ${run.elections - run.failedElections} times. ${run.committed} entries were committed, and ${run.violations.length ? 'a safety rule was broken' : 'none was lost or changed'}.`,
    metrics: [
      { label: 'Elections without a winner', value: `${run.failedElections} of ${run.elections}`, hint: 'Split votes and lost messages. Random timeouts let a later election succeed.' },
      { label: 'Committed entries', value: run.committed, hint: run.converged ? 'Every node ended with the same log' : 'Some nodes had not caught up when the run ended' },
      { label: 'Uncommitted entries on the cut-off leader', value: run.uncommittedOnReturn, hint: `It could not reach a majority of ${majority}, so clients were never told these had succeeded` },
    ],
    steps: [
      { title: 'Elect a leader', detail: run.events.find(event => event.text.includes('becomes leader'))?.text ?? 'No node won a majority.', state: 'ok' },
      { title: 'Replicate entries', detail: `The leader commits an entry once ${majority} of ${clusterSize} nodes store it. ${run.lostMessages} of ${run.messages} messages were lost.`, state: run.lostMessages ? 'warning' : 'ok' },
      { title: 'Cut off the leader', detail: cutOff ? 'The old leader keeps accepting writes but can commit none of them, while the others hold an election.' : skipped, state: cutOff ? 'blocked' : 'ok' },
      { title: 'Reconnect', detail: cutOff ? `The old leader sees a higher term, steps down and copies the new leader's log over its ${run.uncommittedOnReturn} uncommitted entries.` : 'Nothing to repair.', state: 'ok' },
      { title: 'Check safety', detail: run.violations[0] ?? 'No term had two leaders, and no committed entry was lost or changed.', state: run.violations.length ? 'blocked' : 'ok' },
    ],
    configuration: { clusterSize, packetLossPercent, isolateLeader, seed },
    ...run,
  } satisfies LabResult & Record<string, unknown>;
}
