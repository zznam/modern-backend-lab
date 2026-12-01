import { readFile } from 'node:fs/promises';
import { expect, test } from './fixtures.js';

test('dispatch a job, inspect the lease, reload, and branch from the ready queue', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Systems playground' }).click();
  await expect(page.locator('#matches')).toHaveText('18 of 18 simulators');
  await page.getByLabel('Find a simulator or operation').fill('quarantine a job');
  await expect(page.locator('#matches')).toHaveText('1 of 18 simulators');
  await page.getByRole('link', { name: /Leased work queue/ }).click();
  const select = page.getByLabel('Operation', { exact: true });
  const submit = page.getByRole('button', { name: 'Run operation' });
  await select.selectOption('lease');
  await submit.click();
  await expect(page.getByRole('status')).toContainText('Step 1');
  await expect(page.locator('#step option')).toHaveCount(1);
  await select.selectOption('enqueue');
  await page.getByLabel('Job ID').fill('invoice-12');
  await submit.click();
  await expect(page.locator('#observation')).toContainText('invoice-12');
  await select.selectOption('lease');
  await submit.click();
  await expect(page.locator('#state')).toContainText('"leased"');
  await page.reload();
  await expect(page.locator('#status')).toHaveText('Restored 2 steps.');
  await page.getByLabel('Inspect a step').selectOption('1');
  await expect(page.locator('#state')).toContainText('"ready"');
  await expect(submit).toBeDisabled();
  await page.getByText('Operation inputs', { exact: true }).click();
  await expect(page.locator('#step-inputs')).toContainText('invoice-12');
  await page.getByText('What changed', { exact: true }).click();
  await expect(page.locator('#diff')).toContainText('invoice-12');
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Continue from this step' }).click();
  await select.selectOption('cancel');
  await page.getByLabel('Job ID').fill('invoice-12');
  await submit.click();
  await expect(page.locator('#state')).toContainText('"cancelled"');
  await expect(page.locator('#step option')).toHaveCount(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('run a guided transaction, preserve it on failure, and retry its restoration', async ({ page }) => {
  await page.goto('/playground.html#ledger-transactions');
  await page.getByRole('button', { name: 'Run guided example' }).click();
  await expect(page.locator('#step option')).toHaveCount(7);
  const saved = await page.locator('#state').textContent();
  await page.route('**/api/playground/ledger-transactions/replay', route => route.fulfill({
    status: 503, json: { error: 'Try again shortly.' },
  }), { times: 1 });
  await page.reload();
  await expect(page.locator('#status')).toContainText('Try again shortly');
  await expect(page.getByRole('button', { name: 'Run operation' })).toBeDisabled();
  await page.getByRole('button', { name: 'Retry saved timeline' }).click();
  await expect(page.locator('#state')).toHaveText(saved);
  await page.locator('.skip').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#main')).toBeFocused();
  await expect(page).toHaveURL(/#ledger-transactions$/);
  page.once('dialog', dialog => dialog.dismiss());
  await page.getByRole('button', { name: 'Start over' }).click();
  await expect(page.locator('#step option')).toHaveCount(7);
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Start over' }).click();
  await page.reload();
  await expect(page.locator('#step option')).toHaveCount(1);
});

test('apply a failed canary health check and recover by withdrawing the candidate', async ({ page }) => {
  await page.goto('/playground.html#staged-deployment');
  const select = page.getByLabel('Operation', { exact: true });
  const submit = page.getByRole('button', { name: 'Run operation' });
  await page.getByLabel('Candidate version').fill('v3');
  await submit.click();
  await expect(page.locator('#observation')).toContainText('Staged v3');
  await select.selectOption('probe');
  await page.getByLabel('Probe result').selectOption('fail');
  await submit.click();
  await expect(page.locator('#observation')).toContainText('v3 recorded a fail result.');
  await select.selectOption('start-canary');
  await submit.click();
  await expect(page.locator('#status')).toContainText('Step 3');
  await expect(page.locator('#step option')).toHaveCount(3);
  await select.selectOption('rollback');
  await submit.click();
  await expect(page.locator('#observation')).toHaveText('All traffic returned to v1.');
});

test('export an HTTP cache timeline and replay it from a file in a fresh tab', async ({ page, context }) => {
  await page.goto('/playground.html#http-cache');
  await page.getByRole('button', { name: 'Run guided example' }).click();
  const exportButton = page.getByRole('button', { name: 'Export timeline' });
  await expect(exportButton).toBeEnabled();
  const finalState = await page.locator('#state').textContent();
  const downloading = page.waitForEvent('download');
  await exportButton.click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('http-cache-timeline.json');
  const contents = await readFile(await download.path());
  const saved = JSON.parse(contents);
  expect(saved).toMatchObject({ version: 1, simulator: 'http-cache' });
  expect(saved.commands.length).toBeGreaterThan(1);

  const reader = await context.newPage();
  await reader.goto('/playground.html#http-cache');
  await expect(reader.getByRole('button', { name: 'Export timeline' })).toBeDisabled();
  async function importFile(buffer) {
    const choosing = reader.waitForEvent('filechooser');
    await reader.getByRole('button', { name: 'Import timeline' }).click();
    await (await choosing).setFiles({ name: 'scenario.json', mimeType: 'application/json', buffer });
  }
  await importFile(contents);
  await expect(reader.locator('#status')).toHaveText(`Imported ${saved.commands.length} steps.`);
  await expect(reader.locator('#state')).toHaveText(finalState);

  for (const [overrides, message] of [
    [{ commands: [{ action: 'unknown' }] }, 'Step 1'],
    [{ simulator: 'connection-pool' }, 'to import this timeline'],
    [{ version: 2 }, 'version 1'],
  ]) {
    reader.once('dialog', dialog => dialog.accept());
    await importFile(Buffer.from(JSON.stringify({ ...saved, ...overrides })));
    await expect(reader.locator('#status')).toContainText(message);
    await expect(reader.locator('#state')).toHaveText(finalState);
  }
  await reader.reload();
  await expect(reader.locator('#status')).toHaveText(`Restored ${saved.commands.length} steps.`);
  await expect(reader.locator('#state')).toHaveText(finalState);
});

test('recover an invoice to the last archived update before its deletion', async ({ page }) => {
  await page.goto('/playground.html');
  await page.getByLabel('Find a simulator or operation').fill('archive pending WAL');
  await page.getByRole('link', { name: /Point-in-time recovery/ }).click();
  await page.getByRole('button', { name: 'Run guided example' }).click();
  await expect(page.locator('#observation')).toContainText('LSN 2');
  const snapshot = JSON.parse(await page.locator('#state').textContent());
  expect(snapshot.primary).toBeNull();
  expect(snapshot.copy).toMatchObject({ appliedThrough: 2, status: 'open read-only', rows: [{ key: 'invoice-7', value: 'paid' }] });
  await page.getByLabel('Inspect a step').selectOption('5');
  await expect(page.locator('#observation')).toContainText('Deleted invoice-7');
  expect(JSON.parse(await page.locator('#state').textContent()).primary).toEqual([]);
});
