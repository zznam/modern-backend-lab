import { action, choiceField, defineLab, intField, reject, textField, rule } from './model.js';
import type { Lab } from './model.js';

// A receipt is monotonic even across redrives, so stale acknowledgements cannot finish a new lease.
type JobStatus = 'ready' | 'delayed' | 'leased' | 'done' | 'dead' | 'cancelled';
interface Job {
  id: string; priority: number; status: JobStatus; attempts: number; receipt: number;
  availableAt: number; leaseUntil: number | null;
}
interface Queue { clock: number; jobs: Job[] }
const queueAction = action<Queue>;
const jobField = textField('job', 'Job ID', 'invoice-7');
const receiptField = intField('receipt', 'Delivery receipt', 1, 1, 60);
function jobById(queue: Queue, id: string): Job {
  return queue.jobs.find(job => job.id === id) ?? reject('Enqueue that job first.');
}
function leased(queue: Queue, id: string, receipt: number): Job {
  const job = jobById(queue, id);
  if (job.status !== 'leased' || job.receipt !== receipt) reject('Use the receipt of the current live lease.');
  return job;
}
function returnToQueue(job: Job, time: number, delay: number) {
  job.status = job.attempts >= 3 ? 'dead' : delay > 0 ? 'delayed' : 'ready';
  job.availableAt = time + delay;
  job.leaseUntil = null;
}
const queueLab = defineLab<Queue>({
  id: 'work-queue', title: 'Leased work queue', area: 'Messaging & workflows',
  description: 'Dispatch jobs by priority, recover expired leases, and inspect dead letters under a manual clock.',
  initial: () => ({ clock: 0, jobs: [] }),
  invariants: [
    rule('Only a leased job has a lease deadline', s => s.jobs.every(job => (job.status === 'leased') === (job.leaseUntil !== null))),
    rule('A job is delivered at most three times before it is redriven', s => s.jobs.every(job => job.attempts <= 3)),
  ],
  actions: [
    queueAction('enqueue', 'Enqueue a job', 'Add a unique job to the ready queue. Larger priorities dispatch first.', [
      jobField, intField('priority', 'Priority', 1, 0, 9),
    ], (s, a) => {
      const id = String(a.job);
      if (s.jobs.some(job => job.id === id)) reject('Choose a new job ID.');
      s.jobs.push({ id, priority: Number(a.priority), status: 'ready', attempts: 0, receipt: 0, availableAt: s.clock, leaseUntil: null });
      return `Queued ${id} at time ${s.clock}.`;
    }),
    queueAction('lease', 'Lease the next job', 'Reserve the highest-priority ready job. Insertion order breaks ties.', [
      intField('ttl', 'Lease duration in ticks', 3, 1, 100),
    ], (s, a) => {
      const job = s.jobs.filter(j => j.status === 'ready').sort((x, y) => y.priority - x.priority)[0];
      if (!job) reject('Enqueue a job or advance time until a job is ready.');
      job.status = 'leased';
      job.attempts++;
      job.receipt++;
      job.leaseUntil = s.clock + Number(a.ttl);
      return `Leased ${job.id} with receipt ${job.receipt} until tick ${job.leaseUntil}.`;
    }),
    queueAction('ack', 'Acknowledge delivery', 'Finish the job using its current delivery receipt.', [jobField, receiptField], (s, a) => {
      const job = leased(s, String(a.job), Number(a.receipt));
      job.status = 'done';
      job.leaseUntil = null;
      return `Completed ${job.id}.`;
    }),
    queueAction('retry', 'Schedule a retry', 'Release the current lease with a delay. The third failed delivery becomes a dead letter.', [
      jobField, receiptField, intField('delay', 'Delay in ticks', 2, 0, 100),
    ], (s, a) => {
      const job = leased(s, String(a.job), Number(a.receipt));
      returnToQueue(job, s.clock, Number(a.delay));
      return `${job.id} is ${job.status} after attempt ${job.attempts}.`;
    }),
    queueAction('extend', 'Extend a lease', 'Add time to an active lease before its deadline.', [
      jobField, receiptField, intField('extra', 'Additional ticks', 2, 1, 100),
    ], (s, a) => {
      const job = leased(s, String(a.job), Number(a.receipt));
      job.leaseUntil = job.leaseUntil! + Number(a.extra);
      return `Extended ${job.id} through tick ${job.leaseUntil}.`;
    }),
    queueAction('tick', 'Advance queue time', 'Expire overdue leases and release scheduled retries.', [
      intField('ticks', 'Ticks to advance', 2, 1, 100),
    ], (s, a) => {
      s.clock += Number(a.ticks);
      let changed = 0;
      for (const job of s.jobs) {
        if (job.status === 'leased' && job.leaseUntil! <= s.clock) { returnToQueue(job, s.clock, 0); changed++; }
        else if (job.status === 'delayed' && job.availableAt <= s.clock) { job.status = 'ready'; changed++; }
      }
      return `Clock reached ${s.clock}. Changed delivery state for ${changed} jobs.`;
    }),
    queueAction('dead-letter', 'Quarantine a job', 'Remove a leased job from delivery after a permanent processing failure.', [jobField, receiptField], (s, a) => {
      const job = leased(s, String(a.job), Number(a.receipt));
      job.status = 'dead';
      job.leaseUntil = null;
      return `Moved ${job.id} to dead letters.`;
    }),
    queueAction('redrive', 'Redrive a dead letter', 'Give a quarantined job a fresh three-attempt budget.', [jobField], (s, a) => {
      const job = jobById(s, String(a.job));
      if (job.status !== 'dead') reject('Only dead letters can be redriven.');
      job.attempts = 0;
      returnToQueue(job, s.clock, 0);
      return `Redrove ${job.id} into the ready queue.`;
    }),
    queueAction('cancel', 'Cancel waiting work', 'Withdraw a ready job or a scheduled retry before dispatch.', [jobField], (s, a) => {
      const job = jobById(s, String(a.job));
      if (job.status !== 'ready' && job.status !== 'delayed') reject('Cancel a ready or delayed job.');
      job.status = 'cancelled';
      return `Cancelled ${job.id}.`;
    }),
  ],
  example: [{ action: 'enqueue' }, { action: 'lease' }, { action: 'retry' }, { action: 'tick' }, { action: 'lease' }, { action: 'ack', args: { receipt: 2 } }],
});

