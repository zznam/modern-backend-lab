import { action, choiceField, defineLab, intField, reject, rule, textField } from './model.js';

interface Entry { term: number; value: string }
type Payload =
  | { type: 'vote request'; term: number; lastIndex: number; lastTerm: number }
  | { type: 'vote reply'; term: number; granted: boolean }
  | { type: 'append'; term: number; after: number; afterTerm: number; entries: Entry[]; commit: number }
  | { type: 'append reply'; term: number; stored: number | null };
type Message = { id: number; from: string; to: string } & Payload;
interface Node {
  name: string; up: boolean; role: 'follower' | 'candidate' | 'leader';
  /** Kept on disk through a crash. */
  term: number; votedFor: string | null; log: Entry[];
  /** Kept in memory only. */
  committed: number; asked: { by: string; term: number; lastIndex: number; lastTerm: number } | null;
  votes: string[]; next: Record<string, number>; stored: Record<string, number>;
}
interface Cluster {
  nodes: Node[]; messages: Message[]; nextMessage: number; cutOff: string | null;
  leaders: { term: number; node: string }[]; committed: (Entry & { committedIn: number })[];
}

/** Copy the known record shapes directly. A log entry may also appear in many in-flight messages. */
function copyCluster(s: Cluster): Cluster {
  const entries = new Map<Entry, Entry>();
  const copyEntry = (entry: Entry) => {
    const known = entries.get(entry);
    if (known) return known;
    const copy = { ...entry };
    entries.set(entry, copy);
    return copy;
  };
  return {
    ...s,
    nodes: s.nodes.map(node => ({
      ...node,
      log: node.log.map(copyEntry), asked: node.asked && { ...node.asked },
      votes: node.votes.slice(), next: { ...node.next }, stored: { ...node.stored },
    })),
    messages: s.messages.map(message => message.type === 'append'
      ? { ...message, entries: message.entries.map(copyEntry) }
      : { ...message }),
    leaders: s.leaders.map(leader => ({ ...leader })),
    committed: s.committed.map(entry => ({ ...entry })),
  };
}

const NAMES = ['n1', 'n2', 'n3'];
const MAJORITY = 2;
const same = (a: Entry | undefined, b: Entry | undefined) => a?.term === b?.term && a?.value === b?.value;
const lastTerm = (node: Node) => node.log.at(-1)?.term ?? 0;
const get = (s: Cluster, name: unknown) => s.nodes.find(node => node.name === name)!;
function running(s: Cluster, name: unknown) {
  const node = get(s, name);
  if (!node.up) reject(`${node.name} is down. Restart it first.`);
  return node;
}
function send(s: Cluster, from: string, to: string, payload: Payload) {
  s.messages.push({ id: s.nextMessage++, from, to, ...payload });
}
const others = (node: Node) => NAMES.filter(name => name !== node.name);
const ids = (s: Cluster, first: number) => s.messages.filter(message => message.id >= first).map(message => message.id).join(' and ');

function sendEntries(s: Cluster, leader: Node, to: string) {
  const after = leader.next[to] - 1;
  send(s, leader.name, to, { type: 'append', term: leader.term, after, afterTerm: leader.log[after - 1]?.term ?? 0, entries: leader.log.slice(after), commit: leader.committed });
}
function follow(node: Node, term: number) {
  if (term > node.term) { node.term = term; node.votedFor = null; }
  node.role = 'follower'; node.votes = []; node.next = {}; node.stored = {};
}
/** A leader commits an entry of its own term once a majority stores it. Older entries commit with it. */
function commit(s: Cluster, leader: Node) {
  const copies = [leader.log.length, ...others(leader).map(name => leader.stored[name])].sort((a, b) => b - a);
  const agreed = copies[MAJORITY - 1];
  if (agreed <= leader.committed || leader.log[agreed - 1].term !== leader.term) return false;
  // The new leader may be learning about an old commitment. Keep its original term for leader completeness.
  for (let i = leader.committed; i < agreed; i++) s.committed[i] ??= { ...leader.log[i], committedIn: leader.term };
  leader.committed = agreed;
  return true;
}

