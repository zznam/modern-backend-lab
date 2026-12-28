import { mergeRuns, parseEvent, validSnapshot } from './operations-data.js';
import { connection, list, showHistory, showLoad, showObjectives } from './operations-view.js';

const snapshots = [
  { name: 'load', label: 'load', path: '/api/v1/ready' },
  { name: 'slo', label: 'objectives', path: '/api/v1/slo' },
  { name: 'history', label: 'history', path: '/api/experiments/history' },
].map(item => ({ ...item, state: 'loading', updated: 0 }));

let stream = 'Connecting…';
let source;
let retry;
let pending;
let readiness;
let runs = [];
let feed = [];
let paused = false;
let emptyFeed = 'Waiting for a run or job…';

function report() {
  connection(stream, snapshots, Boolean(pending), readiness);
}

async function update(section, request) {
  const { name, path } = section;
  try {
    const response = await fetch(path, { signal: request.controller.signal, cache: 'no-store' });
    const restricted = name !== 'load' && [401, 403].includes(response.status);
    const unavailable = name === 'load' && response.status === 503;
    if (!response.ok && !unavailable && !restricted) throw new Error('Snapshot unavailable');
    const data = restricted ? null : await response.json();
    if (request !== pending) return;
    if (!restricted && !validSnapshot(name, data)) throw new Error('Invalid snapshot');

    if (name === 'load') {
      readiness = data.status === 'READY' ? '' : data.status.toLowerCase();
      if (unavailable && data.status === 'DEGRADED') readiness = 'API unavailable';
      showLoad(data, unavailable);
    }
    if (name === 'slo') showObjectives(data);
    if (name === 'history') {
      runs = restricted ? [] : mergeRuns(request.arrivals, data.runs);
      showHistory(runs, restricted ? 'History requires operator access.' : undefined);
    }
    section.state = restricted ? 'restricted' : 'current';
    section.updated = restricted ? 0 : Date.now();
  } catch {
    if (request !== pending) return;
    section.state = 'stale';
    if (!section.updated && name === 'history' && !runs.length) showHistory([], 'History unavailable.');
  }
  report();
}

// Resolve each section independently. Only the most recent refresh can publish a result.
async function refresh() {
  if (pending || stream === 'Offline') return;
  const request = { controller: new AbortController(), arrivals: [] };
  pending = request;
  report();
  const timeout = setTimeout(() => request.controller.abort(), 7000);
  await Promise.all(snapshots.map(section => update(section, request)));
  clearTimeout(timeout);
  if (pending === request) {
    pending = undefined;
    report();
  }
}

function invalidate() {
  pending?.controller.abort();
  pending = undefined;
  for (const item of snapshots) if (item.state !== 'restricted') item.state = 'stale';
  report();
}

function renderFeed() {
  if (!paused) list('feed', feed, emptyFeed);
}

// Freeze only the visible list. Keep the stream cursor and its bounded buffer current.
const toggle = document.getElementById('toggle-feed');
toggle.addEventListener('click', () => {
  paused = !paused;
  toggle.textContent = paused ? 'Resume feed' : 'Pause feed';
  document.getElementById('feed-note').hidden = !paused;
  renderFeed();
});

function receive(topic, event) {
  const id = event.lastEventId;
  if (id && feed.some(entry => entry.id === id)) return;
  const entry = parseEvent(topic, event.data);
  if (!entry) return;
  feed = [{ ...entry, id }, ...feed].slice(0, 12);
  renderFeed();
  if (entry.run) {
    if (pending) pending.arrivals = mergeRuns([entry.run], pending.arrivals);
    runs = mergeRuns([entry.run], runs);
    showHistory(runs);
  }
}

function disconnect() {
  clearTimeout(retry);
  source?.close();
  source = undefined;
}

function connect() {
  disconnect();
  const current = new EventSource('/api/experiments/events');
  source = current;
  // A proxy can hold the initial request without ever opening or rejecting it.
  retry = setTimeout(() => {
    current.close();
    stream = 'Reconnecting…';
    report();
    retry = setTimeout(connect, 5000);
  }, 7000);
  current.onopen = () => {
    if (current !== source) return;
    clearTimeout(retry);
    const recovering = stream === 'Reconnecting…';
    stream = 'Connected';
    if (recovering) {
      invalidate();
      void refresh();
    } else report();
  };
  current.onerror = () => {
    if (current !== source) return;
    clearTimeout(retry);
    stream = 'Reconnecting…';
    report();
    // Let native reconnection retain Last-Event-ID unless the browser gave up.
    if (current.readyState === EventSource.CLOSED) retry = setTimeout(connect, 5000);
  };
  current.addEventListener('reset', () => {
    if (current !== source) return;
    feed = [];
    emptyFeed = 'History changed. Waiting for new events…';
    renderFeed();
    invalidate();
    void refresh();
  });
  for (const topic of ['run', 'job']) {
    current.addEventListener(topic, event => {
      if (source === current) receive(topic, event);
    });
  }
}

function offline() {
  disconnect();
  stream = 'Offline';
  invalidate();
}

function start() {
  if (!navigator.onLine) return offline();
  stream = 'Connecting…';
  connect();
  void refresh();
}

window.addEventListener('offline', offline);
window.addEventListener('online', start);
document.getElementById('refresh').addEventListener('click', refresh);
setInterval(refresh, 10_000);
start();
