import { tool, fail, parseJson } from './model.js';

const example = [
  { traceId: 'checkout', id: 'root', name: 'POST /order', service: 'gateway', startMs: 100, endMs: 140, status: 'ok' },
  { traceId: 'checkout', id: 'db', parentId: 'root', name: 'write order', service: 'ledger', startMs: 102, endMs: 119, status: 'error',
    attributes: { region: 'west' }, events: [{ timeMs: 110, name: 'retry' }] },
];
const sample = JSON.stringify(example, null, 2);
const format = ' Use a JSON span array with traceId, id, name, service, startMs, and endMs.';
const param = (label, example) => ({ parameter: { label, example } });
const identity = (traceId, id) => JSON.stringify([traceId, id]);
const keyOf = span => identity(span.traceId, span.id);
const ref = span => ({ traceId: span.traceId, id: span.id });
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function readArray(rows) {
  if (!Array.isArray(rows) || rows.length > 256) fail('Expected an array with at most 256 spans.');
  for (const row of rows) {
    if (!object(row)) fail('Every span must be a JSON object.');
    for (const field of ['traceId', 'id', 'name', 'service']) {
      if (typeof row[field] !== 'string' || !row[field].trim() || row[field].length > 256) fail('Span ' + field + ' must contain 1 to 256 characters.');
    }
    if (row.parentId != null && (typeof row.parentId !== 'string' || !row.parentId.trim())) fail('A parentId must be nonempty text or null.');
    if (![row.startMs, row.endMs].every(Number.isFinite) || row.endMs < row.startMs) fail('Span times must be finite and startMs must precede or equal endMs.');
    if (row.attributes !== undefined && !object(row.attributes)) fail('Span attributes must be an object.');
    if (row.status !== undefined && !['ok', 'error', 'unset'].includes(row.status)) fail('Supported span statuses are ok, error, and unset.');
  }
  return rows;
}
function graph(rows, diagnose = false) {
  const spans = readArray(rows), byId = new Map(), issues = [];
  for (const span of spans) {
    const key = keyOf(span);
    if (byId.has(key)) issues.push({ ...ref(span), issue: 'duplicate ID' });
    else byId.set(key, span);
  }
  const parent = s => s.parentId == null ? null : byId.get(identity(s.traceId, s.parentId));
  const visited = new Set();
  for (const span of byId.values()) {
    if (span.parentId != null && !parent(span)) issues.push({ ...ref(span), parentId: span.parentId, issue: 'missing parent' });
    const path = new Set();
    let cursor = span;
    while (cursor && !visited.has(cursor)) {
      if (path.has(cursor)) { issues.push({ ...ref(cursor), issue: 'parent cycle' }); break; }
      path.add(cursor); cursor = parent(cursor);
    }
    for (const item of path) visited.add(item);
  }
  if (issues.length && !diagnose) fail('Invalid span links: ' + issues[0].issue + ' for ' + issues[0].id + '. Run the parent-link audit for details.');
  return { spans, byId, parent, issues };
}
function forestOutline({ spans, parent }) {
  const children = new Map();
  for (const span of spans) {
    const ancestor = parent(span);
    if (!children.has(ancestor)) children.set(ancestor, []);
    children.get(ancestor).push(span);
  }
  const result = [];
  function visit(parent, depth) {
    for (const span of children.get(parent) ?? []) {
      result.push({ ...ref(span), depth, service: span.service, name: span.name });
      visit(span, depth + 1);
    }
  }
  visit(null, 0);
  return result;
}
function idMap(kind) {
  const ids = new Map();
  return value => {
    if (!ids.has(value)) ids.set(value, kind + (ids.size + 1));
    return ids.get(value);
  };
}
const fromArray = (id, title, description, run, options) =>
  tool(id, title, description + format, sample, (source, parameter) => run(graph(parseJson(source)), parameter), options);