function receive(s: Cluster, message: Message) {
  const node = get(s, message.to);
  if (message.term > node.term) follow(node, message.term);
  if (message.type === 'vote request') {
    if (message.term < node.term) return `${node.name} ignores a request from old term ${message.term}.`;
    node.asked = { by: message.from, term: message.term, lastIndex: message.lastIndex, lastTerm: message.lastTerm };
    return `${node.name} received the request. Use "Answer a vote request" to let it decide.`;
  }
  if (message.type === 'vote reply') {
    if (message.term < node.term || node.role !== 'candidate') return `${node.name} no longer needs this vote.`;
    if (!message.granted) return `${message.from} refused ${node.name}.`;
    if (!node.votes.includes(message.from)) node.votes.push(message.from);
    if (node.votes.length < MAJORITY) return `${node.name} has ${node.votes.length} vote.`;
    node.role = 'leader';
    node.next = Object.fromEntries(others(node).map(name => [name, node.log.length + 1]));
    node.stored = Object.fromEntries(others(node).map(name => [name, 0]));
    s.leaders.push({ term: node.term, node: node.name });
    return `${node.name} has a majority and leads term ${node.term}.`;
  }
  if (message.type === 'append') {
    if (message.term < node.term) {
      send(s, node.name, message.from, { type: 'append reply', term: node.term, stored: null });
      return `${node.name} refuses a leader from old term ${message.term}.`;
    }
    if (node.role === 'candidate') follow(node, message.term);
    if (message.after && node.log[message.after - 1]?.term !== message.afterTerm) {
      send(s, node.name, message.from, { type: 'append reply', term: node.term, stored: null });
      return `${node.name} is missing the entry before these, so it refuses them.`;
    }
    let replaced = 0;
    message.entries.forEach((entry, i) => {
      const at = message.after + i;
      // Only a conflict shortens the log. An old message must not remove newer entries.
      if (node.log[at] && node.log[at].term !== entry.term) { replaced = node.log.length - at; node.log.length = at; }
      node.log[at] ??= entry;
    });
    const stored = message.after + message.entries.length;
    node.committed = Math.max(node.committed, Math.min(message.commit, stored));
    send(s, node.name, message.from, { type: 'append reply', term: node.term, stored });
    return `${node.name} stores ${node.log.length} ${node.log.length === 1 ? 'entry' : 'entries'}.${replaced ? ` It discarded ${replaced} uncommitted.` : ''}`;
  }
  if (message.term < node.term || node.role !== 'leader') return `${node.name} ignores a reply from old term ${message.term}.`;
  if (message.stored === null) {
    node.next[message.from] = Math.max(node.stored[message.from] + 1, node.next[message.from] - 1);
    sendEntries(s, node, message.from);
    return `${node.name} steps back one entry and tries ${message.from} again with message ${s.nextMessage - 1}.`;
  }
  node.stored[message.from] = Math.max(node.stored[message.from], message.stored);
  node.next[message.from] = node.stored[message.from] + 1;
  return commit(s, node) ? `A majority stores ${node.committed} ${node.committed === 1 ? 'entry' : 'entries'}. ${node.name} commits.` : `${message.from} stores ${message.stored}. Nothing new is committed.`;
}

const op = action<Cluster>;
const nodeField = (label = 'Node') => choiceField('node', label, 'n1', NAMES);
const messageField = intField('message', 'Message ID', 1, 1, 200);
function take(s: Cluster, id: unknown) {
  const message = s.messages.find(item => item.id === id);
  if (!message) reject('Choose a message that is still in flight.');
  return message;
}
const remove = (s: Cluster, message: Message) => { s.messages = s.messages.filter(item => item !== message); };

