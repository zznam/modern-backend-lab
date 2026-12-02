import { describe, expect, it } from 'vitest';
import { consumerGroup } from '../src/playground/consumer-group.js';
import { transactionalOutbox } from '../src/playground/transactional-outbox.js';
import { replay, type Command, type Lab } from '../src/playground/model.js';

const cmd = (action: string, args: Command['args'] = {}): Command => ({ action, args });
function timeline(lab: Lab, steps: (string | Command)[]) {
  return replay(lab, steps.map(step => typeof step === 'string' ? cmd(step) : step));
}
const outbox = (...steps: (string | Command)[]) => timeline(transactionalOutbox, steps);
const groups = (...steps: (string | Command)[]) => timeline(consumerGroup, steps);

it.each([transactionalOutbox, consumerGroup])('$id exposes nine distinct actions and replays its guide deterministically', lab => {
  expect(lab.actions).toHaveLength(9);
  expect(new Set(lab.actions.map(op => op.id)).size).toBe(9);
  expect(replay(lab, lab.example)).toEqual(replay(lab, lab.example));
  expect(lab.area).toBe('Message delivery');
});

describe('transactional outbox', () => {
  it('retries the same event after broker acceptance and credits the consumer once', () => {
    const { steps, state } = replay(transactionalOutbox, transactionalOutbox.example);
    expect(steps[1].state).toMatchObject({ ledger: [], rows: [] });
    expect(steps[2].state).toMatchObject({ ledger: [{ account: 'store', units: 7 }], rows: [{ sent: false }], broker: [] });
    expect(steps[4].state).toMatchObject({ rows: [{ sent: false }], broker: [{ event: 'credit-1' }] });
    expect(state).toMatchObject({
      rows: [{ attempts: 2, sent: true }], broker: [{ event: 'credit-1' }, { event: 'credit-1' }], relay: null,
      consumer: { next: 2, seen: ['credit-1'], balances: [{ account: 'store', units: 7 }], duplicates: 1 },
    });
  });

  it('discards a private batch on rollback, reuses its ID, and commits several rows in stage order', () => {
    const stage = (event: string, units: number) => cmd('stage', { event, account: '__proto__', units });
    const { steps, state } = outbox('begin', stage('constructor', 50), 'rollback', 'begin', stage('constructor', 3), stage('__proto__', 5), 'commit',
      'claim', 'crash', 'claim', cmd('publish', { receipt: 2 }), cmd('confirm', { receipt: 2 }), 'claim',
      cmd('publish', { receipt: 3 }), cmd('confirm', { receipt: 3 }), 'consume', 'consume');
    expect(steps[2].state).toMatchObject({ staged: null, ledger: [], rows: [] });
    expect(steps[8].state).toMatchObject({ relay: null, broker: [], rows: [{ attempts: 1, sent: false }, { attempts: 0, sent: false }] });
    expect(state).toMatchObject({
      ledger: [{ account: '__proto__', units: 8 }], rows: [{ attempts: 2, sent: true }, { attempts: 1, sent: true }],
      broker: [{ event: 'constructor' }, { event: '__proto__' }],
      consumer: { balances: [{ account: '__proto__', units: 8 }], seen: ['constructor', '__proto__'], duplicates: 0 },
    });
  });

  it('requires an active transaction and prevents duplicate IDs across private and committed writes', () => {
    expect(() => outbox('stage')).toThrow(/Begin a transaction/);
    expect(() => outbox('begin', 'begin')).toThrow(/open transaction/);
    expect(() => outbox('begin', 'commit')).toThrow(/at least one credit/);
    expect(() => outbox('rollback')).toThrow(/Begin a transaction/);
    expect(() => outbox('begin', 'stage', 'claim')).toThrow(/pending outbox event/);
    expect(() => outbox('begin', 'stage', 'stage')).toThrow(/new event ID/);
    expect(() => outbox('begin', 'stage', 'commit', 'begin', 'stage')).toThrow(/new event ID/);
    expect(() => outbox('begin', cmd('stage', { units: -1 }))).toThrow(/integer between/);
    const batch = Array.from({ length: 6 }, (_, i) => cmd('stage', { event: `e${i}` }));
    expect(() => outbox('begin', ...batch, 'stage')).toThrow(/six credits/);
    const full = Array.from({ length: 4 }, (_, n) => ['begin', ...batch.map((_, i) => cmd('stage', { event: `e${n}-${i}` })), 'commit']).flat();
    expect(() => outbox(...full, 'begin', 'stage')).toThrow(/24 committed events/);
  });

  it('fences obsolete receipts and validates the relay and consumer transition order', () => {
    const claim = ['begin', 'stage', 'commit', 'claim'];
    expect(() => outbox('crash')).toThrow(/Claim a row/);
    expect(() => outbox('consume')).toThrow(/Publish a message/);
    expect(() => outbox(...claim, 'claim')).toThrow(/active relay claim/);
    expect(() => outbox(...claim, 'confirm')).toThrow(/before confirming/);
    expect(() => outbox(...claim, 'publish', 'publish')).toThrow(/already published/);
    expect(() => outbox(...claim, 'crash', 'claim', 'publish')).toThrow(/current relay claim/);
    expect(() => outbox(...claim, 'publish', 'crash', 'claim', cmd('publish', { receipt: 2 }), 'confirm')).toThrow(/current relay claim/);
    expect(() => outbox(...claim, 'publish', 'confirm', 'claim')).toThrow(/pending outbox event/);
  });
});