interface LogRecord { offset: number; key: string; value: string }
interface Partition { floor: number; next: number; records: LogRecord[] }
interface Cursor { position: number; committed: number }
interface ConsumerGroup { name: string; cursors: Cursor[] }
interface EventLog { partitions: Partition[]; groups: ConsumerGroup[] }
const logAction = action<EventLog>;
const partField = intField('partition', 'Partition index', 0, 0, 7);
const groupField = textField('group', 'Consumer group', 'analytics');
const offsetField = intField('offset', 'Offset', 0, 0, 60);
const emptyPartition = (): Partition => ({ floor: 0, next: 0, records: [] });
function partitionAt(log: EventLog, index: number): Partition {
  return log.partitions[index] ?? reject('Add that partition first.');
}
function groupByName(log: EventLog, name: string): ConsumerGroup {
  return log.groups.find(group => group.name === name) ?? reject('Create that consumer group first.');
}
function cursorAt(log: EventLog, name: string, index: number): Cursor {
  partitionAt(log, index);
  return groupByName(log, name).cursors[index];
}
const logLab = defineLab<EventLog>({
  id: 'partitioned-log', title: 'Partitioned event log', area: 'Messaging & workflows',
  description: 'Publish keyed records and track how independent consumer positions survive restarts, compaction, and retention.',
  initial: () => ({ partitions: [emptyPartition()], groups: [] }),
  invariants: [
    rule('Offsets rise within a partition and stay inside its bounds', s => s.partitions.every(log =>
      log.records.every((record, i) => record.offset >= log.floor && record.offset < log.next && (!i || record.offset > log.records[i - 1].offset)))),
    rule('No group reads or commits past the end of a partition', s => s.groups.every(group =>
      group.cursors.every((cursor, i) => Math.max(cursor.position, cursor.committed) <= s.partitions[i].next))),
    rule('A stored record never changes', (s, before) => before.partitions.every((log, i) => log.records.every(old => {
      const kept = s.partitions[i].records.find(record => record.offset === old.offset);
      return !kept || (kept.key === old.key && kept.value === old.value);
    }))),
  ],
  actions: [
    logAction('append', 'Append a record', 'Publish a keyed record and allocate the next offset in its partition.', [
      partField, textField('key', 'Record key', 'customer-7'), textField('value', 'Record value', 'created'),
    ], (s, a) => {
      const p = partitionAt(s, Number(a.partition));
      const offset = p.next++;
      p.records.push({ offset, key: String(a.key), value: String(a.value) });
      return `Appended at partition ${a.partition}, offset ${offset}.`;
    }),
    logAction('add-partition', 'Add a partition', 'Create an empty ordered log and initialize its cursors in every existing group.', [], s => {
      if (s.partitions.length >= 8) reject('This log supports eight partitions.');
      const index = s.partitions.length;
      s.partitions.push(emptyPartition());
      s.groups.forEach(g => g.cursors.push({ position: 0, committed: 0 }));
      return `Added partition ${index}.`;
    }),
    logAction('create-group', 'Subscribe a group', 'Choose whether the group starts at retained history or the current end of each partition.', [
      groupField, choiceField('start', 'Start from', 'earliest', ['earliest', 'latest']),
    ], (s, a) => {
      if (s.groups.some(g => g.name === a.group)) reject('Choose a new consumer group.');
      s.groups.push({ name: String(a.group), cursors: s.partitions.map(p => {
        const start = a.start === 'earliest' ? p.floor : p.next;
        return { position: start, committed: start };
      }) });
      return `Subscribed ${a.group} from ${a.start}.`;
    }),
    logAction('poll', 'Poll a batch', 'Deliver retained records from the current position, skipping compacted offsets.', [
      groupField, partField, intField('limit', 'Batch limit', 2, 1, 20),
    ], (s, a) => {
      const p = partitionAt(s, Number(a.partition));
      const c = cursorAt(s, String(a.group), Number(a.partition));
      if (c.position < p.floor) reject(`Position expired. Seek to offset ${p.floor} or later.`);
      const batch = p.records.filter(r => r.offset >= c.position).slice(0, Number(a.limit));
      if (!batch.length) reject('The group has reached the end of this partition.');
      c.position = batch[batch.length - 1].offset + 1;
      return `Delivered offsets ${batch.map(r => r.offset).join(', ')} to ${a.group}.`;
    }),
    logAction('commit', 'Commit a position', 'Persist the next offset the group should consume after restart.', [groupField, partField], (s, a) => {
      const c = cursorAt(s, String(a.group), Number(a.partition));
      if (c.position === c.committed) reject('Poll or seek to a new position first.');
      c.committed = c.position;
      return `Committed offset ${c.committed} for ${a.group}.`;
    }),
    logAction('restart', 'Restart a consumer group', 'Discard uncommitted progress on every partition of this group.', [groupField], (s, a) => {
      const group = groupByName(s, String(a.group));
      if (!group.cursors.some(c => c.position !== c.committed)) reject('The group has no uncommitted progress.');
      group.cursors.forEach(c => { c.position = c.committed; });
      return `Recovered ${a.group} from its committed positions.`;
    }),
    logAction('seek', 'Seek to an offset', 'Move one partition cursor within its retained offset range.', [groupField, partField, offsetField], (s, a) => {
      const p = partitionAt(s, Number(a.partition));
      const c = cursorAt(s, String(a.group), Number(a.partition));
      const offset = Number(a.offset);
      if (offset < p.floor || offset > p.next) reject(`Seek between offsets ${p.floor} and ${p.next}.`);
      if (offset === c.position) reject('Choose a different offset.');
      c.position = offset;
      return `Positioned ${a.group} at offset ${offset}.`;
    }),
    logAction('trim', 'Expire a log prefix', 'Set the retention floor and discard earlier offsets, even when a group lags behind.', [partField, intField('offset', 'First retained offset', 1, 1, 60)], (s, a) => {
      const p = partitionAt(s, Number(a.partition));
      const floor = Number(a.offset);
      if (floor <= p.floor || floor > p.next) reject('Advance the floor within the allocated offset range.');
      p.floor = floor;
      p.records = p.records.filter(r => r.offset >= floor);
      return `Expired offsets before ${floor} in partition ${a.partition}.`;
    }),
    logAction('compact', 'Compact by record key', 'Retain the newest version of each key while preserving its original offset.', [partField], (s, a) => {
      const p = partitionAt(s, Number(a.partition));
      const latest = new Map(p.records.map(r => [r.key, r.offset]));
      const before = p.records.length;
      if (latest.size === before) reject('Append more than one version of a key first.');
      p.records = p.records.filter(r => latest.get(r.key) === r.offset);
      return `Removed ${before - p.records.length} superseded records.`;
    }),
  ],
  example: [{ action: 'append' }, { action: 'create-group' }, { action: 'poll' }, { action: 'restart' }, { action: 'poll' }, { action: 'commit' }],
});

