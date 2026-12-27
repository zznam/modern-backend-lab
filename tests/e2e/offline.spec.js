import { appendFileSync, cpSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { expect, test as base } from '@playwright/test';
import { loadOfflineCatalogs } from './remote-target.ts';
import { buildAssets } from '../../scripts/build-assets.mjs';

/** A site on its own port that a test can take offline or move to a new version. Catalogs come from the selected deployment. */
const test = base.extend({
  site: async ({ baseURL }, use) => {
    const catalogs = await loadOfflineCatalogs(baseURL);
    const folder = mkdtempSync(path.join(tmpdir(), 'offline-'));
    cpSync('public', path.join(folder, 'source'), { recursive: true });
    let pages;
    const deploy = name => {
      buildAssets(path.join(folder, 'source'), path.join(folder, name));
      pages = express.static(path.join(folder, name));
    };
    deploy('v1');
    const app = express();
    app.use((req, res, next) => pages(req, res, next));
    for (const [route, body] of catalogs) app.get(route, (_req, res) => res.json(body));
    let server;
    const start = port => new Promise(resolve => { server = createServer(app).listen(port, '127.0.0.1', resolve); });
    const stop = () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await start(0);
    const { port } = server.address();
    await use({
      origin: `http://127.0.0.1:${port}`, stop, start: () => start(port),
      deployNewVersion() { appendFileSync(path.join(folder, 'source/artifacts.js'), '\nwindow.newVersion = true;\n'); deploy('v2'); },
    });
    if (server.listening) await stop();
    rmSync(folder, { recursive: true, force: true });
  },
});
test.use({ serviceWorkers: 'allow' });

async function openAndSave(page, url) {
  await page.goto(url);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
  });
}
async function runTool(page) {
  await page.getByRole('button', { name: 'Run', exact: false }).first().click();
  await expect(page.locator('#status')).toHaveText('Output ready.');
}

test('runs a tool and opens a note without a connection', async ({ page, site }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // Visiting any one page is enough: the toolkit is never opened while online.
  await openAndSave(page, site.origin + '/studio.html#notes');
  await page.getByRole('button', { name: 'Create new' }).click();
  await page.getByRole('dialog').getByLabel('Title').fill('Written online');
  await page.getByRole('dialog').getByRole('button', { name: 'Save record' }).click();
  await expect(page.locator('#studio-content')).toContainText('Written online');

  await site.stop();
  await page.goto(site.origin + '/studio.html#notes');
  await expect(page.locator('#studio-content')).toContainText('Written online');
  await page.goto(site.origin + '/artifacts.html#lcov-summary');
  await runTool(page);
  // A lab needs the server. Offline it must fail, and never show a saved result.
  await page.goto(site.origin + '/#event-loop');
  await page.locator('#run-btn').click();
  await expect(page.locator('#exec-status')).toHaveText('Error');
  expect(errors).toEqual([]);
});

test('offers a new version, and never drops an unsaved draft without asking', async ({ page, site }) => {
  await openAndSave(page, site.origin + '/artifacts.html#lcov-summary');
  const source = page.locator('#source');
  await expect(source).not.toHaveValue('');
  await source.fill('SF:my-draft.js');
  site.deployNewVersion();
  await page.evaluate(async () => { await (await navigator.serviceWorker.ready).update(); });
  const notice = page.locator('#update-notice');
  await expect(notice).toContainText('A new version of Backend Lab is ready.');
  await notice.getByRole('button', { name: 'Reload' }).click();
  await expect(notice).toContainText('not saved');
  await expect(notice.getByRole('button', { name: 'Reload and lose it' })).toBeFocused();
  await expect(source).toHaveValue('SF:my-draft.js');
  expect(await page.evaluate(() => window.newVersion)).toBeUndefined();
  // The old page still works, although its files are gone from the server.
  await page.getByRole('button', { name: 'Later' }).click();
  await expect(notice).toBeHidden();

  // With nothing unsaved, one click is enough.
  page.on('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: /example/i }).first().click();
  await page.evaluate(() => { window.oldPage = true; });
  await page.reload();
  await expect(notice).toBeVisible();
  await notice.getByRole('button', { name: 'Reload' }).click();
  await page.waitForFunction(() => window.newVersion && !window.oldPage); // keeps waiting across the reload
  await expect(notice).toBeHidden();
  await site.stop();
  await page.reload();
  expect(await page.evaluate(() => window.newVersion)).toBe(true);
  await runTool(page);
});