export const replicatedLog = defineLab<Cluster>({
  id: 'replicated-log', title: 'Replicated log', area: 'Consensus',
  copyState: copyCluster,
  description: 'Be the network between three nodes. Deliver, delay or drop each message, and see which entries survive a crash or a partition.',
  initial: () => ({
    nodes: NAMES.map(name => ({ name, up: true, role: 'follower', term: 0, votedFor: null, log: [], committed: 0, asked: null, votes: [], next: {}, stored: {} })),
    messages: [], nextMessage: 1, cutOff: null, leaders: [], committed: [],
  }),
  invariants: [
    rule('A term has at most one leader', s => new Set(s.leaders.map(leader => leader.term)).size === s.leaders.length),
    rule('Committed entries never change', (s, before) => before.committed.every((entry, i) =>
      same(entry, s.committed[i]) && entry.committedIn === s.committed[i].committedIn)),
    rule('Every node agrees with the committed entries it knows', s =>
      s.nodes.every(node => node.log.slice(0, node.committed).every((entry, i) => same(entry, s.committed[i])))),
    // A delayed vote can still elect the leader of an older term. It can no longer commit anything.
    rule('A new leader stores every entry committed in an earlier term', (s, before) => {
      const leader = s.leaders.at(-1);
      return s.leaders.length === before.leaders.length || s.committed.every((entry, i) =>
        entry.committedIn >= leader!.term || same(entry, get(s, leader!.node).log[i]));
    }),
  ],
  actions: [
    op('time-out', 'Let a timer expire', 'A follower or candidate starts an election. A leader sends its log again to both followers.', [nodeField()], (s, a) => {
      const node = running(s, a.node);
      const first = s.nextMessage;
      if (node.role === 'leader') {
        for (const name of others(node)) sendEntries(s, node, name);
        return `${node.name} contacts both followers with messages ${ids(s, first)}.`;
      }
      follow(node, node.term + 1);
      Object.assign(node, { role: 'candidate', votedFor: node.name, votes: [node.name], asked: null });
      for (const name of others(node)) send(s, node.name, name, { type: 'vote request', term: node.term, lastIndex: node.log.length, lastTerm: lastTerm(node) });
      return `${node.name} stands for election in term ${node.term} with messages ${ids(s, first)}.`;
    }),
    op('deliver', 'Deliver a message', 'Hand one message in flight to its receiver. Messages may arrive in any order.', [messageField], (s, a) => {
      const message = take(s, a.message);
      if (s.cutOff === message.from || s.cutOff === message.to) reject(`${s.cutOff} is cut off. Heal the partition or drop this message.`);
      running(s, message.to);
      remove(s, message);
      return receive(s, message);
    }),
    op('drop', 'Drop a message', 'Lose one message. Its sender is not told.', [messageField], (s, a) => {
      const message = take(s, a.message);
      remove(s, message);
      return `Lost the ${message.type} from ${message.from} to ${message.to}.`;
    }),
    op('vote', 'Answer a vote request', 'A node votes once per term, and only for a candidate whose log is at least as current as its own.', [nodeField('Voter')], (s, a) => {
      const node = running(s, a.node);
      const { asked } = node;
      if (!asked) reject(`${node.name} has no vote request to answer. Deliver one first.`);
      node.asked = null;
      const current = asked.lastTerm > lastTerm(node) || (asked.lastTerm === lastTerm(node) && asked.lastIndex >= node.log.length);
      const free = node.votedFor === null || node.votedFor === asked.by;
      const granted = asked.term === node.term && current && free;
      if (granted) node.votedFor = asked.by;
      send(s, node.name, asked.by, { type: 'vote reply', term: node.term, granted });
      const reason = asked.term !== node.term ? `it has moved on to term ${node.term}` : !free ? `it already voted for ${node.votedFor}` : 'its own log is more current';
      return granted ? `${node.name} votes for ${asked.by} with message ${s.nextMessage - 1}.` : `${node.name} refuses ${asked.by}, because ${reason}.`;
    }),
    op('propose', 'Propose a value', 'Ask a leader to add an entry. It is safe only after a majority stores it.', [nodeField('Leader'), textField('value', 'Value', 'paid')], (s, a) => {
      const node = running(s, a.node);
      if (node.role !== 'leader') reject(`${node.name} is not a leader.`);
      const first = s.nextMessage;
      node.log.push({ term: node.term, value: String(a.value) });
      for (const name of others(node)) sendEntries(s, node, name);
      return `${node.name} stores entry ${node.log.length} and sends messages ${ids(s, first)}.`;
    }),
    op('crash', 'Crash a node', 'Lose what the node keeps in memory. Its term, vote and log are on disk.', [nodeField()], (s, a) => {
      const node = running(s, a.node);
      follow(node, node.term);
      Object.assign(node, { up: false, committed: 0, asked: null });
      return `${node.name} is down. It still has ${node.log.length} entries on disk.`;
    }),
    op('restart', 'Restart a node', 'Return as a follower with the saved term, vote and log.', [nodeField()], (s, a) => {
      const node = get(s, a.node);
      if (node.up) reject(`${node.name} is already running.`);
      node.up = true;
      return `${node.name} returns as a follower in term ${node.term}.`;
    }),
    op('partition', 'Cut off a node', 'Block every message to and from one node. Messages in flight wait.', [nodeField()], (s, a) => {
      if (s.cutOff) reject(`${s.cutOff} is already cut off. Heal the partition first.`);
      s.cutOff = String(a.node);
      return `${s.cutOff} cannot reach the other two nodes.`;
    }),
    op('heal', 'Heal the partition', 'Let messages through again, including those that were waiting.', [], s => {
      if (!s.cutOff) reject('There is no partition to heal.');
      const node = s.cutOff;
      s.cutOff = null;
      return `${node} can reach the others again. ${s.messages.length} messages are in flight.`;
    }),
  ],
  example: [
    { action: 'time-out' }, { action: 'deliver', args: { message: 1 } }, { action: 'vote', args: { node: 'n2' } }, { action: 'deliver', args: { message: 3 } },
    { action: 'propose' }, { action: 'deliver', args: { message: 4 } }, { action: 'deliver', args: { message: 6 } },
    { action: 'partition' }, { action: 'propose', args: { value: 'refunded' } },
    { action: 'time-out', args: { node: 'n2' } }, { action: 'deliver', args: { message: 10 } }, { action: 'vote', args: { node: 'n3' } }, { action: 'deliver', args: { message: 11 } },
    { action: 'propose', args: { node: 'n2', value: 'shipped' } }, { action: 'deliver', args: { message: 13 } }, { action: 'deliver', args: { message: 14 } },
    { action: 'deliver', args: { message: 15 } }, { action: 'deliver', args: { message: 16 } },
    { action: 'heal' }, { action: 'deliver', args: { message: 12 } },
  ],
});