type TaskStatus = 'waiting' | 'running' | 'succeeded' | 'failed' | 'skipped';
interface Task { id: string; optional: boolean; requires: string[]; status: TaskStatus; attempts: number }
interface Workflow { capacity: number; tasks: Task[] }
const workflowAction = action<Workflow>;
const taskField = textField('task', 'Task ID', 'extract');
function taskById(s: Workflow, id: string): Task {
  return s.tasks.find(t => t.id === id) ?? reject(`Register task ${id} first.`);
}
function prerequisitesMet(s: Workflow, task: Task): boolean {
  return task.requires.every(id => {
    const upstream = taskById(s, id);
    return upstream.status === 'succeeded' || upstream.status === 'skipped';
  });
}
function downstream(s: Workflow, root: string): Set<string> {
  const affected = new Set([root]);
  const queue = [root];
  for (let i = 0; i < queue.length; i++) {
    for (const t of s.tasks) {
      if (t.requires.includes(queue[i]) && !affected.has(t.id)) {
        affected.add(t.id);
        queue.push(t.id);
      }
    }
  }
  return affected;
}
function finishTask(s: Workflow, id: string, outcome: 'failed' | 'succeeded'): string {
  const task = taskById(s, id);
  if (task.status !== 'running') reject('Dispatch the task before reporting its outcome.');
  task.status = outcome;
  return `Task ${id} ${outcome} on attempt ${task.attempts}.`;
}
const workflowLab = defineLab<Workflow>({
  id: 'workflow-dag', title: 'Workflow scheduler', area: 'Messaging & workflows',
  description: 'Build a dependency graph, allocate worker slots, and recover failed or invalidated tasks.',
  initial: () => ({ capacity: 1, tasks: [] }),
  invariants: [
    rule('A task runs only after everything it requires has finished', s => s.tasks.every(task =>
      !['running', 'succeeded'].includes(task.status) || task.requires.every(id => ['succeeded', 'skipped'].includes(s.tasks.find(t => t.id === id)!.status)))),
    rule('No operation starts more tasks than there are workers', (s, before) => {
      const running = (state: typeof s) => state.tasks.filter(task => task.status === 'running').length;
      return running(s) <= Math.max(s.capacity, running(before));
    }),
  ],
  actions: [
    workflowAction('register', 'Register a task', 'Create an independent task and choose whether a scheduler may skip it.', [
      taskField, choiceField('kind', 'Task kind', 'required', ['required', 'optional']),
    ], (s, a) => {
      if (s.tasks.some(t => t.id === a.task)) reject('Choose a new task ID.');
      s.tasks.push({ id: String(a.task), optional: a.kind === 'optional', requires: [], status: 'waiting', attempts: 0 });
      return `Registered ${a.kind} task ${a.task}.`;
    }),
    workflowAction('depend', 'Add a dependency', 'Make a waiting task depend on an upstream task. The graph must remain acyclic.', [
      textField('task', 'Dependent task', 'load'), textField('upstream', 'Prerequisite', 'extract'),
    ], (s, a) => {
      const task = taskById(s, String(a.task));
      const prerequisite = taskById(s, String(a.upstream));
      if (task.status !== 'waiting' || task.attempts) reject('Declare dependencies before the task first starts.');
      if (task.requires.includes(prerequisite.id)) reject('The dependency already exists.');
      if (downstream(s, task.id).has(prerequisite.id)) reject('That dependency would create a cycle.');
      task.requires.push(prerequisite.id);
      return `${task.id} now waits for ${prerequisite.id}.`;
    }),
    workflowAction('dispatch', 'Dispatch ready tasks', 'Fill available worker slots with eligible tasks in registration order.', [], s => {
      const free = Math.max(0, s.capacity - s.tasks.filter(t => t.status === 'running').length);
      const ready = s.tasks.filter(t => t.status === 'waiting' && prerequisitesMet(s, t)).slice(0, free);
      if (!ready.length) reject('No eligible task has a free worker slot.');
      ready.forEach(t => { t.status = 'running'; t.attempts++; });
      return `Dispatched ${ready.map(t => t.id).join(', ')}.`;
    }),
    workflowAction('complete', 'Publish task success', 'Acknowledge completion and release a slot for downstream work.', [taskField],
      (s, a) => finishTask(s, String(a.task), 'succeeded')),
    workflowAction('fail', 'Report task failure', 'Release the failed attempt’s slot and leave dependents blocked.', [taskField],
      (s, a) => finishTask(s, String(a.task), 'failed')),
    workflowAction('retry', 'Retry a failed task', 'Return a failed task to the scheduler while preserving its attempt count.', [taskField], (s, a) => {
      const task = taskById(s, String(a.task));
      if (task.status !== 'failed') reject('Only a failed task can be retried.');
      task.status = 'waiting';
      return `Task ${task.id} is eligible for another attempt.`;
    }),
    workflowAction('skip', 'Skip optional work', 'Satisfy an optional pending or failed task once its prerequisites finish.', [taskField], (s, a) => {
      const task = taskById(s, String(a.task));
      if (!task.optional || !['waiting', 'failed'].includes(task.status)) reject('Select a waiting or failed optional task.');
      if (!prerequisitesMet(s, task)) reject('Complete the optional task’s prerequisites before skipping it.');
      task.status = 'skipped';
      return `Skipped ${task.id}. Dependents may proceed once their other prerequisites finish.`;
    }),
    workflowAction('invalidate', 'Invalidate a result', 'Reopen a finished task and its downstream results. Active work must finish first.', [taskField], (s, a) => {
      const task = taskById(s, String(a.task));
      if (task.status !== 'succeeded' && task.status !== 'skipped') reject('Invalidate a completed or skipped task.');
      const affected = downstream(s, task.id);
      if (s.tasks.some(t => affected.has(t.id) && t.status === 'running')) reject('Wait for running descendants to finish.');
      s.tasks.forEach(t => { if (affected.has(t.id)) t.status = 'waiting'; });
      return `Reopened the dependency subtree containing ${[...affected].join(', ')}.`;
    }),
    workflowAction('resize', 'Resize the worker pool', 'Set the maximum number of dispatched tasks. Running attempts keep their slots.', [
      intField('slots', 'Worker slots', 2, 1, 8),
    ], (s, a) => {
      if (s.capacity === a.slots) reject('Choose a different pool size.');
      s.capacity = Number(a.slots);
      return `Worker pool now has ${s.capacity} slots.`;
    }),
  ],
  example: [{ action: 'register' }, { action: 'register', args: { task: 'load' } }, { action: 'depend' }, { action: 'dispatch' },
    { action: 'complete' }, { action: 'dispatch' }, { action: 'complete', args: { task: 'load' } }],
});

