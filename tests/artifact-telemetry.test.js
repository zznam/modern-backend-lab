import { describe, expect, it } from 'vitest';
import { execute } from '../public/artifact-tools/model.js';
import { telemetryTools } from '../public/artifact-tools/telemetry.js';

const get = id => telemetryTools.find(tool => tool.id === id);
const run = (id, source, param = '') => {
  const tool = get(id), result = execute(tool, source, param);
  return tool.format === 'json' ? JSON.parse(result) : result;
};
const ndjson = rows => rows.map(row => JSON.stringify(row)).join('\n');
const rows = output => output.split('\n').filter(Boolean).map(row => JSON.parse(row));

describe('log evidence', () => {
  it('normalizes supported severity while preserving structured fields', () => {
    expect(rows(run('log-level-normalize', '{"level":"WARNING","value":0}\n{"level":60}'))).toEqual([{ level: 'warn', value: 0 }, { level: 'fatal' }]);
    expect(() => run('log-level-normalize', '{"level":"surprise"}')).toThrow(/level/);
  });
  it('orders absolute ISO times, preserving the order of ties', () => {
    const input = ndjson([{ timestamp: '2024-01-01T09:00:00Z', seq: 1 }, { timestamp: '2024-01-01T14:00:00+06:00', seq: 2 },
      { timestamp: '2024-01-01T08:00:00Z', seq: 3 }]);
    const sorted = rows(run('log-utc-timeline', input));
    expect(sorted.map(r => r.seq)).toEqual([2, 3, 1]);
    expect(sorted[0].timestamp).toBe('2024-01-01T08:00:00.000Z');
    expect(() => run('log-utc-timeline', '{"timestamp":"2024-02-30T10:00:00Z"}')).toThrow(/ISO/);
  });
  it('stitches continuations without crossing blank message boundaries', () => {
    expect(rows(run('log-multiline', 'one\n\tpart\n\nsecond'))).toEqual([{ message: 'one\n\tpart' }, { message: 'second' }]);
    expect(() => run('log-multiline', 'x\n\n  y')).toThrow(/continuation/);
  });
  it('redacts exact names within arrays and preserves other keys', () => {
    expect(rows(run('log-redact-keys', '{"items":[{"Name":"private","otherName":"visible"}]}', 'name')))
      .toEqual([{ items: [{ Name: '[REDACTED]', otherName: 'visible' }] }]);
    const special = rows(run('log-redact-keys', '{"__proto__":{"v":2}}', 'v'))[0];
    expect(Object.getOwnPropertyDescriptor(special, '__proto__')?.value).toEqual({ v: '[REDACTED]' });
  });
  it('returns a single request transcript in record order', () => {
    const logs = ndjson([{ requestId: 'b', n: 1 }, { requestId: 'a', n: 2 }, { requestId: 'b', n: 3 }]);
    expect(rows(run('log-request-transcript', logs, 'b')).map(r => r.n)).toEqual([1, 3]);
    expect(run('log-request-transcript', logs, 'missing')).toBe('');
  });
  it('merges overlapping context windows and handles file boundaries', () => {
    const logs = ['info', 'info', 'error', 'error', 'info', 'debug', 'debug'].map((level, i) => ({ level, i }));
    expect(rows(run('log-error-context', ndjson(logs))).map(row => row.i)).toEqual([1, 2, 3, 4]);
    expect(rows(run('log-error-context', '{"level":"fatal"}'))).toHaveLength(1);
  });
  it('collapses only adjacent equivalent records', () => {
    const logs = ['a', 'a', 'b', 'a'].map(message => ({ message, service: 'api', level: 20 }));
    expect(run('log-repeat-runs', ndjson(logs)).map(r => [r.message, r.firstRecord, r.lastRecord])).toEqual([['a', 1, 2], ['b', 3, 3], ['a', 4, 4]]);
  });
  it('groups call sites regardless of stack line and column', () => {
    const logs = ['at handle (/srv/app.js:1:3)', 'at handle (/srv/app.js:26:8)', 'at commit (pg.js:4:8)'].map(stack => ({ error: { name: 'Err', stack } }));
    expect(run('log-error-families', ndjson(logs))).toEqual([{ name: 'Err', frame: 'at handle (/srv/app.js)', occurrences: 2 },
      { name: 'Err', frame: 'at commit (pg.js)', occurrences: 1 }]);
  });
  it('flags regressions within a service, independently of other clocks', () => {
    const logs = [['a', '09'], ['b', '01'], ['a', '02']].map(([service, sec]) => ({ service, timestamp: '2024-01-01T00:00:' + sec + 'Z' }));
    expect(run('log-clock-regressions', ndjson(logs))).toEqual([{ service: 'a', previousRecord: 1, backwardRecord: 3 }]);
  });
  it('reports open, repeated, and unmatched request boundaries', () => {
    const logs = [['a', 'start'], ['a', 'start'], ['b', 'end'], ['c', 'start'], ['c', 'end']].map(([requestId, event]) => ({ requestId, event }));
    expect(run('log-request-lifecycle', ndjson(logs)).map(r => [r.record, r.issue])).toEqual([[2, 'duplicate start'], [3, 'end without start'], [1, 'start without end']]);
  });
  it('marks release changes while excluding first observations', () => {
    const logs = [['edge', '3'], ['db', '1'], ['edge', '3'], ['db', '2']].map(([service, version]) => ({ service, version }));
    expect(run('log-release-markers', ndjson(logs))).toEqual([{ record: 4, service: 'db', from: '1', to: '2' }]);
  });
  it('creates a handoff with time bounds and error evidence', () => {
    const input = ndjson(['error', 'info'].map((level, i) => ({ service: 'payments', level, timestamp: '2024-01-01T00:00:0' + i + 'Z', message: i ? 'recovered' : 'unavailable' })));
    const text = run('log-incident-handoff', input);
    expect(text).toContain('00:00:00.000Z to 2024-01-01T00:00:01.000Z');
    expect(text).toContain('payments [error] unavailable'); expect(text).not.toContain('recovered');
  });
  it('strips terminal SGR sequences and preserves newline layout', () => {
    expect(run('log-strip-colors', '\u001b[1;32mgreen\u001b[0m\nnext')).toBe('green\nnext');
  });
  it('identifies malformed lines and nonobject NDJSON records', () => {
    expect(() => run('log-level-normalize', '{"level":30}\nx')).toThrow(/Line 2/);
    expect(() => run('log-level-normalize', '[]')).toThrow(/object/);
  });
});

