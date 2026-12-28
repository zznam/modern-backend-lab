import { test, expect, runLab } from './fixtures.js';
import { expectAccessible } from './accessibility.js';

test('streams a run from another tab and recovers after going offline', async ({ page, context }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), 'Uses a single local process for deterministic stream delivery.');
  await page.goto('/operations.html');
  const status = page.getByRole('status');
  await expect(status).toHaveText('Live');
  await expect(page.locator('#windows tr')).toHaveCount(4);
  await expect(page.locator('#ready')).toHaveText('READY');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  const dashboard = await context.newPage();
  await dashboard.goto('/#snapshot-isolation');
  await dashboard.locator('[data-exp="snapshot-isolation"]').click();
  await runLab(dashboard, 'snapshot-isolation');
  await expect(page.locator('#feed li').first()).toContainText('run · snapshot-isolation · ok', { timeout: 1000 });
  await expect(page.locator('#runs li').first()).toContainText('snapshot-isolation');
  await dashboard.close();
  try {
    await context.setOffline(true);
    await expect(status).toContainText('Stale');
    await expect(page.locator('#runs')).toContainText('snapshot-isolation');
  } finally {
    await context.setOffline(false);
  }
  await expect(status).toHaveText('Live');
});

test('keeps public load visible when objectives require operator access', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), 'Tests a local operator policy.');
  await page.route('**/api/v1/slo', route => route.fulfill({ status: 401, json: {} }));
  await page.goto('/operations.html');
  await expect(page.locator('#since')).toContainText('require operator access');
  await expect(page.locator('#ready')).toHaveText('READY');
  await expect(page.getByRole('status')).toHaveText('Live');
});

