import { fail, parseJson } from './model.js';

export const phaseNames = ['blocked', 'dns', 'connect', 'send', 'wait', 'receive'];
function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object.`);
  return value;
}
function string(value, label) {
  if (typeof value !== 'string' || !value.length) fail(`${label} must be a nonempty string.`);
  return value;
}
export function measurement(value, label, bytes = false) {
  if (value === undefined || value === -1) return null;
  if (!Number.isFinite(value) || value < 0 || (bytes && !Number.isSafeInteger(value))) fail(`${label} must be nonnegative, -1 or omitted.`);
  return value;
}
export function addBytes(a, b) {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) fail('Byte total exceeds the safe integer range. Use a smaller archive.');
  return sum;
}
const NS_PER_MS = 1_000_000n;
export const milliseconds = ns => Number(ns) / Number(NS_PER_MS);
export function nanoseconds(ms) {
  const [whole, fraction] = ms.toFixed(6).split('.');
  return BigInt(whole) * NS_PER_MS + BigInt(fraction);
}
// Keep absolute instants integral through sorting, subtraction and interval comparisons.
function stamp(raw) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(string(raw, 'startedDateTime'));
  if (!match || +match[2] > 23 || +match[3] > 59 || +match[4] > 59) fail('Use an ISO start timestamp with a timezone and up to nine fractional digits.');
  const midnight = new Date(match[1] + 'T00:00:00Z');
  const time = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}${match[6]}`);
  if (!Number.isFinite(time) || !Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== match[1]) fail('Invalid HAR start date or timezone.');
  return BigInt(time) * NS_PER_MS + BigInt((match[5] ?? '').padEnd(9, '0'));
}
export function httpUrl(raw, base) {
  let url;
  try { url = new URL(raw, base); } catch { return null; }
  return ['http:', 'https:'].includes(url.protocol) ? url : null;
}
export function readHar(source) {
  let doc;
  try { doc = parseJson(source); } catch { fail('Invalid HAR JSON. Check nesting and numbers.'); }
  const log = object(doc?.log, 'HAR log');
  if (log.version !== '1.2' || !Array.isArray(log.entries)) fail('Provide a HAR 1.2 log with an entries array.');
  if (log.entries.length > 4096) fail('Use at most 4096 HAR entries.');
  const rawPages = log.pages === undefined ? [] : log.pages;
  if (!Array.isArray(rawPages) || rawPages.length > 1024) fail('HAR pages must be an array of up to 1024 items.');
  const pageIds = new Map();
  const pages = rawPages.map((p, i) => {
    object(p, 'HAR page');
    const id = string(p.id, 'Page ID');
    if (pageIds.has(id)) fail('Page IDs must be unique.');
    pageIds.set(id, i + 1);
    const timings = object(p.pageTimings ?? {}, 'pageTimings');
    return { page: i + 1, startNs: stamp(p.startedDateTime), contentLoadMs: measurement(timings.onContentLoad, 'onContentLoad'), loadMs: measurement(timings.onLoad, 'onLoad') };
  });
  const entries = log.entries.map((raw, i) => {
    object(raw, 'HAR entry');
    const request = object(raw.request, 'HAR request'), response = object(raw.response, 'HAR response');
    const urlText = string(request.url, 'Request URL');
    let url;
    try { url = new URL(urlText); } catch { fail('Request URL must be absolute.'); }
    const origin = ['http:', 'https:'].includes(url.protocol) ? url.origin : null;
    const status = response.status;
    if (!Number.isInteger(status) || (status !== 0 && (status < 100 || status > 599))) fail('Response status must be an HTTP status or zero.');
    const durationMs = measurement(raw.time, 'Entry time');
    if (durationMs === null) fail('Entry time must be a known, nonnegative duration.');
    const timings = object(raw.timings, 'Entry timings');
    const phases = Object.fromEntries([...phaseNames, 'ssl'].map(key => [key, measurement(timings[key], key + ' time')]));
    const content = object(response.content ?? {}, 'Response content');
    return { entry: i + 1, page: pageIds.get(raw.pageref) ?? null, startNs: stamp(raw.startedDateTime), durationMs, origin, url, status, phases, content,
      method: string(request.method, 'HTTP method'), request, response, cache: object(raw.cache ?? {}, 'Cache'), connection: raw.connection };
  });
  const first = entries.reduce((earliest, e) => earliest === null || e.startNs < earliest ? e.startNs : earliest, null);
  for (const e of entries) {
    e.offsetNs = e.startNs - first;
    e.durationNs = nanoseconds(e.durationMs);
    e.endOffsetNs = e.offsetNs + e.durationNs;
    e.startMs = milliseconds(e.offsetNs);
    e.endMs = milliseconds(e.endOffsetNs);
  }
  return { entries, pages };
}
export function intervalCounts(entries) {
  const changes = new Map();
  for (const e of entries) {
    changes.set(e.offsetNs, (changes.get(e.offsetNs) ?? 0) + 1);
    changes.set(e.endOffsetNs, (changes.get(e.endOffsetNs) ?? 0) - 1);
  }
  let previous = null, active = 0, peak = 0;
  const spans = [];
  for (const [time, delta] of [...changes].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (previous !== null && previous < time) {
      if (spans.at(-1)?.active === active) spans.at(-1).end = time;
      else spans.push({ start: previous, end: time, active });
      peak = Math.max(peak, active);
    }
    previous = time;
    active += delta;
  }
  return { peak, spans };
}
export function concurrency(entries) {
  const { peak, spans } = intervalCounts(entries);
  return { peak, spans: spans.map(s => ({ startMs: milliseconds(s.start), endMs: milliseconds(s.end), active: s.active })) };
}
export function byKey(entries, keyOf) {
  const groups = new Map();
  for (const entry of entries) {
    const key = keyOf(entry);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  return groups;
}
