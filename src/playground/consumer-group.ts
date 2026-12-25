import { action, defineLab, intField, reject, textField, rule } from './model.js';

interface Member { id: string; deadline: number }
interface Assignment { owner: string | null; position: number; committed: number }
interface Group {
  name: string;
  epoch: number;
  phase: 'empty' | 'rebalancing' | 'stable';
  members: Member[];
  partitions: Assignment[];
}
interface Coordinator { now: number; logEnd: number[]; groups: Group[] }

const SESSION_TICKS = 5;
const MAX_OFFSET = 2000;
const op = action<Coordinator>;
const groupField = textField('group', 'Group name', 'billing');
const memberField = textField('member', 'Member ID', 'worker-a');
const epochField = intField('epoch', 'Assignment epoch', 1, 1, 60);
const partitionField = intField('partition', 'Partition index', 1, 0, 2);
const offsetField = intField('offset', 'Next offset', 1, 0, MAX_OFFSET);

function groupNamed(s: Coordinator, name: string) {
  return s.groups.find(group => group.name === name) ?? reject('Join this group with a member first.');
}

function revoke(group: Group) {
  group.phase = group.members.length ? 'rebalancing' : 'empty';
  for (const partition of group.partitions) {
    partition.owner = null;
    partition.position = partition.committed;
  }
}

function activeMember(group: Group, id: string, epoch: number) {
  if (group.phase !== 'stable' || group.epoch !== epoch) reject('Use the current stable assignment epoch.');
  return group.members.find(member => member.id === id) ?? reject('Choose a member of this group.');
}

function assigned(group: Group, id: string, epoch: number, index: number) {
  activeMember(group, id, epoch);
  const partition = group.partitions[index];
  if (partition.owner !== id) reject('Only the assigned member may use this partition.');
  return partition;
}

