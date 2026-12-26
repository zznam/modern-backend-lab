import { test } from 'vitest';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import { LRUCache, RingBuffer, MinHeap } from '../src/01-runtime-systems/data-structures/data-structures.ts';
import { OrderDatabase, orderStatuses } from '../src/02-api-security-db/rest-standards/rest-controller.ts';
import { DistributedTracer } from '../src/04-devops-reliability/observability/tracer.ts';
import { canonicalJson } from '../src/experiments/jobs.ts';
import { negotiateEncoding } from '../src/platform/compression.ts';
import { csvRows } from '../public/artifact-tools/record-formats.js';
import { metricTools } from '../public/artifact-tools/telemetry-metrics.js';

// fast-check includes the seed and shrunk path in its failure report.
function property(name, ...args) {
  test(name, () => fc.assert(fc.property(...args), { seed: 20261225, numRuns: 250 }));
}
const capacity = fc.integer({ min: 1, max: 6 });
const actions = fc.array(fc.tuple(fc.boolean(), fc.integer({ min: 0, max: 8 })), { minLength: 12, maxLength: 50 });

property('LRU refreshes reads and updates before evicting', capacity, actions, (size, ops) => {
  const cache = new LRUCache(size);
  const model = new Map();
  ops.forEach(([write, key], i) => {
    const value = write ? i : model.get(key);
    if (write) cache.put(key, value);
    else assert.equal(cache.get(key), value);
    if (value !== undefined) {
      model.delete(key);
      model.set(key, value);
      if (model.size > size) model.delete(model.keys().next().value);
    }
    assert.deepEqual(cache.toArray(), [...model].reverse().map(([key, value]) => ({ key, value })));
  });
});

property('ring keeps the newest items in FIFO order', capacity, actions, (size, ops) => {
  const ring = new RingBuffer(size);
  const queue = [];
  for (const [write, item] of ops) {
    if (write) {
      ring.enqueue(item);
      queue.push(item);
      if (queue.length > size) queue.shift();
    } else assert.equal(ring.dequeue(), queue.shift());
    assert.deepEqual(ring.toArray(), queue);
  }
});

property('heap matches a sorted multiset', actions, ops => {
  const heap = new MinHeap((a, b) => a - b);
  const sorted = [];
  for (const [write, item] of ops) {
    if (write) {
      heap.push(item);
      sorted.push(item);
      sorted.sort((a, b) => a - b);
    } else assert.equal(heap.pop(), sorted.shift());
    assert.equal(heap.peek(), sorted[0]);
    assert.equal(heap.size(), sorted.length);
  }
});

const quality = fc.integer({ min: 0, max: 1000 });
property('explicit weights override the wildcard and br wins ties', quality, quality, (br, gzip) => {
  const header = 'GZIP;q=' + gzip / 1000 + ', *;q=1, br;q=' + br / 1000;
  assert.equal(negotiateEncoding(header), gzip > br ? 'gzip' : br ? 'br' : null);
});

const hex = length => fc.uint8Array({ minLength: length, maxLength: length }).map(bytes => Buffer.from(bytes).toString('hex'));
property('traceparent accepts fixed-width nonzero ids', hex(16), hex(8), hex(1), (trace, span, flags) => {
  const header = '00-' + trace + '-' + span + '-' + flags;
  const parent = DistributedTracer.parseTraceparent(header);
  if (/^0+$/.test(trace) || /^0+$/.test(span)) assert.equal(parent, null);
  else {
    assert.equal(parent.traceId, trace);
    assert.equal(parent.parentSpanId, span);
  }
  assert.equal(DistributedTracer.parseTraceparent(header.slice(1)), null);
});

property('canonical JSON preserves data regardless of key order', fc.dictionary(fc.string(), fc.jsonValue()), obj => {
  const json = canonicalJson(obj);
  assert.equal(json, canonicalJson(Object.fromEntries(Object.entries(obj).reverse())));
  assert.deepEqual(JSON.parse(json), JSON.parse(JSON.stringify(obj)));
});

const db = new OrderDatabase();
property('cursor pages concatenate without gaps, including sparse filters',
  fc.constantFrom(undefined, ...orderStatuses), fc.integer({ min: 1, max: 100 }), fc.integer({ min: 0, max: 9999 }),
  (filter, limit, start) => {
    const cursor = start ? Buffer.from('ord_' + String(start).padStart(6, '0')).toString('base64') : null;
    const first = db.getWithCursorPagination(cursor, limit, filter);
    const second = first.pagination.hasMore ? db.getWithCursorPagination(first.pagination.nextCursor, limit, filter).data : [];
    const expected = [];
    for (let i = start + 1; i <= 10000 && expected.length < limit * 2; i++) {
      if (!filter || orderStatuses[i % orderStatuses.length] === filter) expected.push(i);
    }
    assert.deepEqual([...first.data, ...second].map(o => o.orderNumber), expected);
  });

const text = fc.array(fc.constantFrom('a', 'é', ',', '"', '\n', '\\', ' ')).map(chars => chars.join(''));
property('quoted CSV preserves delimiters and embedded line breaks', fc.array(text, { minLength: 1 }), fields => {
  const row = fields.map(field => '"' + field.replaceAll('"', '""') + '"').join(',');
  assert.deepEqual(csvRows(row), [fields]);
});

const reader = metricTools.find(tool => tool.id === 'metric-sample-json');
property('Prometheus labels decode escapes and preserve numeric spelling', text, fc.integer(), (label, value) => {
  const [sample] = reader.run('jobs{zone=' + JSON.stringify(label) + '} ' + value);
  assert.equal(sample.labels.zone, label);
  assert.equal(sample.value, String(value));
});
