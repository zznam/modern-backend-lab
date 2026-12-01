function entry(start, time, path, status, body, extra = {}) {
  return { pageref: 'page_1', startedDateTime: `2026-01-12T10:00:00.${start}Z`, time,
    request: { method: 'GET', url: `https://store.example${path}`, httpVersion: 'HTTP/2', cookies: [], headers: [], queryString: [], headersSize: 65, bodySize: 0 },
    response: { status, statusText: '', httpVersion: 'HTTP/2', cookies: [], headers: [{ name: 'Cache-Control', value: 'public, max-age=120' }],
      content: { size: body * 2, compression: body, mimeType: 'application/json' }, redirectURL: status === 302 ? '/items' : '', headersSize: 90, bodySize: body },
    cache: {}, timings: { blocked: 0, dns: -1, connect: -1, send: 1, wait: time - 3, receive: 2 }, connection: '12', ...extra };
}
export const harExample = JSON.stringify({ log: { version: '1.2', creator: { name: 'Lab capture', version: '1' },
  pages: [{ id: 'page_1', title: 'Store', startedDateTime: '2026-01-12T10:00:00Z', pageTimings: { onContentLoad: 110, onLoad: 165 } }],
  entries: [entry('000', 30, '/catalog', 302, 0), entry('035', 95, '/items', 200, 1500, { cache: { beforeRequest: null, afterRequest: { lastAccess: '2026-01-12T10:00:00Z', eTag: 'a', hitCount: 0 } } }), entry('220', 20, '/items', 503, 128)] } });
