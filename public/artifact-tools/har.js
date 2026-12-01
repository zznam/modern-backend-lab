import { tool, fail } from './model.js';
import { addBytes, byKey, concurrency, httpUrl, intervalCounts, measurement, milliseconds, nanoseconds, phaseNames, readHar } from './har-reader.js';
import { harExample } from './har-example.js';

function har(id, title, description, run, options) {
  return tool('har-' + id, title, description, harExample, (source, parameter) => run(readHar(source), parameter), options);
}
const bytes = (v, label) => measurement(v, label, true);
const ordered = entries => [...entries].sort((a, b) => a.startNs < b.startNs ? -1 : a.startNs > b.startNs ? 1 : a.entry - b.entry);
const label = e => ({ entry: e.entry, origin: e.origin });
function byteTotals(entries, amount) {
  let knownBytes = 0, unknownEntries = 0;
  for (const e of entries) {
    const value = amount(e);
    if (value === null) unknownEntries++;
    else knownBytes = addBytes(knownBytes, value);
  }
  return { knownBytes, unknownEntries };
}
function mediaClass(raw) {
  const mime = String(raw ?? '').split(';', 1)[0].trim().toLowerCase();
  if (!mime) return 'unknown';
  if (mime === 'text/css') return 'stylesheet';
  if (['text/javascript', 'application/javascript', 'application/ecmascript', 'text/ecmascript'].includes(mime)) return 'script';
  if (mime === 'application/json' || mime.endsWith('+json')) return 'JSON';
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'HTML';
  const type = mime.split('/')[0];
  return ['image', 'font', 'video', 'audio', 'text'].includes(type) ? type : 'other';
}
function cacheState(cache, key) {
  if (!Object.hasOwn(cache, key)) return 'unreported';
  if (cache[key] === null) return 'absent';
  if (!cache[key] || typeof cache[key] !== 'object' || Array.isArray(cache[key])) fail('HAR cache state must be an object or null.');
  return 'present';
}
function protocol(raw) {
  const version = String(raw ?? '').trim().toLowerCase();
  if (['http/1.0', 'http/1.1'].includes(version)) return version.toUpperCase();
  if (['h2', 'h2c', 'http/2', 'http/2.0'].includes(version)) return 'HTTP/2';
  if (['h3', 'http/3', 'http/3.0'].includes(version)) return 'HTTP/3';
  return version ? 'other' : 'unknown';
}
// Split on commas outside quoted strings so private="field-a,field-b" remains one directive.
function cacheControl(headers) {
  if (headers === undefined) headers = [];
  if (!Array.isArray(headers)) fail('Response headers must be an array.');
  const directives = new Map();
  let reported = false;
  for (const h of headers) {
    if (typeof h?.name !== 'string' || typeof h.value !== 'string') fail('Header entries require name and value strings.');
    if (h.name.toLowerCase() !== 'cache-control') continue;
    reported = true;
    let quoted = false, escaped = false, from = 0;
    for (let i = 0; i <= h.value.length; i++) {
      const ch = h.value[i];
      if (i === h.value.length || (ch === ',' && !quoted)) {
        const part = h.value.slice(from, i).trim();
        const equals = part.indexOf('=');
        const key = (equals < 0 ? part : part.slice(0, equals)).trim().toLowerCase();
        if (['public', 'private', 'no-store', 'no-cache', 'max-age', 's-maxage', 'immutable'].includes(key)) {
          if (!directives.has(key)) directives.set(key, []);
          directives.get(key).push(equals < 0 ? '' : part.slice(equals + 1).trim());
        }
        from = i + 1;
      } else if (escaped) escaped = false;
      else if (quoted && ch === '\\') escaped = true;
      else if (ch === '"') quoted = !quoted;
    }
    if (quoted) fail('Unterminated quoted Cache-Control directive.');
  }
  const invalid = [];
  function age(key) {
    if (!directives.has(key)) return null;
    const values = directives.get(key);
    const match = /^(?:"(\d+)"|(\d+))$/.exec(values[0]);
    if (values.length !== 1 || !match || !Number.isSafeInteger(Number(match[1] ?? match[2]))) { invalid.push(key); return null; }
    return Number(match[1] ?? match[2]);
  }
  return { reported, public: directives.has('public'), private: directives.has('private'), noStore: directives.has('no-store'),
    noCache: directives.has('no-cache'), immutable: directives.has('immutable'), maxAgeSeconds: age('max-age'), sharedMaxAgeSeconds: age('s-maxage'), invalid };
}

