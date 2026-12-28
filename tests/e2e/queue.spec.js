import { once } from 'node:events';
import { test, expect, savedProgress } from './fixtures.js';

// Keep admission deterministic without consuming capacity on a shared deployment.
test.skip(Boolean(process.env.E2E_BASE_URL), 'Uses a local server with two gated experiments');

for (const cancel of [false, true]) {
  test(cancel ? 'cancel a queued job without progress' : 'resume a queued job on reload and capture its result once', async ({ page }) => {
    const { default: express } = await import('express');
    const { createRuntime } = await import('../../dist/app-runtime.js');
    const { loadRuntimeConfig } = await import('../../dist/platform/config.js');
    const { experimentsRouter } = await import('../../dist/routes/experiments.js');
    const { jobsRouter } = await import('../../dist/routes/jobs.js');
    const { identifyCaller } = await import('../../dist/platform/auth/access.js');
    const runtime = createRuntime(loadRuntimeConfig({ NODE_ENV: 'test' }), {});
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const busy = () => runtime.experimentRunner.run({
      id: 'held', controls: [], deterministic: false, run: () => gate,
    }, {}, { correlationId: 'test' });
    const slots = [busy(), busy()];
    const server = express().use(express.json(), identifyCaller(runtime.authenticate), experimentsRouter(runtime), jobsRouter(runtime)).listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      await page.route('**/api/experiments/**', async route => {
        const url = new URL(route.request().url());
        url.port = String(server.address().port);
        const response = await route.fetch({ url: url.href });
        await route.fulfill({ response });
      });
      await page.goto('/#snapshot-isolation');
      await page.locator('#param-onCallDoctors').fill('4');
      await page.locator('#run-btn').click();
      await expect(page.locator('#exec-status')).toHaveText('Queue position 1');
      if (cancel) {
        await page.locator('#cancel-run-btn').click();
        await expect.poll(() => runtime.jobQueue.queuedCount()).toBe(0);
        expect(runtime.jobQueue.list({ limit: 1 }).jobs[0].status).toBe('cancelled');
      } else {
        await page.reload();
        await expect(page.locator('#exec-status')).toHaveText('Queue position 1');
        await expect(page.locator('#param-onCallDoctors')).toHaveValue('4');
        release(1);
        await expect(page.locator('#exec-status')).toHaveText(/^Completed in/);
      }
      await page.reload();
      await expect(page.locator('#run-btn')).toBeEnabled();
      const count = cancel ? 0 : 1;
      expect((await savedProgress(page)).journey.runs).toHaveLength(count);
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('backend-lab-studio-v1') || '{"runs":[]}').runs.length)).toBe(count);
    } finally {
      release(1);
      await Promise.all(slots);
      server.closeAllConnections();
      server.close();
      await runtime.shutdown.triggerShutdown('MANUAL');
    }
  });
}

test('ordinary rate limiting does not create a job', async ({ page }) => {
  let jobs = 0;
  await page.route('**/api/experiments/jobs', route => { jobs++; return route.abort(); });
  await page.route('**/api/experiments/run', route => route.fulfill({
    status: 429, json: { type: '/problems/rate-limited', detail: 'Try again later' },
  }));
  await page.goto('/#snapshot-isolation');
  await page.locator('#run-btn').click();
  await expect(page.locator('#stage-viewport')).toContainText('Try again later');
  expect(jobs).toBe(0);
});

test('retrying jobs report attempts and measured progress without a fictitious queue position', async ({ page }) => {
  const job = { id: '12345678-1234-1234-1234-abcdef012345', experimentId: 'snapshot-isolation',
    params: { onCallDoctors: 4 }, status: 'queued', position: null, attempts: 1, nextAttemptAt: '2026-12-25T14:00:00Z' };
  let deletes = 0;
  let running = false;
  await page.route('**/api/experiments/run', route => route.fulfill({
    status: 429, json: { type: '/problems/concurrency-limit' },
  }));
  await page.route('**/api/experiments/jobs', route => route.fulfill({ status: 202, json: { job } }));
  await page.route('**/api/experiments/jobs/*', route => {
    if (route.request().method() === 'DELETE') { deletes++; return route.fulfill({ json: {} }); }
    return route.fulfill({ json: { job: running ? {
      ...job, status: 'running', attempts: 2, nextAttemptAt: null, progress: { done: 3, total: 8, label: 'Processing batches' },
    } : job } });
  });
  await page.goto('/#snapshot-isolation');
  await page.locator('#run-btn').click();
  await expect(page.locator('#exec-status')).toHaveText('Waiting to retry');
  await expect(page.locator('#stage-viewport')).toContainText('Attempt 2');
  running = true;
  const progress = page.getByRole('progressbar', { name: 'Processing batches' });
  await expect(progress).toHaveAttribute('max', '8');
  await expect(progress).toHaveAttribute('value', '3');
  await expect(page.locator('#exec-status')).toContainText('3 of 8');
  await page.locator('#cancel-run-btn').click();
  await expect.poll(() => deletes).toBe(1);
  await expect(progress).toHaveCount(0);
  expect((await savedProgress(page)).journey.runs).toHaveLength(0);
});

test('the first desktop lab shows its results area without scrolling past empty panels', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/#event-loop');
  await expect(page.locator('#controls-container')).toBeHidden();
  await expect(page.locator('#stage-viewport')).toBeInViewport({ ratio: 0.5 });
  await page.goto('/#snapshot-isolation');
  await expect(page.locator('#param-onCallDoctors')).toBeVisible();
});

test('editing a disconnected run releases its receipt and cannot resume stale settings', async ({ page }) => {
  const job = { id: '12345678-1234-1234-1234-abcdef012345', experimentId: 'snapshot-isolation',
    params: { onCallDoctors: 4 }, status: 'queued' };
  let deletes = 0;
  let reads = 0;
  await page.route('**/api/experiments/jobs/' + job.id, route => {
    if (route.request().method() === 'DELETE') { deletes++; return route.fulfill({ json: {} }); }
    reads++;
    return route.fulfill({ status: 503, json: {} });
  });
  await page.goto('/#snapshot-isolation');
  await page.evaluate(value => sessionStorage.setItem('backend-lab-pending-v1', JSON.stringify(value)),
    { id: job.id, key: job.experimentId });
  await page.reload();
  await expect(page.getByRole('button', { name: 'Resume waiting' })).toBeVisible({ timeout: 25000 });
  expect(reads).toBe(6);
  await expect(page.locator('#run-btn')).toBeDisabled();
  await expect(page.locator('#cancel-run-btn')).toBeVisible();
  await page.locator('#param-onCallDoctors').fill('5');
  await expect.poll(() => deletes).toBe(1);
  expect(await page.evaluate(() => sessionStorage.getItem('backend-lab-pending-v1'))).toBeNull();
  await page.reload();
  await expect(page.locator('#run-btn')).toBeEnabled();
  expect(reads).toBe(6);
  expect((await savedProgress(page)).journey.runs).toHaveLength(0);
});
