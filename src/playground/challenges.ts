import { reject, replay, type Command, type Lab } from './model.js';

/** `state` is whatever the simulator returned, so goals read it loosely. */
type State = any;
interface Step { action: string; args: Record<string, string | number>; state: State }
export interface Challenge {
  title: string;
  goal: string;
  /** Commands that set up the problem. They do not count toward the step limit. */
  start: Command[];
  maxSteps: number;
  hints: string[];
  /** `own` holds only the learner's steps. */
  solved: (state: State, own: Step[]) => unknown;
}

const cmd = (action: string, args?: Command['args']): Command => args ? { action, args } : { action };
const named = (list: State[], name: string) => list.find(item => (item.name ?? item.id ?? item.key) === name);

/** One challenge per simulator, by simulator ID. */
export const challenges: Record<string, Challenge> = {
  'work-queue': {
    title: 'Lose no job although the worker crashes',
    goal: 'The worker that leased invoice-7 crashed and will never answer. Finish both jobs without using its receipt.',
    start: [cmd('enqueue', { job: 'invoice-7', priority: 5 }), cmd('enqueue', { job: 'invoice-8' }), cmd('lease')],
    maxSteps: 6, hints: ['A lease ends by itself when its time runs out.', 'A new lease has a new receipt. Use that one to acknowledge the job.'],
    solved: s => s.jobs.length === 2 && s.jobs.every((job: State) => job.status === 'done') && named(s.jobs, 'invoice-7').attempts >= 2,
  },
  'partitioned-log': {
    title: 'Resume after a consumer crash',
    goal: 'The analytics group read three records and crashed before it saved its position. Process all three and save the position.',
    start: [cmd('append', { value: 'created' }), cmd('append', { value: 'paid' }), cmd('append', { value: 'shipped' }), cmd('create-group'), cmd('poll', { limit: 3 }), cmd('restart')],
    maxSteps: 3, hints: ['After a restart, a group continues from its committed offset.', 'Poll all three records again before you commit.'],
    solved: s => s.groups[0].cursors[0].committed === 3,
  },
  'workflow-dag': {
    title: 'Repair a failed step',
    goal: 'The extract task failed, so load is waiting. Finish both tasks successfully, without skipping any.',
    start: [cmd('register'), cmd('register', { task: 'load' }), cmd('depend'), cmd('dispatch'), cmd('fail')],
    maxSteps: 6, hints: ['A failed task can run again.', 'Dispatch once for each task, because load must wait for extract.'],
    solved: s => ['extract', 'load'].every(id => named(s.tasks, id).status === 'succeeded'),
  },
  'event-windows': {
    title: 'Do not wait for a silent source',
    goal: 'The west source sends nothing, so no window can close. Publish the final result for sensor-a without finishing the stream.',
    start: [cmd('ingest'), cmd('ingest', { event: 'reading-2', value: 4 }), cmd('watermark', { source: 'east', time: 12 })],
    maxSteps: 3, hints: ['The overall watermark is the lowest one among the active sources.', 'Mark west as idle.'],
    solved: s => !s.finished && s.panes.some((pane: State) => pane.key === 'sensor-a' && pane.start === 0 && pane.phase === 'final' && pane.sum === 11),
  },
  'ledger-transactions': {
    title: 'Correct a mistake without starting over',
    goal: 'Move 300 cents from stock to reserve. The open transaction took 900 by mistake. Commit the right amounts in this same transaction.',
    start: [cmd('begin'), cmd('insert', { account: 'reserve', cents: 300 }), cmd('savepoint'), cmd('adjust', { delta: -900 })],
    maxSteps: 3, hints: ['A savepoint undoes part of a transaction.', 'Roll back to before-edit, and then adjust stock by -300.'],
    solved: (s, own) => !s.pending && named(s.committed, 'stock')?.cents === 700 && named(s.committed, 'reserve')?.cents === 300
      && !own.some(step => ['begin', 'rollback'].includes(step.action)),
  },
  'index-planner': {
    title: 'Stop scanning the whole table',
    goal: 'The query for region west reads all eight rows. Make it use an index.',
    start: [cmd('execute')],
    maxSteps: 5, hints: ['A new index is not usable until every row has been added to it.', 'The planner needs statistics to know that west is rare.'],
    solved: (s, own) => own.some(step => step.action === 'execute' && step.args.column === 'region' && step.args.value === 'west'
      && step.state.lastExecution.method === 'index lookup' && step.state.lastExecution.ids.join() === '7'),
  },
  'schema-rollout': {
    title: 'Retire a column that is still in use',
    goal: 'The new column exists, but the application writes only the old one. Finish the migration without losing an amount.',
    start: [cmd('expand'), cmd('insert')],
    maxSteps: 8, hints: ['Write both columns before you copy old rows, or new rows will be missed.', 'Then: backfill, validate, switch reads, enforce, contract.'],
    solved: s => s.phase === 'contracted' && s.rows.length === 4 && s.rows.map((row: State) => row.amountMinor).join() === '125,400,250,700',
  },
  'versioned-bucket': {
    title: 'Recover a deleted file',
    goal: 'Someone deleted report.csv. Make it readable again, and keep the full version history.',
    start: [cmd('put'), cmd('put', { contents: 'order,total,tax' }), cmd('delete')],
    maxSteps: 3, hints: ['Deleting adds a marker. The older versions are still there.', 'Restore version 2, and then read the file.'],
    solved: s => s.lastRead?.contents === 'order,total,tax' && s.versions.length >= 4 && s.versions.some((version: State) => version.contents === null),
  },
  'staged-deployment': {
    title: 'Withdraw a bad canary',
    goal: 'The canary returns errors. Send everyone back to v1, and prove it with the user in bucket 5.',
    start: [cmd('stage'), cmd('probe'), cmd('start-canary'), cmd('route')],
    maxSteps: 2, hints: ['Pausing stops the rollout but keeps the canary users on v2.', 'After you withdraw it, route bucket 5 again.'],
    solved: s => s.stable === 'v1' && !s.candidate && s.lastRequest?.bucket === 5 && s.lastRequest.version === 'v1',
  },
  'incident-command': {
    title: 'Run two tasks to resolution',
    goal: 'Resolve the incident. Two different people must each finish a task on the way.',
    start: [cmd('declare'), cmd('assign-lead')],
    maxSteps: 8, hints: ['Set the severity and the impact before you hand out work.', 'An incident can be resolved only after its tasks are done and a mitigation is in place.'],
    solved: s => ['resolved', 'reviewed'].includes(s.incident?.phase) && new Set(s.incident.tasks.filter((task: State) => task.done).map((task: State) => task.owner)).size >= 2,
  },
  'flag-release': {
    title: 'Exclude one customer from a beta',
    goal: 'The feature breaks for user-42 only. Turn it off for them, keep it on for the rest of the beta group, and check both.',
    start: [cmd('create'), cmd('cohort-rule'), cmd('activate'), cmd('evaluate')],
    maxSteps: 3, hints: ['A rule for one subject wins over a rule for a group.', 'Evaluate user-42, and then another beta user.'],
    solved: (s, own) => {
      const results = own.filter(step => step.action === 'evaluate').map(step => step.state.lastDecision);
      return s.flag.phase === 'live' && results.some(r => r.subject === 'user-42' && !r.enabled) && results.some(r => r.subject !== 'user-42' && r.cohort === 'beta' && r.enabled);
    },
  },
  'service-discovery': {
    title: 'Take an instance out of service',
    goal: 'Prepare api-a for maintenance. Reach tick 4 with both instances still registered, and route a request from the east to api-b.',
    start: [cmd('register'), cmd('probe'), cmd('register', { id: 'api-b', zone: 'west' }), cmd('probe', { id: 'api-b' }), cmd('advance', { ticks: 2 })],
    maxSteps: 5, hints: ['Registrations expire at tick 3 unless the instance sends a heartbeat.', 'A draining instance stays registered but gets no new requests.'],
    solved: s => s.clock >= 4 && s.endpoints.length === 2 && named(s.endpoints, 'api-a').draining && s.lastRoute?.requestedZone === 'east' && s.lastRoute.endpoint === 'api-b',
  },
  'point-in-time-recovery': {
    title: 'Undo an accidental delete',
    goal: 'Someone deleted invoice-7 after it was paid. Open a copy of the database from just before the delete.',
    start: [cmd('put-row'), cmd('base-backup'), cmd('put-row', { value: 'paid' }), cmd('delete-row'), cmd('archive-wal')],
    maxSteps: 4, hints: ['The delete is change 3, so change 2 is the last good one.', 'Prepare the restore, replay the archive, and then open the copy.'],
    solved: s => s.copy?.status?.startsWith('open') && named(s.copy.rows, 'invoice-7')?.value === 'paid',
  },
  'slotted-page': {
    title: 'Make room for a long row',
    goal: 'Store a value of at least 40 characters, and keep the two remaining rows.',
    start: ['a', 'b', 'c'].map(letter => cmd('insert', { value: letter.repeat(30) })).concat(cmd('delete', { slot: 2 })),
    maxSteps: 2, hints: ['Deleting a row leaves a hole between the others.', 'Compact the page to join the free space.'],
    solved: s => { const values = s.slots.map((slot: State) => slot?.value ?? ''); return values.includes('a'.repeat(30)) && values.includes('c'.repeat(30)) && values.some((value: string) => value.length >= 40); },
  },
  'http-cache': {
    title: 'Survive an outage, then catch up',
    goal: 'The cached page is out of date and the origin is down. Answer one request during the outage, and then show the new page.',
    start: [cmd('get'), cmd('publish'), cmd('advance', { seconds: 12 }), cmd('availability')],
    maxSteps: 3, hints: ['The policy allows a stale copy for a few seconds when the origin fails.', 'Bring the origin back before the second request.'],
    solved: (s, own) => own.some(step => !step.state.online && step.state.lastResponse?.status === 200 && step.state.lastResponse.body === 'In stock' && step.action === 'get')
      && s.online && s.lastResponse?.status === 200 && s.lastResponse.body === 'Sold out',
  },
  'connection-pool': {
    title: 'Shut down without failing anyone',
    goal: 'Both connections are busy and report is waiting. Close the pool, but serve report first.',
    start: [cmd('acquire'), cmd('acquire', { client: 'ledger' }), cmd('acquire', { client: 'report' })],
    maxSteps: 4, hints: ['Draining refuses new work, so serve the waiting client before you start.', 'The pool closes when the last connection is returned.'],
    solved: (s, own) => s.phase === 'closed' && s.timedOut === 0 && own.some(step => step.action === 'release' && step.args.client === 'report') && !own.some(step => step.action === 'cancel'),
  },
  'cluster-scheduler': {
    title: 'Empty a node for maintenance',
    goal: 'Take worker-a out of service. The nightly job must end up running on another node.',
    start: [cmd('submit'), cmd('schedule')],
    maxSteps: 3, hints: ['There is nowhere else to run yet. Add a node first.', 'Draining moves the job back to the queue, so schedule it again.'],
    solved: s => !named(s.nodes, 'worker-a').accepting && named(s.jobs, 'nightly').phase === 'running' && named(s.jobs, 'nightly').node !== 'worker-a',
  },
  'alert-evaluator': {
    title: 'One page for one problem',
    goal: 'Latency is high and the alert is firing. Page the platform team exactly once, and then show that the alert clears.',
    start: [cmd('record'), cmd('evaluate'), cmd('record'), cmd('evaluate')],
    maxSteps: 4, hints: ['The alert would go to the wrong receiver. Change the delivery policy first.', 'Record a healthy sample, and then evaluate again.'],
    solved: s => s.deliveries.length === 1 && s.deliveries[0].receiver === 'platform-on-call' && s.lastEvaluation?.status === 'inactive',
  },
  'lsm-tree': {
    title: 'Erase a deleted key from disk',
    goal: 'apple was deleted, but its old value is still stored. Leave one run on disk that holds only pear.',
    start: [cmd('put'), cmd('freeze'), cmd('flush'), cmd('delete'), cmd('freeze'), cmd('flush'), cmd('put', { key: 'pear', value: 'green' }), cmd('freeze'), cmd('flush')],
    maxSteps: 2, hints: ['A deletion marker must stay until no older run can hold the key.', 'Merge all three runs at once.'],
    solved: s => s.runs.length === 1 && s.runs[0].entries.length === 1 && s.runs[0].entries[0].key === 'pear',
  },
  'buffer-pool': {
    title: 'Evict a page without losing its change',
    goal: 'orders was changed in memory only. Remove it from memory, and keep the value paid on disk.',
    start: [cmd('allocate'), cmd('pin'), cmd('write')],
    maxSteps: 3, hints: ['A pinned page cannot be evicted.', 'A changed page must reach the disk before it leaves memory.'],
    solved: s => named(s.disk.map((page: State) => ({ ...page, name: page.page })), 'orders')?.value === 'paid' && !s.frames.some((frame: State) => frame.page === 'orders'),
  },
  'transactional-outbox': {
    title: 'Deliver twice, count once',
    goal: 'The relay crashed after it published the credit but before it recorded that. Finish the delivery, so that the store is credited exactly 7 units.',
    start: [cmd('begin'), cmd('stage'), cmd('commit'), cmd('claim'), cmd('publish'), cmd('crash')],
    maxSteps: 5, hints: ['The outbox row still looks unsent, so the relay must publish it again.', 'The consumer remembers the events it has seen. Let it read both copies.'],
    solved: s => s.rows.every((row: State) => row.sent) && s.consumer.next === s.broker.length && s.consumer.balances.find((b: State) => b.account === 'store')?.units === 7,
  },
  'consumer-group': {
    title: 'Take over from a dead consumer',
    goal: 'worker-a read three records and stopped. Let worker-b process them and commit offset 3, with worker-a out of the group.',
    start: [cmd('append'), cmd('join'), cmd('rebalance'), cmd('poll')],
    maxSteps: 5, hints: ['A member that sends no heartbeat is removed when its deadline passes.', 'After a rebalance, use the new epoch.'],
    solved: s => { const [group] = s.groups; return group.partitions[1].committed === 3 && group.partitions[1].owner === 'worker-b' && !named(group.members, 'worker-a'); },
  },
  'buddy-allocator': {
    title: 'Find 32 KiB in a fragmented heap',
    goal: 'Half of the memory is free, but in separate blocks. Allocate 32 KiB, and keep the two existing allocations.',
    start: ['a', 'b', 'c', 'd'].map(name => cmd('allocate', { name, kib: 16 })).concat(cmd('release', { name: 'a' }), cmd('release', { name: 'c' })),
    maxSteps: 2, hints: ['Only neighboring blocks of the same pair can merge.', 'Move the allocations together first.'],
    solved: s => s.allocations.some((block: State) => block.requested === 32) && ['b', 'd'].every(name => named(s.allocations, name)),
  },
  'disk-elevator': {
    title: 'Save the disk arm some work',
    goal: 'Serve all three requests with at most 130 cylinders of travel. In arrival order they would take 215.',
    start: [cmd('set-policy', { policy: 'FIFO' }), cmd('enqueue', { id: 'far', cylinder: 150 }), cmd('enqueue', { id: 'near', cylinder: 40 }), cmd('enqueue', { id: 'nearest', cylinder: 45 })],
    maxSteps: 2, hints: ['The arm is at cylinder 50. Which side has requests close by?', 'Serve the two low cylinders before the high one.'],
    solved: s => s.completed === 3 && s.queue.length === 0 && s.totalTravel <= 130,
  },
  'circuit-breaker': {
    title: 'Close the circuit the honest way',
    goal: 'Two failures opened the circuit. The dependency works again. Close the circuit with a successful probe, not by hand.',
    start: [cmd('start'), cmd('fail'), cmd('start'), cmd('fail', { id: 2 })],
    maxSteps: 3, hints: ['Nothing is sent until the cooldown ends.', 'The probe is request 3.'],
    solved: (s, own) => s.phase === 'closed' && s.succeeded >= 1 && !own.some(step => step.action === 'reset'),
  },
  'replicated-log': {
    title: 'Replace a leader without losing its commit',
    goal: 'n1 committed "paid" and crashed. Elect a new leader and commit a second entry, with n1 still down.',
    start: [cmd('time-out'), cmd('deliver'), cmd('vote', { node: 'n2' }), cmd('deliver', { message: 3 }), cmd('propose'), cmd('deliver', { message: 4 }), cmd('deliver', { message: 6 }), cmd('crash')],
    maxSteps: 12, hints: ['Only n2 stores "paid", so n3 cannot win against it.', 'n2 votes for itself. It needs the vote of n3, and later one stored copy there.', 'n3 lacks the first entry. Deliver its refusal, and n2 sends both entries.'],
    solved: s => s.committed.length >= 2 && s.committed[0].value === 'paid' && !named(s.nodes, 'n1').up,
  },
  'api-gateway': {
    title: 'Keep retries from tripping the breaker',
    goal: 'The upstream is failing. Serve three client requests, one after another, without opening the circuit. Then repair the upstream and get a 200.',
    start: [cmd('upstream-health')],
    maxSteps: 6, hints: ['With two retries, one client request makes three upstream calls.', 'Three failures in a row open the circuit. Change the retry limit, the breaker, or both.'],
    solved: (s, own) => {
      const failed = own.filter(step => step.action === 'send' && !step.state.upstream.healthy);
      return failed.reduce((sum, step) => sum + Number(step.args.count), 0) >= 3 && !own.some(step => step.state.circuit.phase === 'open') && s.responses.at(-1)?.status === 200;
    },
  },
};

/** What the browser may see. It never includes the check itself. */
export function publicChallenge(id: string) {
  const challenge = challenges[id];
  if (!challenge) return null;
  const { solved, ...visible } = challenge;
  return visible;
}

export function checkChallenge(lab: Lab, commands: unknown) {
  const challenge = challenges[lab.id];
  const { steps, state } = replay(lab, commands);
  const setup = replay(lab, challenge.start).steps;
  const same = steps.length >= setup.length && setup.every(({ action, args }, i) => action === steps[i].action && JSON.stringify(args) === JSON.stringify(steps[i].args));
  if (!same) reject('This timeline does not begin with the challenge setup. Start the challenge again.');
  const own = steps.slice(setup.length) as Step[];
  const reached = Boolean(challenge.solved(state, own));
  return { solved: reached && own.length <= challenge.maxSteps, reached, steps: own.length, maxSteps: challenge.maxSteps };
}
