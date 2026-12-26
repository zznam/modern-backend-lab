import { action, defineLab, intField, reject, textField, rule } from './model.js';

type Connection = { id: number; client: string | null; idleSince: number | null };
type Waiter = { client: string; deadline: number };
type Pool = {
  now: number; capacity: number; phase: 'open' | 'draining' | 'closed'; nextId: number;
  connections: Connection[]; queue: Waiter[]; timedOut: number;
};

const MAX_CONNECTIONS = 8;
const MAX_WAITERS = 8;

function requireOpen(s: Pool) {
  if (s.phase !== 'open') reject('This pool has stopped accepting new work.');
}

function openIdle(s: Pool): Connection {
  const connection = { id: s.nextId++, client: null, idleSince: s.now };
  s.connections.push(connection);
  return connection;
}

function dispatch(s: Pool) {
  while (s.queue.length && s.phase === 'open') {
    let available = s.connections.find(c => c.client === null);
    if (!available) {
      if (s.connections.length >= s.capacity) return;
      available = openIdle(s);
    }
    available.client = s.queue.shift()!.client;
    available.idleSince = null;
  }
}

function close(s: Pool, connection: Connection) {
  s.connections.splice(s.connections.indexOf(connection), 1);
  if (s.phase === 'draining' && !s.connections.length) s.phase = 'closed';
}