test.describe('operations recovery', () => {
  test.skip(Boolean(process.env.E2E_BASE_URL), 'Uses local snapshots and a controlled stream.');

  test('keeps fresh load alongside a stale objective and retries without losing the last sample', async ({ page }) => {
    await page.clock.install();
    let failing = false;
    await page.route('**/api/v1/ready', route => route.fulfill({
      json: { status: 'READY', load: { activeExperiments: failing ? 2 : 0, queuedJobs: 0, eventLoopLagMs: 0 } },
    }));
    await page.route('**/api/v1/slo', async route => {
      if (failing) return route.fulfill({ status: 503, body: '' });
      await route.fulfill({ response: await route.fetch() });
    });
    await page.goto('/operations.html');
    const status = page.getByRole('status');
    await expect(status).toHaveText('Live');
    const lastSample = await page.locator('#windows').textContent();
    failing = true;
    await page.clock.fastForward(10_001);
    await expect(status).toContainText('Stale');
    await expect(page.locator('#active')).toHaveText('2');
    await expect(page.locator('#slo-state')).toContainText('Stale');
    await expect(page.locator('#windows')).toHaveText(lastSample);
    await expect(page.locator('#load-state')).not.toContainText('Stale');
    await expectAccessible(page, 'a stale objective with fresh load');
    failing = false;
    await page.clock.fastForward(10_001);
    await expect(status).toHaveText('Live');
    await expect(page.locator('#slo-state')).not.toContainText('Stale');
    await expect(page.locator('#active')).toHaveText('0');
  });

  test('distinguishes unavailable PostgreSQL from optional Redis and clears restricted data', async ({ page }) => {
    let unavailable = true;
    const up = { mode: 'IN_MEMORY_FALLBACK', status: 'FALLBACK_READY' };
    const down = { mode: 'LIVE_DATABASE', status: 'DISCONNECTED' };
    await page.route('**/api/v1/ready', route => route.fulfill({
      status: unavailable ? 503 : 200,
      json: {
        status: 'DEGRADED', load: { activeExperiments: 1, queuedJobs: 2, eventLoopLagMs: 4 },
        adapters: { postgres: unavailable ? down : up, redis: unavailable ? up : down },
      },
    }));
    await page.goto('/operations.html');
    await expect(page.locator('#ready')).toHaveText('DEGRADED');
    await expect(page.locator('#readiness-note')).toContainText('unavailable');
    await expect(page.getByRole('status')).toHaveText('Live · API unavailable');
    await expect(page.locator('#adapters')).toContainText('PostgreSQL disconnected');
    await expect(page.locator('#windows tr')).toHaveCount(4);
    unavailable = false;
    await page.route('**/api/v1/slo', route => route.fulfill({ status: 403, json: {} }));
    const refresh = page.getByRole('button', { name: 'Refresh now' });
    await refresh.click();
    await expect(page.locator('#readiness-note')).toContainText('still serving');
    await expect(page.locator('#adapters')).toContainText('Redis disconnected');
    await expect(page.locator('#adapters')).toContainText('PostgreSQL simulated');
    await expect(page.locator('#since')).toContainText('require operator access');
    await expect(page.locator('#windows tr')).toHaveCount(0);
    await expect(page.locator('#slo-details')).toBeHidden();
    await expect(page.getByRole('status')).toHaveText('Live · degraded');
  });

  test('keeps polling while the feed is down and reconnects after an unavailable response', async ({ page }) => {
    await page.clock.install();
    await page.route('**/api/experiments/events', route => route.fulfill({ status: 503, body: '' }), { times: 1 });
    await page.goto('/operations.html');
    await expect(page.locator('#feed-state')).toContainText('Reconnecting');
    await expect(page.locator('#ready')).toHaveText('READY');
    await expect(page.getByRole('status')).toContainText('Stale');
    await page.clock.fastForward(5_001);
    await expect(page.getByRole('status')).toHaveText('Live');
    await expect(page.locator('#feed-state')).toHaveText('Connected');
  });

  test('keeps sample counts and high-precision availability visible when latency is unmeasured', async ({ page }) => {
    const empty = { window: '6h', requests: 0, burnRate: 0 };
    await page.route('**/api/v1/slo', route => route.fulfill({ json: {
      observedSince: '2026-01-01T00:00:00.000Z', objective: 0.999, errorBudgetRemaining: 0.999,
      windows: [{ window: '6h', requests: 1000000, availability: 0.999999, burnRate: 0.001 }],
      latency: { objective: 0.999, targetMs: 300, errorBudgetRemaining: 1, windows: [empty] },
    } }));
    await page.goto('/operations.html');
    await expect(page.locator('#windows')).toContainText('99.9999%');
    await expect(page.locator('#windows small')).toContainText('requests');
    await expect(page.locator('#windows td').last()).toHaveText('—');
    await expect(page.locator('#latency-budget')).toHaveText('No samples in 6h');
    const fits = await page.locator('.scroll').evaluate(node => node.scrollWidth <= node.clientWidth);
    expect(fits).toBe(true);
  });

  test('merges a delayed history response with runs already seen on the stream', async ({ page }) => {
    const run = {
      experimentId: 'snapshot-isolation', outcome: 'ok', durationMs: 2,
      correlationId: 'demo', finishedAt: '2026-01-10T09:00:00.000Z',
    };
    const earlier = { ...run, experimentId: 'event-loop', correlationId: 'before', finishedAt: '2026-01-10T08:59:59.000Z' };
    await page.addInitScript(() => {
      window.EventSource = class extends EventTarget {
        constructor() {
          super();
          window.stream = this;
          setTimeout(() => this.onopen(), 0);
        }
        close() {}
      };
    });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/experiments/history', async route => {
      await gate;
      await route.fulfill({ json: { runs: [run, earlier] } }).catch(() => {});
    });
    await page.goto('/operations.html');
    try {
      await expect(page.locator('#ready')).toHaveText('READY', { timeout: 3000 });
      await page.getByRole('button', { name: 'Pause feed' }).click();
      await page.evaluate(entry => {
        const emit = () => window.stream.dispatchEvent(new MessageEvent('run', {
          data: JSON.stringify(entry), lastEventId: 'run-1',
        }));
        window.stream.dispatchEvent(new MessageEvent('run', { data: '{' }));
        emit();
        emit();
      }, run);
      await expect(page.locator('#runs')).toContainText('snapshot-isolation');
      await expect(page.locator('#feed')).not.toContainText('snapshot-isolation');
      await page.getByRole('button', { name: 'Resume feed' }).click();
    } finally {
      release();
    }
    await expect(page.getByRole('status')).toHaveText('Live');
    await expect(page.locator('#runs li')).toHaveCount(2);
    await expect(page.locator('#runs li').last()).toContainText('event-loop');
    await expect(page.locator('#feed li')).toHaveCount(1);
    await expect(page.locator('#feed time')).toHaveAttribute('datetime', run.finishedAt);
  });
});