interface Source { name: string; watermark: number; idle: boolean }
interface StreamEvent { id: string; key: string; time: number; value: number; status: 'applied' | 'late' | 'backfilled' | 'retracted' }
interface Pane {
  key: string; start: number; end: number; count: number; sum: number;
  phase: 'open' | 'closed' | 'final';
  publication: { revision: number; count: number; sum: number; reason: string } | null;
}
interface Windows {
  width: number; grace: number; watermark: number; finished: boolean;
  sources: Source[]; events: StreamEvent[]; panes: Pane[];
}
const windowAction = action<Windows>;
const sources = ['east', 'west'];
const sourceField = choiceField('source', 'Source', 'east', sources);
const eventField = textField('event', 'Event ID', 'reading-1');
const keyField = textField('key', 'Stream key', 'sensor-a');
const startField = intField('start', 'Window start', 0, 0, 10000);
function publish(pane: Pane, reason: string) {
  pane.publication = { revision: (pane.publication?.revision ?? 0) + 1, count: pane.count, sum: pane.sum, reason };
}
function refreshWindows(s: Windows) {
  const active = s.sources.filter(src => !src.idle);
  if (active.length) s.watermark = Math.max(s.watermark, Math.min(...active.map(src => src.watermark)));
  for (const pane of s.panes) {
    if (pane.phase !== 'final' && (s.finished || s.watermark >= pane.end + s.grace)) {
      pane.phase = 'final';
      publish(pane, 'final');
    } else if (pane.phase === 'open' && s.watermark >= pane.end) {
      pane.phase = 'closed';
      publish(pane, 'on time');
    }
  }
}
function sourceByName(s: Windows, name: string): Source {
  if (s.finished) reject('The input stream has ended.');
  return s.sources.find(src => src.name === name) ?? reject('Unknown source.');
}
function acceptIntoPane(s: Windows, event: StreamEvent, backfill: boolean) {
  const start = Math.floor(event.time / s.width) * s.width;
  let pane = s.panes.find(w => w.key === event.key && w.start === start);
  if (!pane) {
    const end = start + s.width;
    pane = { key: event.key, start, end, count: 0, sum: 0, phase: backfill ? 'final' : s.watermark >= end ? 'closed' : 'open', publication: null };
    s.panes.push(pane);
  }
  pane.count++;
  pane.sum += event.value;
  if (backfill || pane.phase === 'closed') publish(pane, backfill ? 'backfill' : 'late update');
}
const windowLab = defineLab<Windows>({
  id: 'event-windows', title: 'Event-time windows', area: 'Messaging & workflows',
  description: 'Aggregate timestamped records from two sources and examine provisional, late, final, and backfilled results.',
  initial: () => ({ width: 10, grace: 5, watermark: -1, finished: false, sources: sources.map(name => ({ name, watermark: -1, idle: false })), events: [], panes: [] }),
  invariants: [
    rule('Each window counts and sums exactly the events accepted into it', s => s.panes.every(pane => {
      const inside = s.events.filter(e => ['applied', 'backfilled'].includes(e.status) && e.key === pane.key && e.time >= pane.start && e.time < pane.end);
      return pane.count === inside.length && pane.sum === inside.reduce((sum, e) => sum + e.value, 0);
    })),
    rule('The watermark never moves back', (s, before) => s.watermark >= before.watermark),
  ],
  actions: [
    windowAction('configure', 'Configure window policy', 'Choose the tumbling window width and late-arrival grace before processing begins.', [
      intField('width', 'Window width', 20, 1, 1000), intField('grace', 'Grace period', 5, 0, 1000),
    ], (s, a) => {
      if (s.events.length || s.finished || s.sources.some(src => src.watermark >= 0)) reject('Configure windows before events or source progress.');
      if (s.width === a.width && s.grace === a.grace) reject('Choose a different width or grace period.');
      s.width = Number(a.width); s.grace = Number(a.grace);
      return `Window width ${s.width}, grace ${s.grace}.`;
    }),
    windowAction('ingest', 'Ingest an event', 'Accumulate by key and event time. Send arrivals beyond the grace period to the late side output.', [
      eventField, sourceField, keyField, intField('time', 'Event time', 3, 0, 10000), intField('value', 'Reading value', 7, -10000, 10000),
    ], (s, a) => {
      const src = sourceByName(s, String(a.source));
      if (src.idle) reject('Resume the source before ingesting records.');
      if (s.events.some(e => e.id === a.event)) reject('The event ID has already been observed.');
      const time = Number(a.time);
      const end = (Math.floor(time / s.width) + 1) * s.width;
      const late = s.watermark >= end + s.grace;
      const event: StreamEvent = { id: String(a.event), key: String(a.key), time, value: Number(a.value), status: late ? 'late' : 'applied' };
      s.events.push(event);
      if (!late) acceptIntoPane(s, event, false);
      return late ? `Routed ${event.id} to late side output.` : `Applied ${event.id} to the window ending at ${end}.`;
    }),
    windowAction('watermark', 'Advance a source watermark', 'Advance one active source. The slowest active source controls global window closure.', [
      sourceField, intField('time', 'Source watermark', 10, 0, 12000),
    ], (s, a) => {
      const src = sourceByName(s, String(a.source));
      if (src.idle || Number(a.time) <= src.watermark) reject('Choose a later watermark for an active source.');
      src.watermark = Number(a.time);
      refreshWindows(s);
      return `${src.name} reached ${src.watermark}. Global watermark is ${s.watermark}.`;
    }),
    windowAction('idle', 'Exclude an idle source', 'Stop waiting for an inactive source. The watermark holds when every source is idle.', [sourceField], (s, a) => {
      const src = sourceByName(s, String(a.source));
      if (src.idle) reject('That source is already idle.');
      src.idle = true;
      refreshWindows(s);
      return `${src.name} is idle. Global watermark is ${s.watermark}.`;
    }),
    windowAction('resume', 'Resume a source', 'Rejoin watermark coordination without moving the global watermark backward.', [sourceField], (s, a) => {
      const src = sourceByName(s, String(a.source));
      if (!src.idle) reject('Only an idle source can resume.');
      src.idle = false;
      refreshWindows(s);
      return `${src.name} resumed at source watermark ${src.watermark}.`;
    }),
    windowAction('preview', 'Emit an early pane', 'Publish the current aggregate for an open key and window before its watermark fires.', [keyField, startField], (s, a) => {
      const pane = s.panes.find(w => w.start === a.start && w.key === a.key);
      if (!pane || pane.phase !== 'open') reject('Select an existing open window.');
      publish(pane, 'early');
      return `Published early count ${pane.count}, sum ${pane.sum}.`;
    }),
    windowAction('retract', 'Retract a reading', 'Remove a previously accepted reading while its window still admits corrections.', [eventField], (s, a) => {
      const event = s.events.find(e => e.id === a.event);
      if (!event || event.status !== 'applied') reject('Select an applied event.');
      const pane = s.panes.find(w => w.key === event.key && w.start <= event.time && event.time < w.end)!;
      if (pane.phase === 'final') reject('A finalized window cannot accept a live retraction.');
      event.status = 'retracted';
      pane.sum -= event.value; pane.count--;
      if (pane.publication) publish(pane, 'retraction');
      return `Retracted ${event.id}. Window sum is ${pane.sum}.`;
    }),
    windowAction('finish', 'Finish bounded input', 'End both sources and publish a final revision for every remaining window.', [], s => {
      if (s.finished) reject('Input has already ended.');
      s.finished = true;
      refreshWindows(s);
      return `Input ended with ${s.panes.length} final windows.`;
    }),
    windowAction('backfill', 'Backfill a late reading', 'Apply one side-output record to historical results and publish a new revision.', [eventField], (s, a) => {
      const event = s.events.find(e => e.id === a.event);
      if (!event || event.status !== 'late') reject('Select an unapplied event from the late side output.');
      event.status = 'backfilled';
      acceptIntoPane(s, event, true);
      return `Backfilled ${event.id} into its final window.`;
    }),
  ],
  example: [{ action: 'ingest' }, { action: 'preview' }, { action: 'watermark' }, { action: 'idle', args: { source: 'west' } },
    { action: 'ingest', args: { event: 'reading-2', value: 4 } }, { action: 'finish' }],
});

export const streamLabs: Lab[] = [queueLab, logLab, workflowLab, windowLab];
