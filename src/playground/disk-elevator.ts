import { action, choiceField, defineLab, intField, reject, textField, rule } from './model.js';

const LAST_CYLINDER = 199;
const QUEUE_LIMIT = 16;
const policies = ['FIFO', 'SSTF', 'LOOK', 'SCAN'] as const;
type Policy = typeof policies[number];
type Direction = 'up' | 'down';
interface Request { id: string; cylinder: number; arrived: number }
interface Service { id: string; cylinder: number; seek: number; wait: number; finished: number; reason: string }
interface Disk {
  head: number; tick: number; direction: Direction; policy: Policy; agingTicks: number;
  queue: Request[]; totalTravel: number; completed: number; maxQueueWait: number; lastService: Service | null;
}

function nearest(requests: Request[], head: number) {
  return requests.reduce((best, r) => Math.abs(r.cylinder - head) < Math.abs(best.cylinder - head) ? r : best);
}

function choose(disk: Disk) {
  const { queue, head, direction, policy } = disk;
  const oldest = queue[0] ?? reject('Queue a request before dispatch.');
  let request = oldest;
  let turnAt: number | undefined;
  let reason: string = policy;
  if (disk.agingTicks > 0 && disk.tick - oldest.arrived >= disk.agingTicks) {
    reason = 'aging';
  } else if (policy === 'SSTF') {
    request = nearest(queue, head);
  } else if (policy === 'LOOK' || policy === 'SCAN') {
    const ahead = queue.filter(r => direction === 'up' ? r.cylinder >= head : r.cylinder <= head);
    request = nearest(ahead.length ? ahead : queue, head);
    if (!ahead.length && policy === 'SCAN') turnAt = direction === 'up' ? LAST_CYLINDER : 0;
  }
  const nextDirection: Direction = request.cylinder === head ? direction : request.cylinder > head ? 'up' : 'down';
  const seek = turnAt === undefined ? Math.abs(request.cylinder - head)
    : Math.abs(turnAt - head) + Math.abs(request.cylinder - turnAt);
  return { request, seek, nextDirection, reason, turnAt };
}

function serve(disk: Disk) {
  const { request, seek, nextDirection, reason } = choose(disk);
  const wait = disk.tick - request.arrived;
  disk.queue.splice(disk.queue.indexOf(request), 1);
  disk.head = request.cylinder;
  disk.direction = nextDirection;
  disk.tick += seek + 1;
  disk.totalTravel += seek;
  disk.completed++;
  disk.maxQueueWait = Math.max(disk.maxQueueWait, wait);
  disk.lastService = { id: request.id, cylinder: request.cylinder, wait, seek, finished: disk.tick, reason };
  return disk.lastService;
}

const io = action<Disk>;
const requestId = textField('id', 'Request ID', 'index-read');