const r = { traceId: 'tx', id: 'a', name: 'read', service: 'api', startMs: 80, endMs: 110, status: 'ok' };
const m = { ...r, id: 'b', name: 'fetch', service: 'cache', startMs: 85, endMs: 100, parentId: 'a', status: 'error', attributes: { size: 3 } };
const c = { ...r, id: 'c', name: 'retry', parentId: 'b', startMs: 86, endMs: 95, attributes: { size: 'small' } };
const spans = JSON.stringify([c, m, r]);
describe('span evidence', () => {
  it('finds duplicates, orphans and a parent cycle', () => {
    const data = JSON.stringify([r, r, { ...m, parentId: 'c' }, c, { ...r, id: 'orphan', parentId: 'x' }]);
    expect(run('span-link-audit', data).map(f => f.issue).sort()).toEqual(['duplicate ID', 'missing parent', 'parent cycle']);
    expect(() => run('span-call-outline', data)).toThrow(/links/);
  });
  it('constructs a parent-first outline from out-of-order input', () => {
    expect(run('span-call-outline', spans).map(s => [s.id, s.depth])).toEqual([['a', 0], ['b', 1], ['c', 2]]);
    const multi = JSON.stringify([r, { ...r, traceId: 'other' }]);
    expect(run('span-call-outline', multi)).toHaveLength(2);
  });
  it('extracts directed service dependencies', () => {
    expect(run('span-service-edges', spans)).toEqual([{ from: 'cache', to: 'api', operations: ['retry'] }, { from: 'api', to: 'cache', operations: ['fetch'] }]);
  });
  it('builds a typed service attribute dictionary', () => {
    expect(run('span-attribute-dictionary', spans)).toEqual([{ key: 'size', types: ['number', 'string'], services: ['api', 'cache'] }]);
  });
  it('lays out independent time origins per trace', () => {
    const data = JSON.stringify([m, r, { ...r, traceId: 'second', startMs: 10, endMs: 12 }]);
    expect(run('span-waterfall', data).map(s => [s.id, s.startOffsetMs, s.endOffsetMs])).toEqual([['a', 0, 2], ['a', 0, 30], ['b', 5, 20]]);
  });
  it('traces an error span through its caller chain', () => {
    expect(run('span-error-chain', spans, '["tx","b"]').map(s => s.id)).toEqual(['b', 'a']);
    expect(() => run('span-error-chain', spans, '["tx","a"]')).toThrow(/error/);
  });
  it('detects child start and end containment violations', () => {
    expect(run('span-boundary-audit', JSON.stringify([r, { ...m, startMs: 1, endMs: 120 }]))).toEqual([
      { traceId: 'tx', id: 'b', parentId: 'a', startsBeforeParent: true, endsAfterParent: true }]);
  });
  it('locates explicitly successful callers of failed children', () => {
    expect(run('span-handled-errors', spans)).toEqual([{ traceId: 'tx', id: 'b', parentId: 'a', caller: 'read', failure: 'fetch' }]);
  });
  it('interleaves attributed events across spans', () => {
    const data = JSON.stringify([{ ...m, events: [{ name: 'later', timeMs: 90 }] }, { ...r, events: [{ name: 'first', timeMs: 81 }] }]);
    expect(run('span-event-timeline', data).map(e => [e.id, e.event])).toEqual([['a', 'first'], ['b', 'later']]);
  });
  it('joins each correlated log and preserves unmatched evidence', () => {
    const logs = [{ traceId: 'tx', spanId: 'b' }, { traceId: 'other', spanId: 'b' }];
    expect(run('span-log-join', JSON.stringify({ spans: [r, m], logs }))).toEqual([
      { log: logs[0], span: { service: 'cache', name: 'fetch' } }, { log: logs[1], span: null }]);
  });
  it('rewires a projected service forest to its nearest retained parent', () => {
    expect(run('span-service-projection', spans, 'api').map(s => [s.id, s.parentId])).toEqual([['c', 'a'], ['a', null]]);
  });
  it('relabels IDs consistently even when parents appear later', () => {
    const [child, mid, root] = run('span-relabel-ids', spans);
    expect(child.parentId).toBe(mid.id); expect(mid.parentId).toBe(root.id);
    expect(child.traceId).toBe(root.traceId); expect(root.id).not.toBe('a');
  });
  it('rejects invalid span data and excessive span counts', () => {
    expect(() => run('span-link-audit', '[1]')).toThrow(/object/);
    expect(() => run('span-link-audit', JSON.stringify([{ ...r, startMs: 230 }]))).toThrow(/times/);
    expect(() => run('span-link-audit', JSON.stringify(Array(257).fill({})))).toThrow(/256/);
  });
});

