import { readFile } from 'node:fs/promises';
import { test, expect } from './fixtures.js';

async function openFile(page, file) {
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Open file' }).click();
  await (await chooser).setFiles(file);
}

test('find a tool, transform an input file locally, and download its result', { tag: '@engines' }, async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Artifact toolkit' }).click();
  await expect(page.locator('#matches')).toHaveText('231 of 231 tools');
  await page.getByLabel('Collection').selectOption('Structured records');
  await expect(page.locator('#matches')).toHaveText('35 of 231 tools');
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

test('import the repository lockfile and resolve its installed Express version', async ({ page }) => {
  await page.goto('/artifacts.html');
  await page.getByLabel('Collection').selectOption('npm lockfiles');
  await expect(page.locator('#matches')).toHaveText('18 of 231 tools');
  await page.getByLabel('Find a tool').fill('dependency-locations npm');
  await page.getByRole('link', { name: /Resolve a package’s declared dependencies/ }).click();
  await expect(page.locator('#limits')).toContainText('512 KiB');
  const lock = await readFile(new URL('../../package-lock.json', import.meta.url));
  await openFile(page, { name: 'package-lock.json', mimeType: 'application/json', buffer: lock });
  await expect(page.locator('#status')).toHaveText('Opened package-lock.json.');
  await page.locator('#parameter').fill('.');
  await page.getByRole('button', { name: 'Run tool' }).click();
  await expect(page.locator('#status')).toHaveText('Output ready.');
  expect(JSON.parse(await page.locator('#output').textContent())).toContainEqual(expect.objectContaining({
    name: 'express', installedPath: 'node_modules/express', version: JSON.parse(lock).packages['node_modules/express'].version,
  }));
});

test('resolve a named Kubernetes port and compare competing build paths', async ({ page }) => {
  await page.goto('/artifacts.html#kube-service-routes');
  await expect(page.locator('#tool-title')).toHaveText('Resolve Service routes to pod templates');
  const source = page.getByLabel('Input', { exact: true });
  const run = page.getByRole('button', { name: 'Run tool' });
  const resources = JSON.parse(await source.inputValue());
  const deployment = resources.items.find(item => item.kind === 'Deployment');
  deployment.spec.template.spec.containers[0].ports[0].containerPort = 9090;
  await source.fill(JSON.stringify(resources));
  await run.click();
  await expect(page.locator('#status')).toHaveText('Output ready.');
  expect(JSON.parse(await page.locator('#output').textContent())).toContainEqual(expect.objectContaining({
    namespace: 'shop', service: 'catalog', servicePort: 80, targetPort: 9090,
  }));
  await page.goto('/artifacts.html#build-graph-critical-path');
  await expect(page.locator('#tool-title')).toHaveText('Find the build critical path');
  await source.fill(JSON.stringify([
    { id: 'compile', duration: 3 }, { id: 'lint', duration: 10 },
    { id: 'release', dependsOn: ['compile', 'lint'], duration: 2 },
  ]));
  await run.click();
  await expect(page.locator('#status')).toHaveText('Output ready.');
  expect(JSON.parse(await page.locator('#output').textContent())).toEqual({ durationSeconds: 12, path: ['lint', 'release'] });
});

test('reuse a coverage file across reports and preserve a different draft on cancel', async ({ page }) => {
  await page.goto('/artifacts.html#lcov-summary');
  const source = page.getByLabel('Input', { exact: true });
  const text = 'TN:unit\nSF:src/cart.js\nDA:3,7\nDA:5,0\nend_of_record\n';
  await openFile(page, { name: 'lcov.info', mimeType: 'text/plain', buffer: Buffer.from(text) });
  await expect(page.locator('#status')).toHaveText('Opened lcov.info.');
  await page.getByRole('button', { name: 'Run tool' }).click();
  await expect(page.locator('#status')).toHaveText('Output ready.');
  expect(JSON.parse(await page.locator('#output').textContent()).lines).toEqual({ found: 2, hit: 1, percent: 50 });
  const next = page.getByLabel('Use this input with another tool');
  const openNext = page.getByRole('button', { name: 'Open with this input' });
  await next.selectOption('lcov-hot-lines');
  await openNext.click();
  await expect(page).toHaveURL(/#lcov-hot-lines$/);
  await expect(source).toHaveValue(text);
  await expect(page.locator('#output')).toBeHidden();
  await source.fill(text.replace('cart.js', 'other.js'));
  await page.goBack();
  await expect(source).toHaveValue(text);
  await next.selectOption('lcov-hot-lines');
  page.once('dialog', dialog => dialog.dismiss());
  await openNext.click();
  await expect(page).toHaveURL(/#lcov-summary$/);
  await page.goForward();
  await expect(source).toHaveValue(text.replace('cart.js', 'other.js'));
  await page.goBack();
  await next.selectOption('lcov-hot-lines');
  page.once('dialog', dialog => dialog.accept());
  await openNext.click();
  await expect(page).toHaveURL(/#lcov-hot-lines$/);
  await expect(source).toHaveValue(text);
});

test('execute the full query plan, HAR, LCOV, and Terraform collections in the browser worker', async ({ page }) => {
  await page.goto('/artifacts.html');
  const results = await page.evaluate(async () => {
    const { tools } = await (await fetch('/api/artifact-tools')).json();
    const groups = ['PostgreSQL query plans', 'HTTP archives', 'LCOV coverage', 'Terraform plans'];
    const worker = new Worker('/artifact-tools/worker.js', { type: 'module' });
    const results = [];
    try {
      for (const tool of tools.filter(entry => groups.includes(entry.group))) {
        const reply = await new Promise((resolve, reject) => {
          worker.onmessage = event => resolve(event.data);
          worker.onerror = event => reject(new Error(event.message));
          worker.postMessage({ id: tool.id, source: tool.example, parameter: tool.parameter?.example ?? '' });
        });
        if (reply.error) throw new Error(tool.id + ': ' + reply.error);
        if (tool.format === 'json') JSON.parse(reply.output);
        results.push(tool.id);
      }
    } finally { worker.terminate(); }
    return results;
  });
  expect(new Set(results).size).toBe(72);
});
