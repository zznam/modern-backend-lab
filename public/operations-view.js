const byId = id => document.getElementById(id);
const time = value => new Date(value).toLocaleTimeString();
// The tracker reports six decimal places. Rounding 0.999999 to 100% hides real errors.
const percent = new Intl.NumberFormat('en-US', {
  style: 'percent', minimumFractionDigits: 2, maximumFractionDigits: 4,
}).format;

function set(id, value, warning = false) {
  const node = byId(id);
  // Only transitions belong in the live region. Timestamps and events are outside it.
  if (node.textContent !== String(value)) node.textContent = value;
  node.classList.toggle('warning', warning);
}

export function connection(stream, snapshots, busy, readiness) {
  const stale = snapshots.filter(item => item.state === 'stale');
  const loading = snapshots.some(item => item.state === 'loading');
  let message = 'Live';
  if (stream === 'Offline') message = 'Stale · offline';
  else if (stream === 'Reconnecting…') message = 'Stale · reconnecting…';
  else if (stale.length) message = 'Stale · ' + stale.map(item => item.label).join(', ');
  else if (loading || stream !== 'Connected') message = 'Connecting…';
  else if (readiness) message = 'Live · ' + readiness;
  const cadence = 'Snapshots refresh every 10 seconds.';
  if (stream === 'Offline') set('updated', 'Updates will resume when you are back online.');
  else if (stream === 'Reconnecting…') set('updated', cadence + ' Retrying the live feed.');
  else set('updated', cadence + ' Events arrive as they happen.');
  set('connection', message, message !== 'Live');
  set('feed-state', stream, stream !== 'Connected');
  byId('refresh').setAttribute('aria-disabled', String(busy || stream === 'Offline'));
  set('refresh', busy ? 'Refreshing…' : 'Refresh now');
  for (const { name, state, updated } of snapshots) {
    let label = 'Loading…';
    if (state === 'restricted') label = 'Access required';
    if (state === 'current') label = 'Updated ' + time(updated);
    if (state === 'stale') label = updated ? 'Stale · last updated ' + time(updated) : 'Unavailable · retrying';
    set(name + '-state', label, state === 'stale');
  }
}

export function showLoad({ load, status, adapters }, unavailable) {
  set('active', load.activeExperiments);
  set('queued', load.queuedJobs);
  set('lag', load.eventLoopLagMs + ' ms');
  set('ready', status, status !== 'READY');
  let note = '';
  if (unavailable) note = status === 'OVERLOADED' ? 'API overloaded. Try again shortly.' : 'API unavailable.';
  else if (status === 'DEGRADED') note = 'The API is still serving requests.';
  set('readiness-note', note, status !== 'READY');
  const modes = { DISCONNECTED: 'disconnected', CONNECTED: 'connected', FALLBACK_READY: 'simulated' };
  const services = [['postgres', 'PostgreSQL'], ['redis', 'Redis']];
  set('adapters', services.filter(([key]) => adapters?.[key])
    .map(([key, name]) => name + ' ' + (modes[adapters[key].status] ?? 'unknown')).join(' · '));
}

function showBudget(id, label, budget) {
  const target = budget.targetMs ? ' under ' + budget.targetMs + ' ms' : '';
  set(id + '-goal', label + ' goal · ' + percent(budget.objective) + target);
  const hasSamples = budget.windows.find(item => item.window === '6h')?.requests;
  const warnings = [];
  if (budget.alerts?.fastBurn) warnings.push('Fast burn');
  if (budget.alerts?.slowBurn) warnings.push('Slow burn');
  const text = hasSamples ? percent(budget.errorBudgetRemaining) + ' of the 6h budget left' : 'No samples in 6h';
  set(id + '-budget', [text, ...warnings].join(' · '), warnings.length > 0);
}

function measurement(row, sample, fraction) {
  const value = document.createElement('td');
  const burn = document.createElement('td');
  value.textContent = sample?.requests ? percent(fraction) : '—';
  burn.textContent = sample?.requests ? sample.burnRate + '×' : '—';
  if (sample?.requests) {
    const count = document.createElement('small');
    count.textContent = sample.requests.toLocaleString() + (sample.requests === 1 ? ' request' : ' requests');
    value.append(count);
    burn.classList.toggle('warning', sample.burnRate > 1);
  }
  row.append(value, burn);
}

export function showObjectives(slo) {
  byId('slo-details').hidden = !slo;
  if (!slo) {
    byId('windows').replaceChildren();
    set('since', 'Service objectives require operator access.');
    set('target', 'Latency');
    for (const id of ['availability-goal', 'availability-budget', 'latency-goal', 'latency-budget']) set(id, '');
    return;
  }
  set('since', 'Observed since ' + new Date(slo.observedSince).toLocaleString());
  set('target', 'Under ' + slo.latency.targetMs + ' ms');
  showBudget('availability', 'Availability', slo);
  showBudget('latency', 'Latency', slo.latency);
  byId('windows').replaceChildren(...slo.windows.map(sample => {
    const latency = slo.latency.windows.find(item => item.window === sample.window);
    const row = document.createElement('tr');
    const heading = document.createElement('th');
    heading.scope = 'row';
    heading.textContent = sample.window;
    row.append(heading);
    measurement(row, sample, sample.availability);
    measurement(row, latency, latency?.fractionUnderTarget);
    return row;
  }));
}

export function list(id, rows, empty) {
  const elements = rows.map(({ at, text }) => {
    const item = document.createElement('li');
    const stamp = document.createElement('time');
    stamp.dateTime = at;
    stamp.title = new Date(at).toLocaleString();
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

export function showHistory(runs, empty = 'No runs yet.') {
  list('runs', runs.map(run => ({
    at: run.finishedAt, text: run.experimentId + ' · ' + run.outcome + ' · ' + run.durationMs + '\u00a0ms',
  })), empty);
}