const metrics = '# HELP work_total Completed work\n# TYPE work_total counter\nwork_total{queue="a",node="x"} 51\nwork_total{queue="b",node="y"} 3';
const pair = metrics + '\n---\n' + metrics.replace(' 51\n', ' 10\n').replace('queue="b"', 'queue="c"');
describe('classic metric text', () => {
  it('extracts escaped labels and exact values and timestamps', () => {
    expect(run('metric-sample-json', 'rate{key="line\\nquote\\""} -2.1e-3 1234')).toEqual([
      { name: 'rate', labels: { key: 'line\nquote"' }, value: '-2.1e-3', timestamp: '1234' }]);
    expect(run('metric-sample-json', 'm{__proto__="allowed"} +Inf')[0].labels).toHaveProperty(['__proto__'], 'allowed');
  });
  it('extracts typed family help and its escaped newline', () => {
    expect(run('metric-doc-catalog', '# HELP busy A\\nB\n# TYPE busy gauge\nbusy 1')).toEqual([{ name: 'busy', help: 'A\nB', type: 'gauge' }]);
  });
  it('detects repeated series independent of label order', () => {
    expect(run('metric-duplicate-series', 'x{b="v",a="w"} 2\nx{a="w",b="v"} 7')).toEqual([{ name: 'x', labels: { b: 'v', a: 'w' }, firstSample: 1, repeatedSample: 2 }]);
  });
  it('detects differing label key sets within the same metric', () => {
    expect(run('metric-label-shapes', 'jobs{team="a"} 2\njobs{zone="s"} 1\nstatus 3')).toEqual([{ name: 'jobs', shapes: [['team'], ['zone']] }]);
  });
  it('lists observed values grouped by sample name', () => {
    expect(run('metric-label-values', metrics, 'queue')).toEqual([{ name: 'work_total', values: ['a', 'b'] }]);
  });
  it('renames labels with canonical escaping and rejects collisions', () => {
    expect(run('metric-rename-label', 'val{src="a\\\\b"} 1', 'src,dst')).toBe('val{dst="a\\\\b"} 1\n');
    expect(() => run('metric-rename-label', 'x{a="x",b="x"} 1', 'a,b')).toThrow(/already exists/);
    expect(() => run('metric-rename-label', 'x{a="x"} 1\nx{b="x"} 2', 'a,b')).toThrow(/Duplicate series/);
  });
  it('extracts a whole specified family without including similarly named metrics', () => {
    const data = '# TYPE query summary\nquery{quantile="0.5"} 10\nquery_count 2\nquery_sum 18\nquery_old 9';
    expect(run('metric-extract-family', data, 'query')).toBe(data.slice(0, data.indexOf('query_old')));
  });
  it('accepts optional blanks around label sets and unambiguous adjacent value tokens', () => {
    const text = 'jobs \t { queue = "urgent" , }3.5\t12\nbusy{}-2\nplain\t4';
    expect(run('metric-sample-json', text)).toEqual([
      { name: 'jobs', labels: { queue: 'urgent' }, value: '3.5', timestamp: '12' },
      { name: 'busy', labels: {}, value: '-2' }, { name: 'plain', labels: {}, value: '4' },
    ]);
    expect(() => run('metric-sample-json', 'merged3')).toThrow(/sample value/);
  });
  it('serializes complete metric families with metadata before samples and a terminal LF', () => {
    const input = '#TYPE h histogram\n# HELP g A gauge\n# TYPE g gauge\nh_bucket{le="+Inf",host="a"} 6\ng{host="a"} 3\nh_sum{host="a"} 9\nh_count{host="a"} 6\n';
    const expected = '# TYPE h histogram\nh_bucket{le="+Inf",node="a"} 6\nh_sum{node="a"} 9\nh_count{node="a"} 6\n# HELP g A gauge\n# TYPE g gauge\ng{node="a"} 3\n';
    const output = run('metric-rename-label', input, 'host,node');
    expect(output).toBe(expected);
    expect(run('metric-extract-family', output, 'g')).toBe('# HELP g A gauge\n# TYPE g gauge\ng{node="a"} 3\n');
  });
  it('diffs the identity of series independently of value changes', () => {
    expect(run('metric-series-churn', pair)).toEqual({ added: [{ name: 'work_total', labels: { queue: 'c', node: 'y' } }],
      removed: [{ name: 'work_total', labels: { queue: 'b', node: 'y' } }] });
  });
  it('flags observed drops in typed counters', () => {
    expect(run('metric-counter-resets', pair)).toEqual([{ name: 'work_total', labels: { queue: 'a', node: 'x' }, before: '51', after: '10' }]);
    expect(run('metric-counter-resets', pair.replaceAll(' counter', ' gauge'))).toEqual([]);
  });
  it('checks cumulative buckets and top bucket count, independently for each label set', () => {
    const data = '# TYPE h histogram\nh_bucket{le="1"} 9\nh_bucket{le="+Inf"} 7\nh_count 8\nh_bucket{zone="s",le="0"} 2';
    expect(run('metric-histogram-audit', data).map(item => item.issue)).toEqual(['decreasing cumulative count', 'count differs from +Inf bucket', 'missing +Inf bucket', 'missing count series']);
  });
  it('rejects malformed series, metadata, labels, and snapshot boundaries', () => {
    for (const bad of ['x{foo="x",foo="y"} 1', 'x{key="bad\\g"} 2', 'x 1.2.3', '# TYPE x mystery', 'm{foo="x" 1']) {
      expect(() => run('metric-sample-json', bad)).toThrow();
    }
    expect(() => run('metric-series-churn', 'x 2')).toThrow(/two scrapes/);
  });
});

it('publishes 35 unique runnable examples', () => {
  expect(telemetryTools).toHaveLength(35);
  expect(new Set(telemetryTools.map(t => t.id)).size).toBe(35);
  for (const item of telemetryTools) expect(() => execute(item, item.example, item.parameter?.example ?? ''), item.id).not.toThrow();
});
