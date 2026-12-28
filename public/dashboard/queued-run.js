/** The queue owns retries and progress. The browser only follows a single receipt. */
const path = '/api/experiments/jobs';
const jobId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export class JobDisconnected extends Error {}

export function jobStatus(job) {
  if (job.status === 'queued') {
    if (job.nextAttemptAt) {
      return { title: 'Waiting to retry', detail: `Attempt ${job.attempts + 1} will start automatically after a temporary failure.` };
    }
    return {
      title: Number.isInteger(job.position) && job.position > 0 ? 'Queue position ' + job.position : 'Queued',
      detail: 'The server is busy. Your experiment will start automatically.',
    };
  }
  const progress = job.progress;
  if (progress && Number.isSafeInteger(progress.done) && Number.isSafeInteger(progress.total)
    && progress.total > 0 && progress.done >= 0 && progress.done <= progress.total) {
    return {
      title: `Running · ${progress.done} of ${progress.total}`,
      detail: progress.label || 'Experiment progress',
      progress,
    };
  }
  return { title: 'Running…', detail: 'Your queued experiment is running.' };
}

function wait(ms, signal) {
  return new Promise(resolve => {
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve(undefined);
    }
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

function pollDelay(response, failures = 0) {
  const seconds = Number(response?.headers.get('Retry-After'));
  const minimum = Math.max(1, failures);
  return 1000 * (Number.isSafeInteger(seconds) ? Math.min(300, Math.max(minimum, seconds)) : minimum);
}

async function readJob(id, signal, onStatus) {
  for (let failures = 0; failures <= 5; failures++) {
    let response;
    try {
      response = await fetch(path + '/' + id, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), cache: 'no-store',
      });
      if (response.ok) return { job: (await response.json()).job, delay: pollDelay(response) };
    } catch {
      // A dropped body is also a transient read failure. Never repeat the POST.
      response = undefined;
    }
    if (signal.aborted) return;
    if (response && response.status !== 429 && response.status < 500) throw new Error('Job unavailable or expired');
    if (failures === 5) throw new JobDisconnected('Could not reach the job');
    onStatus({ title: 'Reconnecting…', detail: 'Waiting for the server to respond. Your run is still queued or running.' });
    await wait(pollDelay(response, failures + 1), signal);
    if (signal.aborted) return;
  }
}

export async function followJob({ id, key, params, signal, onReceipt, onSettings, onStatus }) {
  let resume = Boolean(id);
  let snapshot;
  if (!id) {
    // Let a pending POST deliver its receipt so Cancel can still release the job.
    const response = await fetch(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(30_000), body: JSON.stringify({ experimentId: key, params }),
    });
    const { job, error, detail } = await response.json();
    if (!response.ok) throw new Error(detail || error || 'Could not join the queue');
    if (!jobId.test(job?.id) || job.experimentId !== key) throw new Error('Invalid job receipt');
    id = job.id;
    if (signal.aborted) {
      await fetch(path + '/' + id, { method: 'DELETE', keepalive: true });
      return;
    }
    onReceipt(id);
    snapshot = { job, delay: pollDelay(response) };
  }
  while (!signal.aborted) {
    snapshot ??= await readJob(id, signal, onStatus);
    if (signal.aborted) return;
    const { job, delay } = snapshot;
    if (job?.id !== id || job.experimentId !== key) throw new Error('Unexpected job result');
    if (resume) {
      onSettings(job.params);
      resume = false;
    }
    if (job.status === 'succeeded') {
      if (job.result?.experimentId !== key) throw new Error('Unexpected job result');
      return job.result;
    }
    if (!['queued', 'running'].includes(job.status)) throw new Error(job.error || 'Job ' + job.status);
    onStatus(jobStatus(job));
    await wait(delay, signal);
    snapshot = undefined;
  }
}
