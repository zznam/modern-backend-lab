import { describe, expect, it } from 'vitest';
import { harTools } from '../public/artifact-tools/har.js';
import { execute } from '../public/artifact-tools/model.js';

const tools = new Map(harTools.map(t => [t.id.slice(4), t]));
const archive = (entries, pages) => ({ log: { version: '1.2', entries, ...(pages && { pages }) } });
const stamp = ms => `2025-05-12T10:00:00.${String(ms).padStart(3, '0')}Z`;
function entry(start, duration, status = 200) {
  return { startedDateTime: stamp(start), time: duration,
    request: { method: 'GET', url: 'https://u:password@cdn.example/a?session=sensitivetoken', headersSize: 10, bodySize: 0 },
    response: { status, httpVersion: 'h2', content: { size: 80, mimeType: 'application/json', text: 'privatebody' }, bodySize: 50, headersSize: 25 },
    timings: { send: 1, wait: Math.max(duration - 2, 0), receive: 1 } };
}
function run(id, doc, param = '') { return JSON.parse(execute(tools.get(id), JSON.stringify(doc), param)); }

it('runs all eighteen examples and keeps raw captured data out of their reports', () => {
  expect(tools.size).toBe(18);
  const a = entry(0, 20, 302);
  a.response.headers = [{ name: 'Set-Cookie', value: 'u=cookiesentinel' }, { name: 'Cache-Control', value: 'private="x-secretsentinel,x-v"' }];
  a.response.redirectURL = '/privatepaths/sensitivetoken'; a.cache = { beforeRequest: { eTag: 'etagsecret' } };
  a.pageref = 'privatepagevalue'; a.connection = 'privateconnectionvalue';
  const page = { id: a.pageref, title: 'pagetitleprivate', startedDateTime: stamp(0) };
  const doc = archive([a, a], [page]);
  for (const definition of tools.values()) {
    const parameter = definition.parameter?.example ?? '';
    expect(() => JSON.parse(execute(definition, definition.example, parameter))).not.toThrow();
    const output = execute(definition, JSON.stringify(doc), parameter);
    expect(output).not.toMatch(/password|privatepaths|sensitivetoken|cookiesentinel|secretsentinel|etagsecret|privatebody|privatepagevalue|privateconnectionvalue|pagetitleprivate/);
  }
});

it('rejects malformed captures without echoing a private URL or JSON excerpt', () => {
  expect(() => run('waterfall', { log: { version: '1.1', entries: [] } })).toThrow(/HAR 1.2/);
  expect(() => run('waterfall', archive([{}]))).toThrow(/HAR request/);
  const a = entry(0, 10);
  a.startedDateTime = '2025-02-30T12:00:00Z';
  expect(() => run('waterfall', archive([a]))).toThrow(/start date/);
  a.startedDateTime = '2025-01-01T12:00:00';
  expect(() => run('waterfall', archive([a]))).toThrow(/timezone/);
  a.startedDateTime = stamp(0); a.request.url = 'bogus/sensitivetoken';
  expect(() => run('waterfall', archive([a]))).toThrow(/^Request URL must be absolute\.$/);
  expect(() => execute(tools.get('waterfall'), '{"sensitivetoken":')).toThrow(/^Invalid HAR JSON\./);
  a.request.url = 'https://example.org'; a.time = -1;
  expect(() => run('waterfall', archive([a]))).toThrow(/known, nonnegative duration/);
});

