import { readFile } from 'node:fs/promises';
import { test, expect } from './fixtures.js';

async function openFile(page, file) {
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Open file' }).click();
  await (await chooser).setFiles(file);
}

test('find a tool, transform an input file locally, and download its result', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Artifact toolkit' }).click();
  await expect(page.locator('#matches')).toHaveText('105 of 105 tools');
  await page.getByLabel('Collection').selectOption('Structured records');
  await expect(page.locator('#matches')).toHaveText('35 of 105 tools');
  await page.getByLabel('Find a tool').fill('read a json pointer');
  await page.getByRole('link', { name: /Read a JSON Pointer/i }).click();
  const payloadRequests = [];
  page.on('request', request => { if (request.postData() || request.url().includes('local-invoice')) payloadRequests.push(request.method()); });
  await openFile(page, { name: 'records.json', mimeType: 'application/json',
    buffer: Buffer.from('{"local-invoice":{"items":[false,17]}}') });
  await expect(page.locator('#status')).toContainText('Opened records.json');
  await page.locator('#parameter').fill('/local-invoice/items');
  await page.getByRole('button', { name: 'Run tool' }).click();
  await expect(page.locator('#status')).toHaveText('Output ready.');
  expect(JSON.parse(await page.locator('#output').textContent())).toEqual([false, 17]);
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download output' }).click();
  const file = await downloaded;
  expect(file.suggestedFilename()).toBe('json-pointer-read.json');
  expect(JSON.parse(await readFile(await file.path(), 'utf8'))).toEqual([false, 17]);
  expect(payloadRequests).toEqual([]);
  await page.locator('#parameter').fill('/unknown');
  await expect(page.getByRole('button', { name: 'Download output' })).toBeDisabled();
  await page.getByRole('button', { name: 'Run tool' }).click();
  await expect(page.locator('#status')).toContainText('missing');
  await expect(page.locator('#output')).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('recover the directory, retain drafts across tools and restore an example', async ({ page }) => {
  await page.route('**/api/artifact-tools', route => route.fulfill({ status: 503, body: '' }), { times: 1 });
  await page.goto('/artifacts.html#json-pointer-read');
  await page.getByRole('button', { name: 'Retry' }).click();
  await page.locator('#source').fill('{"kept":"draft"}');
  await page.locator('#parameter').fill('/kept');
  await page.getByRole('link', { name: /All tools/ }).click();
  await page.getByLabel('Find a tool').fill('no-such-artifact-type');
  await expect(page.locator('#matches')).toContainText('No tools');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await page.getByRole('link', { name: /Read a JSON Pointer/i }).click();
  await expect(page.locator('#source')).toHaveValue('{"kept":"draft"}');
  await expect(page.locator('#parameter')).toHaveValue('/kept');
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Load example' }).click();
  await page.getByRole('button', { name: 'Run tool' }).click();
  await expect(page.locator('#status')).toHaveText('Output ready.');
  await page.locator('.skip').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#main')).toBeFocused();
  await expect(page).toHaveURL(/#json-pointer-read$/);
});

test('reject oversized pasted input in full and preserve line endings from a selected file', async ({ page }) => {
  await page.goto('/artifacts.html#log-strip-colors');
  const source = page.getByLabel('Input', { exact: true });
  const longText = 'x'.repeat(32769);
  await source.fill(longText);
  await page.getByRole('button', { name: 'Run tool' }).click();
  await expect(page.locator('#status')).toContainText('Input exceeds 32 KiB');
  expect((await source.inputValue()).length).toBe(longText.length);
  const original = '\u001b[32mOK\u001b[0m\r\nDONE\r\n';
  await openFile(page, { name: 'build.log', mimeType: 'text/plain', buffer: Buffer.from(original) });
  await page.getByRole('button', { name: 'Run tool' }).click();
  await expect(page.locator('#status')).toHaveText('Output ready.');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download output' }).click();
  const result = await download;
  expect(await readFile(await result.path(), 'utf8')).toBe('OK\r\nDONE\r\n');
});
