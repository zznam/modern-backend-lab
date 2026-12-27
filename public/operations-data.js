// Validate a complete section before replacing the last useful reading.
const isTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isFraction = value => Number.isFinite(value) && value >= 0 && value <= 1;
const isRun = run => typeof run?.experimentId === 'string' && typeof run.outcome === 'string'
  && Number.isFinite(run.durationMs) && run.durationMs >= 0 && isTime(run.finishedAt);

function isBudget(budget, fraction) {
  return isFraction(budget?.objective) && isFraction(budget.errorBudgetRemaining)
    && Array.isArray(budget.windows) && budget.windows.length > 0
    && budget.windows.every(row => typeof row?.window === 'string' && isCount(row.requests)
      && Number.isFinite(row.burnRate) && (!row.requests || isFraction(row[fraction])));
}

export function validSnapshot(name, value) {
  if (name === 'history') return Array.isArray(value?.runs) && value.runs.every(isRun);
  if (name === 'slo') {
    return isTime(value?.observedSince) && isBudget(value, 'availability')
      && Number.isFinite(value.latency?.targetMs) && isBudget(value.latency, 'fractionUnderTarget');
  }
  const load = value?.load;
  return ['READY', 'DEGRADED', 'OVERLOADED'].includes(value?.status)
    && isCount(load?.activeExperiments) && isCount(load.queuedJobs) && Number.isFinite(load.eventLoopLagMs);
}

// A refresh and a replay can both contain the same completion. A caller can reuse
// a correlation ID, so identify the completion by its other recorded fields too.
export function mergeRuns(streamed, snapshot) {
  const key = run => JSON.stringify([run.correlationId, run.experimentId, run.finishedAt, run.durationMs, run.outcome]);
  const seen = new Set(streamed.map(key));
  return [...streamed, ...snapshot.filter(run => !seen.has(key(run)))]
    .sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt)).slice(0, 10);
}

export function parseEvent(topic, payload) {
  let data;
  try { data = JSON.parse(payload); } catch { return null; }
  if (topic === 'run' && isRun(data)) {
    return { at: data.finishedAt, text: 'run · ' + data.experimentId + ' · ' + data.outcome, run: data };
  }
  if (topic === 'job' && typeof data?.experimentId === 'string' && typeof data.status === 'string') {
    const at = data.finishedAt ?? data.startedAt ?? data.createdAt;
    if (isTime(at)) return { at, text: 'job · ' + data.experimentId + ' · ' + data.status };
  }
  return null;
}
