const byId = id => document.getElementById(id);
const set = (id, value) => { byId(id).textContent = value; };
const time = value => new Date(value).toLocaleTimeString();
const fraction = value => value == null ? '—' : (100 * value).toFixed(2) + '%';
const burn = window => window?.requests ? window.burnRate + '×' : '—';
let connected = false;
let fresh = false;
let pending;
let source;
let runs = [];
let feed = [];

function connection() {
  const stale = !connected || !fresh;
  const message = stale ? 'Stale · reconnecting…' : 'Live';
  // Announce transitions only. The event lists are deliberately outside the live region.
  if (byId('connection').textContent !== message) set('connection', message);
  byId('connection').classList.toggle('stale', stale);
}

function list(id, rows, empty) {
  const elements = rows.map(({ at, text }) => {
    const item = document.createElement('li');
    const stamp = document.createElement('time');
    stamp.dateTime = at;
    stamp.textContent = time(at);
    item.append(stamp, text);
    return item;
  });
  if (!elements.length) {
    const item = document.createElement('li');
    item.textContent = empty;
    elements.push(item);
  }
  byId(id).replaceChildren(...elements);
}

function renderHistory() {
  list('runs', runs.map(run => ({
    at: run.finishedAt, text: run.experimentId + ' · ' + run.outcome + ' · ' + run.durationMs + ' ms',
  })), 'No runs yet.');
}

function objectives(slo) {
  set('since', 'Observed since ' + new Date(slo.observedSince).toLocaleString());
  set('target', 'Under ' + slo.latency.targetMs + ' ms');
  byId('windows').replaceChildren(...slo.windows.map(window => {
    const latency = slo.latency.windows.find(item => item.window === window.window);
    const row = document.createElement('tr');
    const values = [window.window, fraction(window.availability), burn(window), fraction(latency?.fractionUnderTarget), burn(latency)];
    values.forEach((value, index) => {
      const cell = document.createElement(index ? 'td' : 'th');
      if (!index) cell.scope = 'row';
      cell.textContent = value;
      row.append(cell);
    });
    return row;
  }));
}

async function read(path, signal) {
  const response = await fetch(path, { signal, cache: 'no-store' });
  if (path === '/api/v1/slo' && [401, 403].includes(response.status)) return null;
  if (!response.ok && !(response.status === 503 && path.endsWith('/ready'))) throw new Error('Snapshot unavailable');
  return response.json();
}

async function refresh() {
  if (pending) return;
  const request = new AbortController();
  pending = request;
  const timeout = setTimeout(() => request.abort(), 7000);
  const previous = runs;
  try {
    const [ready, slo, recent] = await Promise.all(['/api/v1/ready', '/api/v1/slo', '/api/experiments/history']
      .map(path => read(path, request.signal)));
    if (request.signal.aborted) return;
    set('active', ready.load.activeExperiments);
    set('queued', ready.load.queuedJobs);
    set('lag', ready.load.eventLoopLagMs + ' ms');
    set('ready', ready.status);
    if (slo) objectives(slo);
    else {
      byId('windows').replaceChildren();
      set('since', 'Service objectives require operator access.');
    }
    if (previous === runs) runs = recent.runs.slice(0, 10);
    renderHistory();
    set('updated', 'Last snapshot at ' + time(Date.now()) + ' · refreshes every 10 seconds');
    fresh = true;
  } catch {
    if (pending === request) fresh = false;
  } finally {
    clearTimeout(timeout);
    if (pending === request) pending = undefined;
    connection();
  }
}

function resync() {
  pending?.abort();
  pending = undefined;
  fresh = false;
  void refresh();
}

function connect() {
  source?.close();
  source = new EventSource('/api/experiments/events');
  source.onopen = () => { connected = true; resync(); };
  source.onerror = () => {
    connected = false;
    connection();
    if (source.readyState === EventSource.CLOSED) setTimeout(connect, 3000);
  };
  source.addEventListener('reset', () => {
    feed = [];
    list('feed', feed, 'History changed. Waiting for new events…');
    resync();
  });
  for (const topic of ['run', 'job']) {
    source.addEventListener(topic, event => {
      const data = JSON.parse(event.data);
      feed = [{ at: new Date().toISOString(), text: topic + ' · ' + data.experimentId + ' · ' + (data.outcome ?? data.status) }, ...feed].slice(0, 12);
      list('feed', feed);
      if (topic === 'run') {
        runs = [data, ...runs].slice(0, 10);
        renderHistory();
      }
    });
  }
}

window.addEventListener('offline', () => { connected = false; connection(); });
window.addEventListener('online', connect);
setInterval(refresh, 10000);
connect();
void refresh();