const pool = action<Pool>;
const clientField = textField('client', 'Client name', 'checkout');
export const connectionPool = defineLab<Pool>({
  id: 'connection-pool', title: 'Connection pool management', area: 'Traffic management',
  description: 'Allocate logical connections to clients and watch FIFO waiters take released slots. Explore deadlines, resizing and graceful drain without opening real connections.',
  initial: () => ({ now: 0, capacity: 2, phase: 'open', nextId: 1, connections: [], queue: [], timedOut: 0 }),
  invariants: [
    rule('Each connection is either borrowed or idle', s => s.connections.every(c => (c.client === null) === (c.idleSince !== null))),
    rule('Nobody waits while a connection is idle', s => !s.queue.length || s.connections.every(c => c.client !== null)),
  ],
  actions: [
    pool('acquire', 'Acquire a connection', 'Reuse an idle connection or open one within capacity. When saturated, wait up to the deadline in an eight-client FIFO queue.',
      [clientField, intField('wait', 'Maximum wait (seconds)', 5, 0, 3600)], (s, a) => {
        requireOpen(s);
        const client = String(a.client);
        if (s.connections.some(c => c.client === client) || s.queue.some(w => w.client === client)) reject('This client already holds or awaits a connection.');
        const saturated = s.connections.length >= s.capacity && s.connections.every(c => c.client !== null);
        if (saturated && a.wait === 0) {
          s.timedOut++;
          return `${client} timed out immediately because the pool is full.`;
        }
        if (s.queue.length >= MAX_WAITERS) reject('The eight-client wait queue is full.');
        const deadline = s.now + Number(a.wait);
        s.queue.push({ client, deadline });
        dispatch(s);
        const connection = s.connections.find(c => c.client === client);
        return connection ? `${client} acquired connection ${connection.id}.` : `${client} is queued until second ${deadline}.`;
      }),
    pool('release', 'Return a connection', 'Return a client’s connection and serve the oldest waiter. During a shrink or drain, close excess connections on return.', [clientField], (s, a) => {
      const connection = s.connections.find(c => c.client === a.client) ?? reject('This client does not hold a connection.');
      if (s.phase !== 'open' || s.connections.length > s.capacity) {
        close(s, connection);
        return `Closed connection ${connection.id} when ${a.client} returned it.`;
      }
      connection.client = null;
      connection.idleSince = s.now;
      dispatch(s);
      return connection.client ? `Handed connection ${connection.id} from ${String(a.client)} to ${String(connection.client)}.` : `Connection ${connection.id} is idle and available for reuse.`;
    }),
    pool('cancel', 'Cancel a queued acquisition', 'Remove a waiting client while preserving the order and deadlines of the remaining waiters.', [textField('client', 'Waiting client', 'report')], (s, a) => {
      const index = s.queue.findIndex(w => w.client === a.client);
      if (index < 0) reject('This client has no queued acquisition.');
      s.queue.splice(index, 1);
      return `Cancelled the queued acquisition for ${a.client}.`;
    }),
    pool('advance', 'Expire acquisition deadlines', 'Advance logical time. Waiters expire at their deadline and current borrowers keep their connections.', [intField('seconds', 'Elapsed seconds', 5, 1, 3600)], (s, a) => {
      s.now += Number(a.seconds);
      const expired = s.queue.filter(w => w.deadline <= s.now);
      s.queue = s.queue.filter(w => w.deadline > s.now);
      s.timedOut += expired.length;
      return expired.length ? `Timed out at or before second ${s.now}: ${expired.map(w => w.client).join(', ')}.` : `Reached second ${s.now} with no expired waiters.`;
    }),
    pool('resize', 'Resize the pool', 'Growth can serve queued clients immediately. Shrinking closes excess idle connections and lets existing borrowers finish.',
      [intField('capacity', 'New connection limit', 3, 1, MAX_CONNECTIONS)], (s, a) => {
        requireOpen(s);
        s.capacity = Number(a.capacity);
        const excess = Math.max(0, s.connections.length - s.capacity);
        const oldestIdle = s.connections.filter(c => c.client === null).sort((left, right) => left.idleSince! - right.idleSince!);
        for (const connection of oldestIdle.slice(0, excess)) close(s, connection);
        dispatch(s);
        return `Capacity is ${s.capacity}. The pool has ${s.connections.length} open connections and ${s.queue.length} waiting clients.`;
      }),
    pool('discard', 'Discard a broken connection', 'Drop a failed connection by ID. Its borrower loses the lease. If capacity allows, the first waiter gets a replacement.',
      [intField('connection', 'Failed connection ID', 1, 1, 500)], (s, a) => {
        const connection = s.connections.find(c => c.id === a.connection) ?? reject('Choose an open connection ID.');
        close(s, connection);
        dispatch(s);
        const borrower = connection.client ? ` ${connection.client} lost its lease.` : '';
        return `Discarded connection ${connection.id}.${borrower}`;
      }),
    pool('prewarm', 'Prewarm idle connections', 'Open additional idle connections ahead of demand. The requested batch must fit in the available capacity.',
      [intField('count', 'Connections to open', 2, 1, MAX_CONNECTIONS)], (s, a) => {
        requireOpen(s);
        const count = Number(a.count);
        if (s.connections.length + count > s.capacity) reject('The prewarm batch exceeds available capacity.');
        for (let i = 0; i < count; i++) openIdle(s);
        return `Prewarmed ${count} idle connections.`;
      }),
    pool('reap', 'Reap idle connections', 'Close connections that have been idle for at least the selected duration. Leased connections stay open.',
      [intField('idleSeconds', 'Minimum idle age (seconds)', 5, 0, 3600)], (s, a) => {
        const idle = s.connections.filter(c => c.idleSince !== null && s.now - c.idleSince >= Number(a.idleSeconds));
        for (const connection of idle) close(s, connection);
        return `Reaped ${idle.length} idle connections.`;
      }),
    pool('drain', 'Drain the pool', 'Stop admission, cancel queued clients and close idle connections. The last borrower’s return closes the pool.', [], s => {
      requireOpen(s);
      const cancelled = s.queue.length;
      s.queue = [];
      s.connections = s.connections.filter(c => c.client !== null);
      s.phase = s.connections.length ? 'draining' : 'closed';
      return `Cancelled ${cancelled} waiters. ${s.connections.length} borrowers remain. The pool is ${s.phase}.`;
    }),
  ],
  example: [{ action: 'prewarm' }, { action: 'acquire' }, { action: 'acquire', args: { client: 'ledger' } },
    { action: 'acquire', args: { client: 'report' } }, { action: 'release' }, { action: 'drain' },
    { action: 'release', args: { client: 'ledger' } }, { action: 'release', args: { client: 'report' } }],
});