export const harTools = [
  har('waterfall', 'Build a HAR request waterfall', 'Order requests by start time. Show offsets from the first request, elapsed time and status. Entry numbers refer to the original array.', ({ entries }) => ordered(entries).map(e => ({ ...label(e), page: e.page, startMs: e.startMs, endMs: e.endMs, durationMs: e.durationMs, status: e.status }))),

  har('concurrency', 'Measure concurrent HAR requests', 'Sweep half-open request intervals at nanosecond precision to report peak concurrency and the spans spent at each level. Zero-duration requests consume no time.', ({ entries }) => concurrency(entries)),

  har('origin-load', 'Account for payload by origin', 'Group request counts, summed request time and measured response-body bytes by scheme, host and port. Concurrent requests each contribute their own duration. Non-HTTP origins are grouped under null.', ({ entries }) => [...byKey(entries, e => e.origin)].map(([origin, group]) => ({ origin, requests: group.length,
    totalRequestMs: group.reduce((sum, e) => sum + e.durationMs, 0), responseBody: byteTotals(group, e => bytes(e.response.bodySize, 'Response body size')) }))),

  har('compression', 'Inspect reported compression savings', 'Compare explicitly reported compression savings with decoded content size. Negative savings indicate expansion. Unreported savings remain null, including for cached and bodyless responses.', ({ entries }) => entries.map(e => {
    const decodedBytes = bytes(e.content.size, 'Decoded size');
    const savedBytes = e.content.compression ?? null;
    if (savedBytes !== null && (!Number.isSafeInteger(savedBytes) || (decodedBytes !== null && savedBytes > decodedBytes))) fail('Compression savings must be a signed byte count no larger than decoded content.');
    return { ...label(e), decodedBytes, savedBytes, savingsPercent: savedBytes === null || !decodedBytes ? null : 100 * savedBytes / decodedBytes };
  })),

  har('failures', 'Triage unsuccessful HAR requests', 'Isolate client errors, server errors and status zero entries with no HTTP response. Sort each failure by its original request start.', ({ entries }) => ordered(entries).filter(e => !e.status || e.status >= 400).map(e => ({ ...label(e), status: e.status,
    outcome: !e.status ? 'no HTTP response' : e.status < 500 ? 'client error' : 'server error', startMs: e.startMs, durationMs: e.durationMs }))),

  har('cache-transitions', 'Inspect recorded cache transitions', 'Distinguish an absent cache entry from missing evidence before and after each request. Flag HTTP 304 responses separately from exporter cache state.', ({ entries }) => entries.map(e => ({ ...label(e), before: cacheState(e.cache, 'beforeRequest'), after: cacheState(e.cache, 'afterRequest'), notModified: e.status === 304 }))),

  har('content-mix', 'Profile decoded content by media class', 'Group HTML, JSON, scripts, stylesheets and other media by decoded byte totals. Unreported sizes are counted separately. MIME parameters are discarded.', ({ entries }) => [...byKey(entries, e => mediaClass(e.content.mimeType))].map(([mediaClass, group]) => ({ mediaClass, requests: group.length, decoded: byteTotals(group, e => bytes(e.content.size, 'Decoded size')) }))),

  har('page-milestones', 'Relate requests to page load milestones', 'For each numbered page, compare its recorded content/load milestones to the last associated response. Count requests starting at or after load. Unassociated requests are counted separately.', ({ pages, entries }) => {
    const groups = byKey(entries, e => e.page);
    return { pages: pages.map(page => {
      const group = groups.get(page.page) ?? [];
      let last = null, startedAtOrAfterLoad = 0;
      const load = page.loadMs === null ? null : page.startNs + nanoseconds(page.loadMs);
      for (const e of group) {
        const end = e.startNs + e.durationNs - page.startNs;
        if (last === null || end > last) last = end;
        if (load !== null && e.startNs >= load) startedAtOrAfterLoad++;
      }
      return { page: page.page, requests: group.length, contentLoadMs: page.contentLoadMs, loadMs: page.loadMs, lastResponseMs: last === null ? null : milliseconds(last),
        startedAtOrAfterLoad: load === null ? null : startedAtOrAfterLoad };
    }), unassociatedRequests: groups.get(null)?.length ?? 0 };
  }),

  har('connections', 'Inspect connection reuse in a capture', 'Group requests by reported connection identifier. Show request numbers, participating origins and peak overlap per connection. Group numbers replace raw identifiers.', ({ entries }) => {
    const groups = new Map();
    let unreported = 0;
    for (const e of entries) {
      if (e.connection === undefined || e.connection === null || e.connection === '') { unreported++; continue; }
      if (typeof e.connection !== 'string' && !Number.isSafeInteger(e.connection)) fail('Connection must be a string or an integer.');
      const key = String(e.connection);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    }
    return { connections: [...groups.values()].map((group, i) => ({ connection: i + 1, entries: group.map(e => e.entry),
      origins: [...new Set(group.map(e => e.origin))], peakConcurrent: concurrency(group).peak })), unreported };
  }),

  har('timing-balance', 'Reconcile HAR phase timings', 'Compare reported elapsed time with the known blocked, DNS, connect, send, wait and receive phases. TLS is a component of connect. A residual may reflect missing measurements or rounding.', ({ entries }) => entries.map(e => {
    const unmeasured = phaseNames.filter(key => e.phases[key] === null);
    const measuredMs = phaseNames.reduce((sum, key) => sum + (e.phases[key] ?? 0), 0);
    return { entry: e.entry, measuredMs, elapsedMs: e.durationMs, residualMs: e.durationMs - measuredMs, unmeasured, tlsWithinConnectMs: e.phases.ssl };
  })),

  har('wait-percentiles', 'Compare response wait percentiles', 'Compute nearest-rank p50 and p95 of the reported wait phase per origin. This measures waiting after send, excluding pre-request setup.', ({ entries }) => [...byKey(entries, e => e.origin)].map(([origin, group]) => {
    const waits = group.map(e => e.phases.wait).filter(v => v !== null).sort((a, b) => a - b);
    const rank = p => waits.length ? waits[Math.ceil(waits.length * p) - 1] : null;
    return { origin, measured: waits.length, unknown: group.length - waits.length, p50Ms: rank(0.5), p95Ms: rank(0.95) };
  })),

  har('redirects', 'Map redirect destinations', 'Resolve relative HTTP redirect locations to origin and classify same-origin or cross-origin hops for 301, 302, 303, 307 and 308. A redirect need not have been followed.', ({ entries }) => entries.filter(e => [301, 302, 303, 307, 308].includes(e.status)).map(e => {
    const target = typeof e.response.redirectURL === 'string' && e.response.redirectURL.trim() ? httpUrl(e.response.redirectURL, e.url) : null;
    return { ...label(e), status: e.status, destinationOrigin: target?.origin ?? null, route: !target || !e.origin ? 'unknown' : target.origin === e.origin ? 'same-origin' : 'cross-origin' };
  })),

  har('repeated-gets', 'Find repeatedly requested GET URLs', 'Group repeated HTTP(S) GETs by absolute URL, including the query and excluding fragments. Show only entry numbers and origin. A repeat can be intentional.', ({ entries }) => {
    const gets = entries.filter(e => e.method === 'GET' && e.origin !== null);
    const groups = byKey(gets, e => { const url = new URL(e.url); url.hash = ''; return url.href; });
    return [...groups.values()].filter(g => g.length > 1).map(group => ({ origin: group[0].origin, entries: group.map(e => e.entry),
      responseBody: byteTotals(group, e => bytes(e.response.bodySize, 'Response body size')) }));
  }),

  har('header-overhead', 'Measure HTTP header overhead', 'Compute request and response header shares using only entries with both header and body byte measurements for that direction. Excludes transport framing.', ({ entries }) => ['request', 'response'].map(direction => {
    let headerBytes = 0, bodyBytes = 0, measured = 0;
    for (const e of entries) {
      const header = bytes(e[direction].headersSize, 'Header size'), body = bytes(e[direction].bodySize, 'Body size');
      if (header === null || body === null) continue;
      measured++; headerBytes = addBytes(headerBytes, header); bodyBytes = addBytes(bodyBytes, body);
    }
    const total = addBytes(headerBytes, bodyBytes);
    return { direction, measured, excluded: entries.length - measured, headerBytes, bodyBytes, headerPercent: total ? 100 * headerBytes / total : null };
  })),

  har('download-rate', 'Estimate response transfer goodput', 'Divide reported response-body bytes by receive time to estimate decimal Mbit/s per request. A missing byte count or a zero or unmeasured receive interval yields null.', ({ entries }) => entries.map(e => {
    const bodyBytes = bytes(e.response.bodySize, 'Response body size'), receiveMs = e.phases.receive;
    const megabitsPerSecond = bodyBytes === null || !receiveMs ? null : bodyBytes * 0.008 / receiveMs;
    if (megabitsPerSecond !== null && !Number.isFinite(megabitsPerSecond)) fail('Transfer rate exceeds the numerical range.');
    return { ...label(e), bodyBytes, receiveMs, megabitsPerSecond };
  })),

  har('protocols', 'Summarize negotiated HTTP versions', 'Group requests by the response HTTP version. Count measured connection identifiers per version and distinguish entries without one.', ({ entries }) => [...byKey(entries, e => protocol(e.response.httpVersion))].map(([protocol, group]) => {
    const reported = group.filter(e => e.connection != null && e.connection !== '');
    return { protocol, requests: group.length, distinctReportedConnections: new Set(reported.map(e => String(e.connection))).size, missingConnection: group.length - reported.length };
  })),

  har('cache-policy', 'Read response Cache-Control policies', 'Extract recognized storage and revalidation flags and explicit max-age/s-maxage in seconds. Duplicate or invalid ages are marked. This worksheet shows directives, excluding cacheability decisions.', ({ entries }) => entries.map(e => ({ ...label(e), ...cacheControl(e.response.headers) }))),

  har('network-quiet', 'Locate an observed network quiet window', 'Find the earliest uninterrupted span within the capture at or below a chosen active-request count. No idle period is assumed after the final response.', ({ entries }, parameter) => {
    const match = /^\s*(\d{1,4})\s*,\s*(\d{1,9})\s*$/.exec(parameter);
    if (!match || +match[2] === 0) fail('Enter maximum active requests and a positive window in ms, separated by a comma.');
    const maximum = +match[1], window = nanoseconds(+match[2]);
    let start = null;
    for (const span of intervalCounts(entries).spans) {
      if (span.active > maximum) { start = null; continue; }
      start ??= span.start;
      if (span.end - start >= window) return { startMs: milliseconds(start), endMs: milliseconds(start + window) };
    }
    return null;
  }, { parameter: { label: 'Maximum active requests, window (ms)', example: '0, 50' } }),
];
