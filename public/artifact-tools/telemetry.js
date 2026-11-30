import { tool, fail, parseJson } from './model.js';
import { spanTools } from './telemetry-spans.js';
import { metricTools } from './telemetry-metrics.js';

const exampleRows = [
  { timestamp: '2025-06-01T08:00:00Z', level: 'INFO', service: 'orders', requestId: 'r1', event: 'start', version: 'v1', message: 'Opening request' },
  { timestamp: '2025-06-01T08:00:02Z', level: 50, service: 'orders', requestId: 'r1', event: 'end', version: 'v2', message: 'Storage unavailable', error: { name: 'Timeout', stack: 'Timeout\n    at save (db.js:12:4)' } },
];
const lines = rows => rows.map(row => JSON.stringify(row)).join('\n');
const sample = lines(exampleRows);
const jsonLines = { format: 'ndjson' };
const parameter = (label, example) => ({ parameter: { label, example } });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function logs(source) {
  const result = [];
  for (const [i, line] of source.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let value;
    try { value = parseJson(line); } catch { fail('Line ' + (i + 1) + ' must be valid JSON within the nesting limit.'); }
    if (!isObject(value)) fail('Expected an object on line ' + (i + 1) + '.');
    result.push(value);
  }
  if (!result.length) fail('Provide one JSON log object per line.');
  return result;
}
function stringField(row, key) {
  if (!Object.hasOwn(row, key) || typeof row[key] !== 'string' || !row[key].trim()) fail('Expected nonempty text in ' + key + '.');
  return row[key];
}
function timestamp(row) {
  const value = stringField(row, 'timestamp');
  const match = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  const instant = Date.parse(value);
  if (!match || !Number.isFinite(instant) || new Date(match[1] + 'T00:00:00Z').toISOString().slice(0, 10) !== match[1]) {
    fail('Use ISO timestamps with a timezone and up to millisecond precision.');
  }
  return instant;
}
const levels = new Map([
  [10, 'trace'], [20, 'debug'], [30, 'info'], [40, 'warn'], [50, 'error'], [60, 'fatal'],
  ...['trace', 'debug', 'info', 'warn', 'error', 'fatal'].map(name => [name, name]),
  ['warning', 'warn'], ['critical', 'fatal'], ['information', 'info'],
]);
function severity(row) {
  const key = typeof row.level === 'string' ? row.level.trim().toLowerCase() : row.level;
  return levels.get(key) ?? fail('Unknown log level. Use named levels or numeric Pino levels from 10 through 60.');
}
function redact(value, names) {
  if (Array.isArray(value)) return value.map(item => redact(item, names));
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, names.has(key.toLowerCase()) ? '[REDACTED]' : redact(item, names)]));
}
const logTools = [
  tool('log-level-normalize', 'Normalize log severity', 'Normalize level names and numeric Pino levels in NDJSON log records.', sample,
    source => lines(logs(source).map(row => ({ ...row, level: severity(row) }))), jsonLines),

  tool('log-utc-timeline', 'Merge a UTC log timeline', 'Order NDJSON events by timestamp, normalize them to UTC, and keep ties in input order.', sample,
    source => lines(logs(source).map(row => ({ row, instant: timestamp(row) })).sort((a, b) => a.instant - b.instant)
      .map(({ row, instant }) => ({ ...row, timestamp: new Date(instant).toISOString() }))), jsonLines),

  tool('log-multiline', 'Reassemble multiline logs', 'Join indented continuation lines to the previous plain-text message. Blank lines separate messages.',
    'Worker failed\n    at processJob (queue.js:4:2)\nWorker restarted', source => {
      const messages = [];
      let current = null;
      for (const line of source.split(/\r?\n/)) {
        if (!line.trim()) { current = null; continue; }
        if (/^[\t ]/.test(line)) {
          if (!current) fail('A continuation line needs a preceding message.');
          current.push(line);
        } else { current = [line]; messages.push(current); }
      }
      return lines(messages.map(parts => ({ message: parts.join('\n') })));
    }, jsonLines),

  tool('log-redact-keys', 'Redact selected log fields', 'Replace values under exact case-insensitive key names throughout nested NDJSON objects and arrays.',
    lines([{ message: 'outgoing', headers: { authorization: 'sample-value' } }]), (source, param) => {
      const names = param.split(',').map(key => key.trim().toLowerCase());
      if (names.some(key => !key)) fail('Provide comma-separated field names.');
      const fields = new Set(names);
      return lines(logs(source).map(row => redact(row, fields)));
    }, { ...jsonLines, ...parameter('Field names', 'authorization,password') }),

  tool('log-request-transcript', 'Extract a request transcript', 'Select NDJSON entries whose requestId exactly matches the supplied ID, preserving source order.', sample,
    (source, param) => {
      if (!param.trim()) fail('Provide a request ID.');
      return lines(logs(source).filter(row => row.requestId === param));
    }, { ...jsonLines, ...parameter('Request ID', 'r1') }),

  tool('log-error-context', 'Extract error context', 'Keep error and fatal NDJSON entries with the preceding and following entry. Overlapping context appears once.', sample,
    source => {
      const rows = logs(source);
      const keep = new Set();
      rows.forEach((row, index) => {
        if (['error', 'fatal'].includes(severity(row))) for (let j = Math.max(0, index - 1); j <= Math.min(rows.length - 1, index + 1); j++) keep.add(j);
      });
      return lines(rows.filter((_, i) => keep.has(i)));
    }, jsonLines),

  tool('log-repeat-runs', 'Collapse consecutive log messages', 'Group adjacent NDJSON entries with identical service, severity, and message into runs with first and last record numbers.',
    lines([exampleRows[0], exampleRows[0], exampleRows[1]]), source => {
      const runs = [];
      logs(source).forEach((row, i) => {
        const service = stringField(row, 'service'), level = severity(row), message = stringField(row, 'message');
        const last = runs.at(-1);
        if (last && last.service === service && last.level === level && last.message === message) last.lastRecord = i + 1;
        else runs.push({ service, level, message, firstRecord: i + 1, lastRecord: i + 1 });
      });
      return runs;
    }),

  tool('log-error-families', 'Group exception call sites', 'Group NDJSON errors by error.name and first JavaScript stack frame, ignoring frame line and column numbers.', sample,
    source => {
      const groups = new Map();
      for (const row of logs(source)) {
        if (!row.error) continue;
        const name = stringField(row.error, 'name');
        const frame = stringField(row.error, 'stack').split(/\r?\n/).find(line => /^\s*at\s+/.test(line))?.trim().replace(/:\d+:\d+(?=\)?$)/, '');
        if (!frame) fail('An error stack needs a JavaScript "at" frame.');
        const key = JSON.stringify([name, frame]);
        const item = groups.get(key) ?? { name, frame, occurrences: 0 };
        item.occurrences++; groups.set(key, item);
      }
      return [...groups.values()];
    }),

  tool('log-clock-regressions', 'Find backward log timestamps', 'Compare each NDJSON timestamp to the preceding event from the same service in file order.', sample,
    source => {
      const findings = [], previous = new Map();
      logs(source).forEach((row, i) => {
        const service = stringField(row, 'service'), time = timestamp(row);
        const prior = previous.get(service);
        if (prior && time < prior.time) findings.push({ service, previousRecord: prior.record, backwardRecord: i + 1 });
        previous.set(service, { time, record: i + 1 });
      });
      return findings;
    }),

  tool('log-request-lifecycle', 'Audit request boundaries', 'Match start and end events by requestId in NDJSON order. Report unmatched or repeated boundaries.', sample,
    source => {
      const open = new Map(), findings = [];
      logs(source).forEach((row, i) => {
        if (row.event !== 'start' && row.event !== 'end') return;
        const requestId = stringField(row, 'requestId'), record = i + 1;
        if (row.event === 'start') {
          if (open.has(requestId)) findings.push({ requestId, record, issue: 'duplicate start' });
          else open.set(requestId, record);
        } else if (!open.delete(requestId)) findings.push({ requestId, record, issue: 'end without start' });
      });
      return [...findings, ...[...open].map(([requestId, record]) => ({ requestId, record, issue: 'start without end' }))];
    }),

  tool('log-release-markers', 'Locate release changes', 'Read service and version fields in NDJSON order and mark every observed change after the first version per service.', sample,
    source => {
      const versions = new Map(), changes = [];
      logs(source).forEach((row, i) => {
        const service = stringField(row, 'service'), version = stringField(row, 'version');
        if (versions.has(service) && versions.get(service) !== version) changes.push({ record: i + 1, service, from: versions.get(service), to: version });
        versions.set(service, version);
      });
      return changes;
    }),

  tool('log-incident-handoff', 'Build an incident handoff', 'Create a plain-text handoff with the UTC interval, observed services, and error or fatal log evidence from NDJSON.', sample,
    source => {
      const events = logs(source).map(row => ({ time: timestamp(row), service: stringField(row, 'service'), level: severity(row), message: stringField(row, 'message') }))
        .sort((a, b) => a.time - b.time);
      const stamp = e => new Date(e.time).toISOString();
      const evidence = events.filter(e => ['error', 'fatal'].includes(e.level));
      return ['Incident handoff', stamp(events[0]) + ' to ' + stamp(events.at(-1)), 'Services: ' + [...new Set(events.map(e => e.service))].join(', '),
        '', 'Error evidence', ...(evidence.length ? evidence.map(e => stamp(e) + ' ' + e.service + ' [' + e.level + '] ' + e.message) : ['No error or fatal events.'])].join('\n');
    }, { format: 'text' }),

  tool('log-strip-colors', 'Remove terminal colors', 'Strip ANSI SGR styling from plain-text console logs while preserving their text and line breaks.',
    '\u001b[31mERROR\u001b[0m retrying\nReady', source => source.replace(/\u001b\[[0-9;:]*m/g, ''), { format: 'text' }),
];

export const telemetryTools = [...logTools, ...spanTools, ...metricTools];
