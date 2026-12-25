import { test, expect, runLab } from './fixtures.js';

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