export const diskElevator = defineLab<Disk>({
  id: 'disk-elevator', area: 'Operating systems', title: 'Disk elevator scheduling',
  description: 'Schedule requests on cylinders 0–199 from a head initially at 50. One cylinder of travel costs one tick, and servicing a request takes one more. Queue wait ends at dispatch.',
  initial: () => ({
    head: 50, tick: 0, direction: 'up', policy: 'LOOK', agingTicks: 0,
    queue: [], totalTravel: 0, completed: 0, maxQueueWait: 0, lastService: null,
  }),
  invariants: [
    rule('The head never travels farther than the time allows', s => s.totalTravel <= s.tick),
    rule('Each queued request appears once and arrived in the past', s => new Set(s.queue.map(item => item.id)).size === s.queue.length
      && s.queue.every(item => item.arrived <= s.tick)),
  ],
  actions: [
    io('enqueue', 'Enqueue a request', 'Record a request at the current tick. Equal-distance and equal-arrival ties follow insertion order.', [
      requestId, intField('cylinder', 'Target cylinder', 80, 0, LAST_CYLINDER),
    ], (disk, args) => {
      const id = String(args.id);
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(id)) reject('Use a 1–32 character request ID with letters, digits, dashes or underscores, starting with a letter or digit.');
      if (disk.queue.some(r => r.id === id)) reject('Choose an ID that is not already queued.');
      if (disk.queue.length === QUEUE_LIMIT) reject(`The queue has reached its ${QUEUE_LIMIT}-request limit.`);
      disk.queue.push({ id, cylinder: Number(args.cylinder), arrived: disk.tick });
      return `Queued ${id} at cylinder ${args.cylinder} on tick ${disk.tick}.`;
    }),
    io('cancel', 'Cancel a queued request', 'Withdraw a pending request before the head starts seeking it.', [requestId], (disk, args) => {
      const index = disk.queue.findIndex(r => r.id === args.id);
      if (index < 0) reject('Choose a pending request ID.');
      disk.queue.splice(index, 1);
      return `Cancelled ${args.id} at tick ${disk.tick}.`;
    }),
    io('set-policy', 'Set scheduling policy', 'Select arrival order (FIFO), shortest seek (SSTF), reverse at the last request (LOOK), or travel to the disk edge before reversing (SCAN). Set the initial sweep direction.', [
      choiceField('policy', 'Scheduling policy', 'LOOK', [...policies]),
      choiceField('direction', 'Sweep direction', 'up', ['up', 'down']),
    ], (disk, args) => {
      disk.policy = args.policy as Policy;
      disk.direction = args.direction as Direction;
      return `Selected ${disk.policy} with sweep direction ${disk.direction}.`;
    }),
    io('dispatch', 'Dispatch one request', 'Serve the next request, charging seek travel and one service tick.', [], disk => {
      const completed = serve(disk);
      return `${completed.reason} dispatched ${completed.id} after ${completed.wait} queued ticks. Travelled ${completed.seek} cylinders and finished on tick ${completed.finished}.`;
    }),
    io('run-batch', 'Service a batch', 'Reevaluate the active policy after each completion. Stop at the requested count or an empty queue.', [
      intField('count', 'Maximum requests to serve', 3, 1, QUEUE_LIMIT),
    ], (disk, args) => {
      if (!disk.queue.length) reject('Queue a request before dispatch.');
      const count = Math.min(Number(args.count), disk.queue.length);
      const start = disk.totalTravel;
      const serviced = [];
      for (let i = 0; i < count; i++) serviced.push(serve(disk).id);
      return `Served ${serviced.join(', ')} in order, travelling ${disk.totalTravel - start} cylinders. ${disk.queue.length} requests remain.`;
    }),
    io('idle', 'Advance idle time', 'Keep the head stationary while queued requests continue to accumulate wait.', [
      intField('ticks', 'Idle ticks', 10, 1, 1000),
    ], (disk, args) => {
      disk.tick += Number(args.ticks);
      return `Head stayed at cylinder ${disk.head} through tick ${disk.tick}.`;
    }),
    io('set-aging', 'Set starvation protection', 'At each dispatch, serve the oldest request directly if its wait has reached this threshold. Zero disables the override.', [
      intField('ticks', 'Queue wait threshold in ticks', 40, 0, 1000),
    ], (disk, args) => {
      disk.agingTicks = Number(args.ticks);
      return disk.agingTicks ? `Oldest-first override begins at ${disk.agingTicks} queued ticks.` : 'Oldest-first override disabled.';
    }),
    io('inspect-queue', 'Inspect queue waits', 'Report the oldest wait, count of requests at the aging threshold, and the predicted next seek under the current policy.', [], disk => {
      if (!disk.queue.length) return `The queue is empty at tick ${disk.tick}.`;
      const oldest = disk.queue[0];
      const aged = disk.queue.filter(r => disk.agingTicks > 0 && disk.tick - r.arrived >= disk.agingTicks).length;
      const { request, seek, reason, turnAt } = choose(disk);
      const route = turnAt === undefined ? '' : ` via cylinder ${turnAt}`;
      return `Oldest: ${oldest.id} (${disk.tick - oldest.arrived} ticks). At threshold: ${aged}. Next: ${request.id} by ${reason}, ${seek} cylinders${route}.`;
    }),
    io('compare', 'Compare queue drain policies', 'Simulate each policy on the same pending queue from the current head and direction, with aging disabled and no new arrivals. Compare total travel and maximum queue wait.', [], disk => {
      if (!disk.queue.length) return 'Queue a request to compare the drain policies.';
      return policies.map(policy => {
        const trial = { ...disk, queue: [...disk.queue], policy, agingTicks: 0, maxQueueWait: 0 };
        const first = serve(trial).id;
        while (trial.queue.length) serve(trial);
        return `${policy}: first ${first}, travel ${trial.totalTravel - disk.totalTravel} cylinders, max wait ${trial.maxQueueWait} ticks.`;
      }).join(' ');
    }),
  ],
  example: [
    { action: 'set-policy' }, { action: 'enqueue', args: { id: 'archive', cylinder: 12 } },
    { action: 'enqueue' }, { action: 'enqueue', args: { id: 'redo', cylinder: 65 } },
    { action: 'compare' }, { action: 'dispatch' }, { action: 'idle', args: { ticks: 4 } },
    { action: 'set-aging', args: { ticks: 20 } }, { action: 'inspect-queue' }, { action: 'run-batch' },
  ],
});
