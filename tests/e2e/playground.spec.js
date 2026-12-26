import { readFile } from 'node:fs/promises';
import { expect, test } from './fixtures.js';

test('dispatch a job, inspect the lease, reload, and branch from the ready queue', { tag: '@engines' }, async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Systems playground' }).click();
  await expect(page.locator('#matches')).toHaveText('27 of 27 simulators');
  await page.getByLabel('Find a simulator or operation').fill('quarantine a job');
  await expect(page.locator('#matches')).toHaveText('1 of 27 simulators');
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

test('export an earlier storage-engine decision and continue it independently', async ({ page, context }) => {
  await page.goto('/playground.html#lsm-tree');
  await page.getByRole('button', { name: 'Run guided example' }).click();
  const prefix = page.getByRole('button', { name: 'Export through this step' });
  const full = page.getByRole('button', { name: 'Export timeline', exact: true });
  await expect(full).toBeEnabled();
  await expect(prefix).toBeHidden();
  const lastPosition = await page.locator('#step').inputValue();
  expect(Number(lastPosition)).toBeGreaterThan(2);
  const lastState = await page.locator('#state').textContent();

  await page.getByLabel('Inspect a step').selectOption('2');
  const earlierState = await page.locator('#state').textContent();
  const downloading = page.waitForEvent('download');
  await prefix.click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('lsm-tree-through-step-2.json');
  const file = await readFile(await download.path());
  const partial = JSON.parse(file);
  expect(partial).toMatchObject({ version: 1, simulator: 'lsm-tree' });
  expect(partial.commands).toHaveLength(2);

  const fullDownload = page.waitForEvent('download');
  await full.click();
  const all = JSON.parse(await readFile(await (await fullDownload).path(), 'utf8'));
  expect(all.commands).toHaveLength(Number(lastPosition));
  expect(all.commands.slice(0, 2)).toEqual(partial.commands);

  const branch = await context.newPage();
  await branch.goto('/playground.html#lsm-tree');
  const choosing = branch.waitForEvent('filechooser');
  await branch.getByRole('button', { name: 'Import timeline' }).click();
  await (await choosing).setFiles({ name: 'branch.json', mimeType: 'application/json', buffer: file });
  await expect(branch.getByRole('status')).toHaveText('Imported 2 steps.');
  await expect(branch.locator('#state')).toHaveText(earlierState);
  await branch.getByLabel('Operation', { exact: true }).selectOption('get');
  await branch.getByRole('button', { name: 'Run operation' }).click();
  await expect(branch.getByRole('status')).toHaveText('Ran 3 steps.');

  await page.reload();
  await expect(page.locator('#state')).toHaveText(lastState);
  await expect(page.locator('#step')).toHaveValue(lastPosition);
});

for (const [id, expected] of [
  ['buffer-pool', { capacity: 1, frames: [], writebacks: 2 }],
  ['transactional-outbox', { consumer: { duplicates: 1, next: 2, balances: [{ account: 'store', units: 7 }] } }],
  ['consumer-group', { groups: [{ epoch: 2, phase: 'stable', partitions: [
    { owner: 'worker-a' }, { owner: 'worker-b', committed: 3 }, { owner: 'worker-a' },
  ] }] }],
  ['buddy-allocator', { allocations: expect.arrayContaining([
    expect.objectContaining({ name: 'queue', start: 0 }), expect.objectContaining({ name: 'dma', start: 32, fixed: true }),
  ]) }],
  ['circuit-breaker', { phase: 'closed', timedOut: 1, failed: 1, succeeded: 1, blocked: 2, fallbacks: 2 }],
  ['disk-elevator', { queue: [], totalTravel: 136 }],
]) {
  test(`open the ${id} simulator and verify the guided outcome`, async ({ page }) => {
    await page.goto('/playground.html');
    await page.locator(`a[href="#${id}"]`).click();
    await expect(page.locator('#operation option')).toHaveCount(9);
    await page.getByRole('button', { name: 'Run guided example' }).click();
    await expect(page.getByRole('status')).toHaveText(/^Ran \d+ steps\./);
    expect(JSON.parse(await page.locator('#state').textContent())).toMatchObject(expected);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

test('undo a branch, retry a failed redo and recover a cleared timeline', async ({ page }) => {
  await page.goto('/playground.html#ledger-transactions');
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  const redo = page.getByRole('button', { name: 'Redo', exact: true });
  await expect(undo).toBeDisabled();
  await page.locator('#example').click();
  await expect(page.locator('#step')).toHaveValue('6');
  await page.locator('#step').selectOption('2');
  const snapshot = await page.locator('#state').textContent();
  page.on('dialog', dialog => dialog.accept());
  await page.locator('#rewind').click();
  await expect(page.locator('#step option')).toHaveCount(3);
  await undo.click();
  await expect(page.locator('#step option')).toHaveCount(7);
  await expect(page.locator('#step')).toHaveValue('2');
  await page.route('**/api/playground/*/replay', route => route.fulfill({
    status: 503, json: { error: 'Please retry.' },
  }), { times: 1 });
  await redo.click();
  await expect(page.locator('#status')).toHaveText('Please retry.');
  await expect(page.locator('#step option')).toHaveCount(7);
  await redo.click();
  await expect(page.locator('#step option')).toHaveCount(3);
  await page.locator('#restart').click();
  await expect(page.locator('#step')).toHaveValue('0');
  await undo.click();
  await expect(page.locator('#state')).toHaveText(snapshot);
  await expect(redo).toBeEnabled();
  await page.locator('#example').click();
  await expect(page.locator('#step')).toHaveValue('6');
  await expect(redo).toBeDisabled();
  await page.reload();
  await expect(page.locator('#step')).toHaveValue('6');
  await expect(undo).toBeDisabled();
});

test('list the rules of a simulator and point to the step that broke one', async ({ page }) => {
  await page.route('**/api/playground/ledger-transactions/replay', async route => {
    const response = await route.fetch();
    const body = await response.json();
    body.steps[1].violations = ['Savepoints exist only inside a transaction'];
    await route.fulfill({ response, json: body });
  });
  await page.goto('/playground.html#ledger-transactions');
  await page.getByText('Rules checked at every step', { exact: true }).click();
  await expect(page.locator('#invariants li')).toHaveCount(2);
  await page.getByRole('button', { name: 'Run guided example' }).click();
  await expect(page.locator('#violations')).toBeHidden();
  await expect(page.locator('#step option').nth(2)).toContainText('(rule broken)');
  await page.getByLabel('Inspect a step').selectOption('2');
  await expect(page.getByRole('alert')).toHaveText('This step broke a rule: Savepoints exist only inside a transaction.');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('open a shared timeline over saved work, undo it, and survive a damaged link', async ({ page, browser, baseURL }) => {
  await page.goto('/playground.html#work-queue');
  await expect(page.getByRole('button', { name: 'Copy timeline link' })).toBeDisabled();
  await page.getByRole('button', { name: 'Run guided example' }).click();
  await expect(page.locator('#status')).toContainText('Ran');
  const shared = await page.locator('#state').textContent();
  // Without clipboard access the page offers the link for manual copying.
  await page.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new Error('denied')); });
  await page.getByRole('button', { name: 'Copy timeline link' }).click();
  await expect(page.locator('#status')).toHaveText('Copy the selected link.');
  const link = await page.getByLabel('Timeline link to copy').inputValue();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  const context = await browser.newContext({ baseURL });
  const visitor = await context.newPage();
  await visitor.goto('/playground.html#work-queue');
  await visitor.getByRole('button', { name: 'Run operation' }).click();
  await expect(visitor.locator('#step option')).toHaveCount(2);
  const own = await visitor.locator('#state').textContent();
  await visitor.goto('/');
  await visitor.goto(link);
  await expect(visitor.locator('#status')).toContainText('Opened a shared timeline');
  await expect(visitor.locator('#state')).toHaveText(shared);
  await expect(visitor).toHaveURL(/#work-queue$/);
  await visitor.getByRole('button', { name: 'Undo' }).click();
  await expect(visitor.locator('#state')).toHaveText(own);

  await visitor.goto('/');
  await visitor.goto(link.slice(0, -12));
  await expect(visitor.locator('#status')).toContainText('incomplete or damaged');
  await expect(visitor.locator('#state')).toHaveText(own);
  await context.close();
});

test('branch a run, compare both outcomes, switch, reload and undo without losing either', async ({ page }) => {
  await page.goto('/playground.html#ledger-transactions');
  const count = page.locator('#step option');
  const panel = page.locator('#branches');
  await page.getByRole('button', { name: 'Run guided example' }).click();
  await expect(count).toHaveCount(7);
  await expect(panel).toBeHidden();
  await page.getByLabel('Inspect a step').selectOption('2');
  await page.getByRole('button', { name: 'Branch from this step' }).click();
  await expect(count).toHaveCount(3);
  await page.getByLabel('Operation', { exact: true }).selectOption('rollback');
  await page.getByRole('button', { name: 'Run operation' }).click();
  await expect(count).toHaveCount(4);
  await expect(page.locator('#branch-summary')).toContainText('share 2 steps');
  const row = page.getByRole('row', { name: /committed\[1\]\.name/ });
  await expect(row.getByRole('cell')).toHaveText(['(absent)', '"reserve"']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await page.getByRole('button', { name: 'Switch to the other timeline' }).click();
  await expect(count).toHaveCount(7);
  await expect(row.getByRole('cell')).toHaveText(['"reserve"', '(absent)']);
  await page.reload();
  await expect(count).toHaveCount(7);
  await expect(row.getByRole('cell')).toHaveText(['"reserve"', '(absent)']);

  page.on('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Discard the other timeline' }).click();
  await expect(panel).toBeHidden();
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(row.getByRole('cell')).toHaveText(['"reserve"', '(absent)']);

  // Branching from the initial state empties this timeline. A reload must still keep the other.
  await page.getByLabel('Inspect a step').selectOption('0');
  await page.getByRole('button', { name: 'Branch from this step' }).click();
  await expect(count).toHaveCount(1);
  await page.reload();
  await expect(panel).toBeVisible();
  await page.getByRole('button', { name: 'Switch to the other timeline' }).click();
  await expect(count).toHaveCount(7);
});

test('solve a challenge with a hint, and see why a longer or unfinished one does not count', async ({ page }) => {
  await page.goto('/playground.html#circuit-breaker');
  const check = page.getByRole('button', { name: 'Check my solution' });
  const result = page.locator('#challenge-result');
  await expect(check).toBeDisabled();
  await page.getByRole('button', { name: 'Start challenge' }).click();
  await expect(page.locator('#status')).toHaveText('Set up the challenge with 4 steps.');
  await check.click();
  await expect(result).toHaveText('Not solved yet. You used 0 of 3 steps.');
  await page.getByRole('button', { name: 'Show a hint' }).click();
  await expect(page.locator('#challenge-hints li')).toHaveCount(1);
  const step = async (operation, fields = {}) => {
    await page.getByLabel('Operation', { exact: true }).selectOption(operation);
    for (const [label, value] of Object.entries(fields)) await page.getByLabel(label).fill(value);
    const count = await page.locator('#step option').count();
    await page.getByRole('button', { name: 'Run operation' }).click();
    await expect(page.locator('#step option')).toHaveCount(count + 1);
  };
  await step('advance');
  await step('start');
  await step('succeed', { 'Request ID': '3' });
  await expect(result).toHaveText('');
  await check.click();
  await expect(result).toHaveText('Solved with 3 of 3 steps.');
  await step('report');
  await check.click();
  await expect(result).toHaveText('You reached the goal, but used 4 of 3 steps. Try a shorter way.');
  await page.goto('/playground.html#work-queue');
  await page.getByRole('button', { name: 'Run guided example' }).click();
  await expect(page.locator('#status')).toContainText('Ran 6 steps');
  await check.click();
  await expect(result).toContainText('does not begin with the challenge setup');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('Vietnamese text in the HTTP cache simulator uses the bundled font', async ({ page }) => {
  const fonts = [];
  page.on('response', response => { if (response.url().endsWith('.woff2')) fonts.push([new URL(response.url()).pathname, response.status()]); });
  await page.goto('/playground.html#http-cache');
  await expect(page.locator('#lab-title')).toHaveText('HTTP cache revalidation');
  await page.evaluate(() => { document.getElementById('description').textContent = 'Tiếng Việt: bộ nhớ đệm được xác thực lại'; });
  await expect.poll(() => fonts.map(([path]) => path)).toEqual(expect.arrayContaining([expect.stringMatching(/^\/fonts\/plus-jakarta-sans-vietnamese\./)]));
  expect(fonts.every(([, status]) => status === 200)).toBe(true);
  expect(await page.evaluate(() => document.fonts.ready.then(() => [...document.fonts].filter(font => font.status === 'error').length))).toBe(0);
  expect(await page.evaluate(() => document.fonts.check("16px 'Plus Jakarta Sans'", 'ế'))).toBe(true);
});
