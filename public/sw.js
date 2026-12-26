/// <reference lib="webworker" />
/**
 * Lets the pages open without a connection.
 *
 * `scripts/build-assets.mjs` fills in the next line, so this file changes with every version. Pages come
 * from the network whenever it answers: the saved copy is only for when it does not. Only files with a
 * hash in their name are used from the cache first. Requests that run something are never touched.
 */
const BUILD = { version: 'source', files: [] };

const workerScope = /** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (self));
const CACHE = 'backend-lab-' + BUILD.version;
const CATALOGS = ['/api/artifact-tools', '/api/workbench', '/api/playground'];
const saved = new Set(BUILD.files);

workerScope.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache =>
    // Pages must match the files saved with them, so skip the HTTP cache for anything without a hash.
    cache.addAll([...BUILD.files, ...CATALOGS].map(file => new Request(file, isHashed(file) ? {} : { cache: 'reload' })))));
});

workerScope.addEventListener('activate', event => {
  event.waitUntil(caches.keys()
    .then(names => Promise.all(names.filter(name => name.startsWith('backend-lab-') && name !== CACHE).map(name => caches.delete(name))))
    .then(() => workerScope.clients.claim()));
});

// The page sends this only after the visitor agrees to reload.
workerScope.addEventListener('message', event => { if (event.data === 'use-new-version') workerScope.skipWaiting(); });

function isHashed(path) { return /\.[0-9a-f]{10}\.(?:js|css|woff2)$/.test(path); }
const fromCache = path => caches.open(CACHE).then(cache => cache.match(path, { ignoreVary: true }));

async function networkFirst(request, path) {
  try {
    const response = await fetch(request);
    if (response.status < 500) return response;
    return await fromCache(path) ?? response;
  } catch (error) {
    const copy = await fromCache(path);
    if (copy) return copy;
    throw error;
  }
}

workerScope.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin) return;
  const path = request.mode === 'navigate' && url.pathname === '/' ? '/index.html' : url.pathname;
  if (saved.has(path) && isHashed(path)) event.respondWith(fromCache(path).then(copy => copy ?? fetch(request)));
  else if (saved.has(path) || CATALOGS.includes(path)) event.respondWith(networkFirst(request, path));
});