describe('HAR timing and transfer reports', () => {
  it('sorts waterfall entries by absolute start, preserves fractional milliseconds, and excludes URL credentials', () => {
    const a = entry(0, 4), b = entry(0, 2);
    a.startedDateTime = '2025-05-12T12:00:00.000250+02:00'; b.startedDateTime = '2025-05-12T10:00:00.000125Z';
    const rows = run('waterfall', archive([a, b]));
    expect(rows.map(v => [v.entry, v.origin, v.startMs, v.endMs])).toEqual([[2, 'https://cdn.example', 0, 2], [1, 'https://cdn.example', 0.125, 4.125]]);
    a.request.url = 'data:text/plain,myprivatetext';
    expect(run('waterfall', archive([a]))[0].origin).toBeNull();
  });

  it('sweeps overlaps, coalesces simultaneous boundaries, and ignores zero-length occupancy', () => {
    const doc = archive([entry(10, 10), entry(15, 13), entry(20, 5), entry(30, 0)]);
    expect(run('concurrency', doc)).toEqual({ peak: 2, spans: [{ startMs: 0, endMs: 5, active: 1 }, { startMs: 5, endMs: 15, active: 2 },
      { startMs: 15, endMs: 18, active: 1 }, { startMs: 18, endMs: 20, active: 0 }] });
    expect(run('concurrency', archive([]))).toEqual({ peak: 0, spans: [] });
    const first = entry(0, 0.1), second = entry(0, 0.2), third = entry(0, 0.3);
    second.startedDateTime = '2025-05-12T10:00:00.0001Z'; third.startedDateTime = '2025-05-12T10:00:00.0003Z';
    expect(run('concurrency', archive([first, second, third]))).toEqual({ peak: 1, spans: [{ startMs: 0, endMs: 0.6, active: 1 }] });
  });

  it('accounts known body bytes separately from missing sizes, preserving ports and schemes', () => {
    const a = entry(0, 4), b = entry(2, 3), c = entry(4, 2);
    b.response.bodySize = -1; c.request.url = 'http://cdn.example:8080';
    expect(run('origin-load', archive([a, b, c]))).toEqual([{ origin: 'https://cdn.example', requests: 2, totalRequestMs: 7, responseBody: { knownBytes: 50, unknownEntries: 1 } },
      { origin: 'http://cdn.example:8080', requests: 1, totalRequestMs: 2, responseBody: { knownBytes: 50, unknownEntries: 0 } }]);
  });

  it('preserves signed compression savings and omits speculative savings for a bodyless response', () => {
    const a = entry(0, 20), b = entry(4, 5, 304), c = entry(6, 7);
    a.response.content.compression = -1; b.response.bodySize = 0; c.response.content.compression = 40;
    expect(run('compression', archive([a, b, c])).map(r => [r.savedBytes, r.savingsPercent])).toEqual([[-1, -1.25], [null, null], [40, 50]]);
    c.response.content.compression = 81;
    expect(() => run('compression', archive([c]))).toThrow(/no larger than decoded/);
  });

  it('triages status zero, 4xx and 5xx in start order', () => {
    const rows = run('failures', archive([entry(10, 5, 503), entry(0, 1, 0), entry(3, 2, 404), entry(5, 2, 302)]));
    expect(rows.map(r => [r.entry, r.outcome])).toEqual([[2, 'no HTTP response'], [3, 'client error'], [1, 'server error']]);
  });

  it('separates absence, unknown and presence of cache entries from a 304 response', () => {
    const a = entry(0, 2, 304), b = entry(4, 4);
    a.cache = { beforeRequest: {}, afterRequest: null }; b.cache = { afterRequest: {} };
    expect(run('cache-transitions', archive([a, b])).map(r => [r.before, r.after, r.notModified])).toEqual([['present', 'absent', true], ['unreported', 'present', false]]);
    b.cache.afterRequest = 42;
    expect(() => run('cache-transitions', archive([b]))).toThrow(/cache state/);
  });

  it('groups content into safe fixed classes and counts missing decoded sizes', () => {
    const a = entry(0, 10), b = entry(3, 5), c = entry(4, 15);
    a.response.content.mimeType = 'Application/Problem+JSON; charset=utf-8'; b.response.content.size = -1;
    c.response.content.mimeType = 'text/javascript; charset=utf-8';
    expect(run('content-mix', archive([a, b, c]))).toEqual([{ mediaClass: 'JSON', requests: 2, decoded: { knownBytes: 80, unknownEntries: 1 } },
      { mediaClass: 'script', requests: 1, decoded: { knownBytes: 80, unknownEntries: 0 } }]);
  });

  it('measures page-relative end times and counts entries starting at the load boundary', () => {
    const page = { id: 'a', startedDateTime: stamp(10), pageTimings: { onContentLoad: -1, onLoad: 10 } };
    const a = entry(0, 12), b = entry(20, 20), c = entry(15, 5); a.pageref = b.pageref = 'a';
    expect(run('page-milestones', archive([a, b, c], [page]))).toEqual({ pages: [{ page: 1, requests: 2, contentLoadMs: null, loadMs: 10, lastResponseMs: 30, startedAtOrAfterLoad: 1 }], unassociatedRequests: 1 });
    expect(() => run('page-milestones', archive([], [page, page]))).toThrow(/unique/);
    const fractional = { id: 'p', startedDateTime: '2025-05-12T10:00:00.0001Z', pageTimings: { onLoad: 0.2 } };
    const initial = entry(0, 0.2), atLoad = entry(0, 1);
    initial.pageref = atLoad.pageref = 'p'; initial.startedDateTime = fractional.startedDateTime;
    atLoad.startedDateTime = '2025-05-12T10:00:00.0003Z';
    const trace = archive([initial, atLoad], [fractional]);
    expect(run('page-milestones', trace).pages[0]).toMatchObject({ startedAtOrAfterLoad: 1, lastResponseMs: 1.2 });
    expect(run('concurrency', trace)).toEqual({ peak: 1, spans: [{ startMs: 0, endMs: 1.2, active: 1 }] });
  });

  it('groups a reused connection across origins and separates entries without an identifier', () => {
    const a = entry(0, 20), b = entry(10, 20), c = entry(15, 4); a.connection = b.connection = '10'; b.request.url = 'https://assets.example/app';
    expect(run('connections', archive([a, b, c]))).toEqual({ connections: [{ connection: 1, entries: [1, 2], origins: ['https://cdn.example', 'https://assets.example'], peakConcurrent: 2 }], unreported: 1 });
  });

  it('reconciles optional missing timings and includes TLS only through its connect phase', () => {
    const a = entry(2, 40); a.timings = { send: 1, wait: 20, receive: 1, dns: -1, connect: 15, ssl: 10 };
    expect(run('timing-balance', archive([a]))[0]).toEqual({ entry: 1, measuredMs: 37, elapsedMs: 40, residualMs: 3, unmeasured: ['blocked', 'dns'], tlsWithinConnectMs: 10 });
    a.timings.connect = -2;
    expect(() => run('timing-balance', archive([a]))).toThrow(/connect time/);
  });

  it('calculates nearest-rank response waits from measured values, including real zero waits', () => {
    const values = [105, -1, 0, 7, 2].map((v, i) => { const e = entry(i, 110); e.timings.wait = v; return e; });
    expect(run('wait-percentiles', archive(values))[0]).toMatchObject({ measured: 4, unknown: 1, p50Ms: 2, p95Ms: 105 });
  });

  it('resolves relative and cross-origin redirect locations without guessing a followed request', () => {
    const values = ['/login?token=sensitivetoken', 'https://someone:password@other.test/r', '', 'data:text/plain,hi'].map((v, i) => { const e = entry(i, 1, 307); e.response.redirectURL = v; return e; });
    expect(run('redirects', archive([...values, entry(1, 2, 304)])).map(r => [r.route, r.destinationOrigin])).toEqual([['same-origin', 'https://cdn.example'], ['cross-origin', 'https://other.test'], ['unknown', null], ['unknown', null]]);
  });

  it('groups only identical HTTP GETs, including queries and excluding fragments', () => {
    const a = entry(0, 4), b = entry(1, 4), c = entry(2, 4), d = entry(3, 4);
    b.request.url += '#extra'; c.request.url += '2'; d.request.method = 'POST';
    expect(run('repeated-gets', archive([a, b, c, d]))).toEqual([{ origin: 'https://cdn.example', entries: [1, 2], responseBody: { knownBytes: 100, unknownEntries: 0 } }]);
  });

  it('requires comparable header/body measurements per direction before computing overhead', () => {
    const a = entry(0, 5), b = entry(0, 10); b.response.headersSize = -1; a.request.bodySize = -1;
    const rows = run('header-overhead', archive([a, b]));
    expect(rows[0]).toEqual({ direction: 'request', measured: 1, excluded: 1, headerBytes: 10, bodyBytes: 0, headerPercent: 100 });
    expect(rows[1]).toEqual({ direction: 'response', measured: 1, excluded: 1, headerBytes: 25, bodyBytes: 50, headerPercent: 100 / 3 });
  });

  it('reports decimal Mbit/s and marks unmeasured or zero receive intervals', () => {
    const a = entry(0, 10), b = entry(0, 5), c = entry(1, 8);
    a.response.bodySize = 25000; a.timings.receive = 5; b.timings.receive = 0; c.response.bodySize = -1;
    expect(run('download-rate', archive([a, b, c])).map(r => r.megabitsPerSecond)).toEqual([40, null, null]);
  });

  it('normalizes response protocol spellings while counting only reported connection IDs', () => {
    const a = entry(0, 10), b = entry(0, 2), c = entry(1, 5); a.connection = 'm'; b.response.httpVersion = 'HTTP/2.0'; c.response.httpVersion = 'h3';
    expect(run('protocols', archive([a, b, c]))).toEqual([{ protocol: 'HTTP/2', requests: 2, distinctReportedConnections: 1, missingConnection: 1 },
      { protocol: 'HTTP/3', requests: 1, distinctReportedConnections: 0, missingConnection: 1 }]);
  });

  it('parses case-insensitive Cache-Control fields, quoted commas, explicit zero and invalid duplicate ages', () => {
    const a = entry(0, 10); a.response.headers = [{ name: 'cache-control', value: 'private="A,no-store", MAX-AGE="0", s-maxage=40' }, { name: 'Cache-Control', value: 's-maxage=8, immutable' }];
    expect(run('cache-policy', archive([a]))[0]).toMatchObject({ reported: true, private: true, immutable: true, noStore: false, maxAgeSeconds: 0, sharedMaxAgeSeconds: null, invalid: ['s-maxage'] });
    expect(run('cache-policy', archive([entry(0, 5)]))[0].reported).toBe(false);
  });

  it('finds quiet windows across changing eligible levels and never extrapolates beyond the final response', () => {
    const doc = archive([entry(0, 10), entry(2, 3), entry(20, 3)]);
    expect(run('network-quiet', doc, '1,14')).toEqual({ startMs: 5, endMs: 19 });
    expect(run('network-quiet', doc, '0,10')).toEqual({ startMs: 10, endMs: 20 });
    expect(run('network-quiet', doc, '0,11')).toBeNull();
    expect(() => run('network-quiet', doc, '1,0')).toThrow(/positive window/);
  });
});