export const consumerGroup = defineLab<Coordinator>({
  id: 'consumer-group', title: 'Consumer group coordination', area: 'Message delivery',
  description: 'Coordinate independent groups on one three-partition topic. Membership changes revoke all assignments in the affected group. Follow uncommitted reads through a new assignment epoch.',
  initial: () => ({ now: 0, logEnd: [0, 0, 0], groups: [] }),
  invariants: [
    rule('A partition belongs to at most one current member', s => s.groups.every(group =>
      group.partitions.every(partition => partition.owner === null || group.members.some(member => member.id === partition.owner)))),
    rule('A commit never passes the read position or the end of the log', s => s.groups.every(group =>
      group.partitions.every((partition, i) => partition.committed <= partition.position && partition.position <= s.logEnd[i]))),
    rule('A group epoch never goes back', (s, before) => before.groups.every(old => (s.groups.find(g => g.name === old.name)?.epoch ?? -1) >= old.epoch)),
  ],
  actions: [
    op('append', 'Append a record batch', 'Advance one partition’s log end by the batch size. Every group can read the same offsets.', [
      partitionField, intField('count', 'Record count', 3, 1, 100),
    ], (s, a) => {
      const index = Number(a.partition);
      const first = s.logEnd[index];
      const end = first + Number(a.count);
      if (end > MAX_OFFSET) reject(`A partition holds at most ${MAX_OFFSET} records in this lab.`);
      s.logEnd[index] = end;
      return `Appended offsets ${first} through ${end - 1} to partition ${index}.`;
    }),
    op('join', 'Join a group', 'Register a member with a five-tick session and revoke the group’s assignments until it rebalances.', [groupField, memberField], (s, a) => {
      let group = s.groups.find(g => g.name === a.group);
      if (!group) {
        if (s.groups.length >= 4) reject('This lab retains offsets for up to four groups.');
        group = { name: String(a.group), epoch: 0, phase: 'empty', members: [],
          partitions: s.logEnd.map(() => ({ owner: null, position: 0, committed: 0 })) };
        s.groups.push(group);
      }
      if (group.members.some(member => member.id === a.member)) reject('This member already belongs to this group.');
      if (group.members.length >= 6) reject('A group supports up to six active members.');
      group.members.push({ id: String(a.member), deadline: s.now + SESSION_TICKS });
      revoke(group);
      return `${a.member} joined ${group.name}. Rebalance to assign its partitions.`;
    }),
    op('leave', 'Remove a departing member', 'Process a membership departure. Revoke the old assignments and preserve the group’s committed offsets.', [groupField, memberField], (s, a) => {
      const group = groupNamed(s, String(a.group));
      const index = group.members.findIndex(member => member.id === a.member);
      if (index < 0) reject('Choose a member of this group.');
      group.members.splice(index, 1);
      revoke(group);
      return `${a.member} left ${group.name}. The group is ${group.phase}.`;
    }),
    op('rebalance', 'Assign a new epoch', 'Sort current member IDs by code unit and assign partitions round-robin. Resume every partition at its committed next offset.', [groupField], (s, a) => {
      const group = groupNamed(s, String(a.group));
      if (group.phase !== 'rebalancing') reject('Rebalance a nonempty group after its membership changes.');
      const ids = group.members.map(member => member.id).sort();
      group.epoch++;
      group.phase = 'stable';
      group.partitions.forEach((partition, index) => { partition.owner = ids[index % ids.length]; });
      return `Assigned three partitions across ${ids.length} members of ${group.name} in epoch ${group.epoch}.`;
    }),
    op('poll', 'Poll an assigned partition', 'Read up to the batch limit as the owner in the supplied epoch. Advance the local position while keeping the durable commit.', [
      groupField, memberField, epochField, partitionField, intField('limit', 'Maximum records', 3, 1, 100),
    ], (s, a) => {
      const index = Number(a.partition);
      const partition = assigned(groupNamed(s, String(a.group)), String(a.member), Number(a.epoch), index);
      const first = partition.position;
      partition.position = Math.min(first + Number(a.limit), s.logEnd[index]);
      if (first === partition.position) return `No records available on partition ${index} at offset ${first}.`;
      return `${a.member} read offsets ${first} through ${partition.position - 1} on partition ${index}. Committed next offset is ${partition.committed}.`;
    }),
    op('commit', 'Commit a processed offset', 'Persist the next offset after processed records. It may advance as far as the owner’s local position in the current epoch.', [
      groupField, memberField, epochField, partitionField, offsetField,
    ], (s, a) => {
      const partition = assigned(groupNamed(s, String(a.group)), String(a.member), Number(a.epoch), Number(a.partition));
      const offset = Number(a.offset);
      if (offset < partition.committed || offset > partition.position) reject('Commit between the last committed offset and this owner’s read position.');
      partition.committed = offset;
      return `${a.group} will resume partition ${a.partition} at offset ${offset}.`;
    }),
    op('heartbeat', 'Renew a member session', 'A current-epoch heartbeat extends this member’s session to five ticks from now.', [groupField, memberField, epochField], (s, a) => {
      const member = activeMember(groupNamed(s, String(a.group)), String(a.member), Number(a.epoch));
      member.deadline = s.now + SESSION_TICKS;
      return `${member.id} must renew again before tick ${member.deadline}.`;
    }),
    op('advance', 'Expire missed heartbeats', 'Advance the coordinator clock. Revoke assignments only for groups losing members at or before this tick.', [
      intField('ticks', 'Elapsed ticks', 5, 1, 100),
    ], (s, a) => {
      s.now += Number(a.ticks);
      let expired = 0;
      for (const group of s.groups) {
        const survivors = group.members.filter(member => member.deadline > s.now);
        if (survivors.length === group.members.length) continue;
        expired += group.members.length - survivors.length;
        group.members = survivors;
        revoke(group);
      }
      return `Reached tick ${s.now}. Expired ${expired} member sessions.`;
    }),
    op('reset-offset', 'Reset an inactive group offset', 'While the group has no members, choose a new next offset from zero through the partition’s log end for its next assignment.', [
      groupField, partitionField, offsetField,
    ], (s, a) => {
      const group = groupNamed(s, String(a.group));
      if (group.members.length) reject('Remove all group members before resetting offsets.');
      const index = Number(a.partition);
      const offset = Number(a.offset);
      if (offset > s.logEnd[index]) reject('Choose an offset at or before the partition’s log end.');
      group.partitions[index].committed = offset;
      group.partitions[index].position = offset;
      return `Reset ${group.name} partition ${index} to next offset ${offset}.`;
    }),
  ],
  example: [
    { action: 'append' }, { action: 'join' }, { action: 'rebalance' }, { action: 'poll' }, { action: 'commit' },
    { action: 'join', args: { member: 'worker-b' } }, { action: 'rebalance' },
    { action: 'poll', args: { member: 'worker-b', epoch: 2 } },
    { action: 'commit', args: { member: 'worker-b', epoch: 2, offset: 3 } },
  ],
});