describe('consumer group coordination', () => {
  it('replays only the uncommitted suffix under the new owner and epoch', () => {
    const { steps, state } = replay(consumerGroup, consumerGroup.example);
    expect(steps[3].observation).toContain('offsets 0 through 2');
    expect(steps[5].state).toMatchObject({ groups: [{ phase: 'rebalancing', partitions: [
      { owner: null }, { owner: null, position: 1, committed: 1 }, { owner: null },
    ] }] });
    expect(steps[7].observation).toContain('worker-b read offsets 1 through 2');
    expect(state).toMatchObject({ groups: [{ epoch: 2, partitions: [
      { owner: 'worker-a' }, { owner: 'worker-b', position: 3, committed: 3 }, { owner: 'worker-a' },
    ] }] });
  });

  it('isolates memberships, commits and expiry at the exact deadline across groups', () => {
    const other = { group: '__proto__', member: 'constructor' };
    const { steps, state } = groups('append', 'join', 'rebalance', cmd('join', other), cmd('rebalance', { group: other.group }),
      'poll', 'commit', cmd('advance', { ticks: 4 }), cmd('heartbeat', other), cmd('advance', { ticks: 1 }), cmd('poll', other));
    expect(steps[9].state).toMatchObject({ now: 5, groups: [
      { phase: 'empty', members: [], partitions: [{}, { committed: 1, position: 1 }, {}] },
      { phase: 'stable', epoch: 1, members: [{ id: 'constructor', deadline: 9 }], partitions: [{}, { committed: 0, position: 0 }, {}] },
    ] });
    expect(state).toMatchObject({ groups: [{}, { partitions: [{}, { committed: 0, position: 3 }, {}] }] });
    expect(steps[10].observation).toContain('offsets 0 through 2');
  });

  it('rebalances a partially expired group and assigns partitions deterministically, including idle members', () => {
    const members = ['d', 'c', 'b', 'a'].map(member => cmd('join', { member }));
    const { steps, state } = groups(...members, 'rebalance', cmd('advance', { ticks: 3 }), cmd('heartbeat', { member: 'd' }),
      cmd('advance', { ticks: 2 }), 'rebalance');
    expect(steps[4].state).toMatchObject({ groups: [{ partitions: [{ owner: 'a' }, { owner: 'b' }, { owner: 'c' }] }] });
    expect(steps[7].state).toMatchObject({ groups: [{ phase: 'rebalancing', members: [{ id: 'd' }], partitions: [{ owner: null }, { owner: null }, { owner: null }] }] });
    expect(state).toMatchObject({ groups: [{ epoch: 2, partitions: [{ owner: 'd' }, { owner: 'd' }, { owner: 'd' }] }] });
  });

  it('keeps inactive offsets after leave and supports operator rewind or skip through the inclusive log end', () => {
    const drained = ['append', 'join', 'rebalance', 'poll', cmd('commit', { offset: 3 }), 'leave'];
    const { steps } = groups(...drained, 'reset-offset', 'join', 'rebalance', cmd('poll', { epoch: 2, limit: 1 }),
      'leave', cmd('reset-offset', { offset: 3 }), 'join', 'rebalance', cmd('poll', { epoch: 3 }));
    expect(steps[5].state).toMatchObject({ groups: [{ phase: 'empty', members: [], partitions: [{}, { committed: 3 }, {}] }] });
    expect(steps[9].observation).toContain('offsets 1 through 1');
    expect(steps[14].observation).toContain('No records');
    expect(() => groups(...drained, cmd('reset-offset', { offset: 4 }))).toThrow(/log end/);
    expect(() => groups('join', 'reset-offset')).toThrow(/Remove all group members/);
  });

  it('rejects revoked, stale and unowned worker operations plus skipped and regressing commits', () => {
    const prepared = ['append', 'join', 'rebalance'];
    const joining = [...prepared, cmd('join', { member: 'worker-b' })];
    expect(() => groups(...prepared, 'commit')).toThrow(/read position/);
    expect(() => groups(...prepared, 'poll', 'commit', cmd('commit', { offset: 0 }))).toThrow(/last committed/);
    expect(() => groups(...joining, 'poll')).toThrow(/current stable assignment epoch/);
    for (const operation of ['poll', 'commit', 'heartbeat']) {
      expect(() => groups(...joining, 'rebalance', cmd(operation))).toThrow(/current stable assignment epoch/);
    }
    for (const operation of ['poll', 'commit']) {
      expect(() => groups(...joining, 'rebalance', cmd(operation, { epoch: 2 }))).toThrow(/assigned member/);
    }
    expect(() => groups(...prepared, cmd('heartbeat', { member: 'outsider' }))).toThrow(/member of this group/);
    expect(() => groups(...prepared, 'rebalance')).toThrow(/membership changes/);
  });

  it('validates member identity and bounds group, membership and log state', () => {
    expect(() => groups('poll')).toThrow(/Join this group/);
    expect(() => groups('join', 'join')).toThrow(/already belongs/);
    expect(() => groups('join', cmd('leave', { member: 'absent' }))).toThrow(/member of this group/);
    expect(() => groups(...Array.from({ length: 7 }, (_, i) => cmd('join', { member: `m${i}` })))).toThrow(/six active/);
    expect(() => groups(...Array.from({ length: 5 }, (_, i) => cmd('join', { group: `g${i}` })))).toThrow(/four groups/);
    expect(() => groups(...Array.from({ length: 21 }, () => cmd('append', { count: 100 })))).toThrow(/2000 records/);
    expect(() => groups(cmd('append', { partition: 3 }))).toThrow(/integer between/);
  });
});