export const spanTools = [
  tool('span-link-audit', 'Audit span parent links', 'Find duplicate span IDs, unknown parents and cycles within each trace.' + format,
    sample, source => graph(parseJson(source), true).issues),

  fromArray('span-call-outline', 'Build a call outline', 'Organize spans in parent-first order and label their nesting depth.', forestOutline),

  fromArray('span-service-edges', 'Extract service dependencies', 'Extract deduplicated cross-service edges from parent and child spans, including observed child operation names.',
    ({ spans, parent }) => {
      const edges = new Map();
      for (const span of spans) {
        const from = parent(span)?.service;
        if (!from || from === span.service) continue;
        const key = JSON.stringify([from, span.service]);
        if (!edges.has(key)) edges.set(key, { from, to: span.service, operations: new Set() });
        edges.get(key).operations.add(span.name);
      }
      return [...edges.values()].map(e => ({ ...e, operations: [...e.operations].sort() }));
    }),

  fromArray('span-attribute-dictionary', 'Document span attributes', 'List observed attribute keys with their JSON types and the services that supply them.',
    ({ spans }) => {
      const keys = new Map();
      for (const span of spans) for (const [key, value] of Object.entries(span.attributes ?? {})) {
        if (!keys.has(key)) keys.set(key, { key, types: new Set(), services: new Set() });
        const entry = keys.get(key);
        entry.services.add(span.service);
        entry.types.add(value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);
      }
      return [...keys.values()].map(e => ({ key: e.key, types: [...e.types].sort(), services: [...e.services].sort() }));
    }),

  fromArray('span-waterfall', 'Export a trace waterfall', 'Order spans by start time and place their start and end offsets on each trace’s own time axis.',
    ({ spans }) => {
      const origins = new Map();
      for (const s of spans) origins.set(s.traceId, Math.min(origins.get(s.traceId) ?? Infinity, s.startMs));
      return [...spans].sort((a, b) => a.traceId.localeCompare(b.traceId) || a.startMs - b.startMs)
        .map(s => ({ ...ref(s), name: s.name, startOffsetMs: s.startMs - origins.get(s.traceId), endOffsetMs: s.endMs - origins.get(s.traceId) }));
    }),

  fromArray('span-error-chain', 'Trace an error to its callers', 'Follow a selected error span up to the root, reporting the operation and status at each hop.',
    ({ byId, parent }, parameter) => {
      const selector = parseJson(parameter);
      if (!Array.isArray(selector) || selector.length !== 2 || !selector.every(v => typeof v === 'string')) fail('Use [traceId, spanId] to select an error.');
      let span = byId.get(identity(...selector));
      if (span?.status !== 'error') fail('Choose an existing span whose status is error.');
      const path = [];
      while (span) {
        path.push({ ...ref(span), service: span.service, name: span.name, status: span.status ?? 'unset' });
        span = parent(span);
      }
      return path;
    }, param('Error span [traceId, spanId]', '["checkout","db"]')),

  fromArray('span-boundary-audit', 'Audit span timing boundaries', 'Find child intervals extending beyond their parent. Asynchronous work may legitimately outlive the caller.',
    ({ spans, parent }) => spans.flatMap(s => {
      const p = parent(s);
      if (!p || (s.startMs >= p.startMs && s.endMs <= p.endMs)) return [];
      return [{ ...ref(s), parentId: p.id, startsBeforeParent: s.startMs < p.startMs, endsAfterParent: s.endMs > p.endMs }];
    })),

  fromArray('span-handled-errors', 'Locate error handling boundaries', 'List direct error children under explicitly successful parents for review of handled failures.',
    ({ spans, parent }) => spans.flatMap(s => {
      const caller = parent(s);
      return s.status === 'error' && caller?.status === 'ok' ? [{ ...ref(s), parentId: caller.id, caller: caller.name, failure: s.name }] : [];
    })),

  fromArray('span-event-timeline', 'Interleave span events', 'Order events from all spans by time. Each events entry must provide a name and numeric timeMs.',
    ({ spans }) => {
      const list = [];
      for (const s of spans) {
        if (!Array.isArray(s.events ?? [])) fail('Span events must be an array.');
        for (const event of s.events ?? []) {
          if (!object(event) || !Number.isFinite(event.timeMs) || typeof event.name !== 'string' || !event.name.trim()) fail('Every event needs a finite timeMs and a name.');
          list.push({ ...ref(s), event: event.name, timeMs: event.timeMs });
        }
      }
      return list.sort((a, b) => a.timeMs - b.timeMs);
    }),

  tool('span-log-join', 'Join logs to span evidence', 'Match logs to span service and operation by traceId and spanId. Supply a JSON object with spans and logs arrays.' + format,
    JSON.stringify({ spans: example, logs: [{ traceId: 'checkout', spanId: 'db', message: 'retry' }] }), source => {
      const input = parseJson(source);
      if (!object(input) || !Array.isArray(input.logs)) fail('Provide an object with spans and logs arrays.');
      const { byId } = graph(input.spans);
      return input.logs.map(log => {
        if (!object(log) || typeof log.traceId !== 'string' || typeof log.spanId !== 'string') fail('Each log needs traceId and spanId strings.');
        const match = byId.get(identity(log.traceId, log.spanId));
        return { log, span: match ? { service: match.service, name: match.name } : null };
      });
    }),

  fromArray('span-service-projection', 'Export one service’s span forest', 'Keep spans from one service and reconnect each to its nearest retained ancestor in the trace.',
    ({ spans, parent }, service) => spans.filter(s => s.service === service).map(s => {
      let next = parent(s);
      while (next && next.service !== service) next = parent(next);
      return { ...s, parentId: next?.id ?? null };
    }), param('Service', 'ledger')),

  fromArray('span-relabel-ids', 'Replace trace and span IDs', 'Replace trace IDs, span IDs and parent references with consistent local labels while retaining attribute and event content.',
    ({ spans }) => {
      const traceName = idMap('trace-'), spanName = idMap('span-');
      return spans.map(s => ({ ...s, traceId: traceName(s.traceId), id: spanName(keyOf(s)),
        parentId: s.parentId == null ? null : spanName(identity(s.traceId, s.parentId)) }));
    }),
];
