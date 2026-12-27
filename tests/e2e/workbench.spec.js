import { expect, test } from './fixtures.js';

test('find a calculator, compare a capacity change, and reset to the example', { tag: '@engines' }, async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Engineering workbench' }).click();
  await expect(page.locator('#count')).toHaveText('160 calculators');
  await page.getByLabel('Engineering area').selectOption('Data systems');
  await expect(page.locator('#count')).toHaveText('36 calculators');
  await page.getByLabel('Find a calculator').fill('no such model');
  await expect(page.locator('#count')).toContainText('No calculators match');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await page.getByLabel('Find a calculator').fill('bandwidth-delay');
  await page.getByRole('link', { name: /Bandwidth-delay product/ }).click();
  await expect(page).toHaveURL(/#bandwidth-delay-product$/);
  await expect(page.locator('#result .value')).toHaveText('5,000,000');
  await page.getByRole('button', { name: 'Set baseline' }).click();
  await page.locator('.skip').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#main')).toBeFocused();
  await expect(page).toHaveURL(/#bandwidth-delay-product$/);
  await expect(page.locator('#baseline-info')).toContainText('5,000,000');
  await page.getByLabel('Round-trip time').fill('20');
  await expect(page.locator('#result')).toContainText('Inputs changed');
  await expect(page.getByRole('button', { name: 'Set baseline' })).toBeDisabled();
  await page.getByRole('button', { name: 'Calculate', exact: true }).click();
  await expect(page.locator('#result .value')).toHaveText('2,500,000');
  await expect(page.locator('#delta')).toContainText('-2,500,000 bytes');
  await page.getByRole('button', { name: 'Reset inputs' }).click();
  await expect(page.locator('#delta')).toHaveText('Change · 0 bytes');
  await page.getByRole('button', { name: 'Clear baseline' }).click();
  await expect(page.locator('#comparison')).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('link', { name: 'All calculators' }).click();
  await expect(page.getByLabel('Find a calculator')).toHaveValue('bandwidth-delay');
});

test('recover from a catalog failure and retry a failed calculation', async ({ page }) => {
  await page.route('**/api/workbench', route => route.fulfill({ status: 503, body: '' }), { times: 1 });
  await page.goto('/workbench.html#bandwidth-delay-product');
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.locator('#result .value')).toBeVisible();
  await page.route('**/api/workbench/bandwidth-delay-product', route => route.fulfill({
    status: 503, json: { error: 'Temporarily unavailable' },
  }), { times: 1 });
  await page.getByLabel('Round-trip time').fill('0');
  await page.getByRole('button', { name: 'Calculate', exact: true }).click();
  await expect(page.locator('#result')).toHaveText('Temporarily unavailable');
  await page.getByRole('button', { name: 'Calculate', exact: true }).click();
  await expect(page.locator('#result .value')).toHaveText('0');
  await page.reload();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Bandwidth-delay product');
  await expect(page.locator('#result .value')).toHaveText('5,000,000');
});

test('express an absolute change in availability in percentage points', async ({ page }) => {
  await page.goto('/workbench.html#serial-availability');
  await page.getByLabel('First service availability').fill('100');
  await page.getByLabel('Second service availability').fill('98');
  await page.getByRole('button', { name: 'Calculate', exact: true }).click();
  await expect(page.locator('#result .value')).toHaveText('98');
  await page.getByRole('button', { name: 'Set baseline' }).click();
  await page.getByLabel('Second service availability').fill('99');
  await page.getByRole('button', { name: 'Calculate', exact: true }).click();
  await expect(page.locator('#delta')).toHaveText('Change · +1 percentage point');
});

test('open a calculated scenario in another tab, then recover from an invalid link', async ({ page, context }) => {
  await page.goto('/workbench.html?from=directory#bandwidth-delay-product');
  await page.getByLabel('Round-trip time').fill('20');
  await expect(page.locator('#share')).toBeHidden();
  await page.getByRole('button', { name: 'Calculate', exact: true }).click();
  await page.getByText('Share these inputs', { exact: true }).click();
  const link = await page.getByLabel('Scenario link').inputValue();
  const url = new URL(link);
  expect(url.search).toBe('');
  expect(url.hash).toBe('#bandwidth-delay-product?rate=1000&rtt=20');
  await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { value: undefined }); });
  await page.getByRole('button', { name: 'Copy link' }).click();
  await expect(page.getByLabel('Scenario link')).toBeFocused();
  await expect(page.locator('#copy-status')).toContainText('Link selected');

  const reader = await context.newPage();
  await reader.goto(link);
  await expect(reader.locator('#result .value')).toHaveText('2,500,000');
  await expect(reader.getByLabel('Round-trip time')).toHaveValue('20');
  await reader.goto(link + '&rtt=30');
  await expect(reader.locator('#result')).toContainText('repeats Round-trip time');
  await expect(reader.locator('#share')).toBeHidden();
  await reader.getByRole('button', { name: 'Reset inputs' }).click();
  await expect(reader.locator('#result .value')).toHaveText('5,000,000');
  await expect(reader).toHaveURL(/#bandwidth-delay-product$/);
});

test('browse and calculate in all three new workbench areas', async ({ page }) => {
  await page.goto('/workbench.html');
  for (const [domain, id, inputs, expected] of [
    ['Messaging systems', 'partition-remap', { before: 2, after: 4 }, '50'],
    ['Search engineering', 'search-rrf', { lexicalRank: 3, vectorRank: 3, constant: 1 }, '0.5'],
    ['Media delivery', 'media-yuv420-frame', { width: 5, height: 3, sampleBytes: 2 }, '54'],
  ]) {
    await page.getByLabel('Engineering area').selectOption(domain);
    await expect(page.locator('#count')).toHaveText('18 calculators');
    await page.locator(`#groups a[href="#${id}"]`).click();
    for (const [key, value] of Object.entries(inputs)) await page.locator('#field-' + key).fill(String(value));
    await page.getByRole('button', { name: 'Calculate', exact: true }).click();
    await expect(page.locator('#result .value')).toHaveText(expected);
    await expect(page.locator('#assumption')).not.toBeEmpty();
    await page.getByRole('link', { name: 'All calculators' }).click();
  }
});

test('compare multiple values, recover from a bad sample and apply one row', async ({ page }) => {
  await page.goto('/workbench.html#bandwidth-delay-product');
  await page.getByText('Compare input values', { exact: true }).click();
  await page.locator('#vary').selectOption('rtt');
  const samples = page.locator('#samples');
  const submit = page.getByRole('button', { name: 'Compare values' });
  await samples.fill('0, -1, 80');
  await submit.click();
  await expect(page.locator('#compare-status')).toContainText('Value 2');
  await samples.fill('0, 20, 80');
  await submit.click();
  await expect(page.locator('#compare-results tbody tr')).toHaveCount(3);
  await expect(page.locator('#compare-results')).toContainText('-2,500,000 bytes');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('button', { name: 'Use 20 ms' }).click();
  await expect(page.locator('#result .value')).toHaveText('2,500,000');
  await expect(page.locator('#compare-results tbody tr')).toHaveCount(0);
  await expect(page.locator('#field-rtt')).toHaveValue('20');
});

test('plot a range, read it from the keyboard and compare it with the table', async ({ page }) => {
  await page.goto('/workbench.html#bandwidth-delay-product');
  await page.getByText('Compare input values', { exact: true }).click();
  await page.locator('#vary').selectOption('rtt');
  await page.locator('#sweep-from').fill('0');
  await page.locator('#sweep-to').fill('80');
  await page.locator('#sweep-points').fill('9');
  await page.getByRole('button', { name: 'Plot range' }).click();
  await expect(page.locator('.sweep-line')).toBeVisible();
  const slider = page.getByRole('slider', { name: 'Read a point' });
  await page.getByText('Show these points as a table').click();
  const rows = page.locator('#compare-results tbody tr');
  await expect(rows).toHaveCount(9);
  await slider.focus();
  for (let i = 0; i < 9; i++) {
    const reading = await slider.getAttribute('aria-valuetext');
    await expect(page.locator('.sweep-reading')).toHaveText(reading);
    const [input, result] = reading.split(': ');
    await expect(rows.nth(i)).toContainText(input);
    await expect(rows.nth(i)).toContainText(result);
    await page.keyboard.press('ArrowRight');
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('chain three calculators, change the first input and reopen the shared link', async ({ page, context }) => {
  await page.goto('/workbench.html#closed-loop-throughput');
  await page.locator('#feed-target').selectOption('request-storage-growth rate');
  await page.getByRole('button', { name: 'Start a chain' }).click();
  await expect(page.locator('#chain-title')).toBeFocused();
  await expect(page.locator('#chain-status')).toHaveText('Calculated 2 steps.');
  await page.locator('#chain-next').selectOption('database-restore-time base');
  await page.getByRole('button', { name: 'Add step' }).click();
  await expect(page.locator('#chain-status')).toHaveText('Calculated 3 steps.');
  const last = page.locator('.chain-result').nth(2);
  const before = await last.textContent();
  await page.locator('#chain-0-clients').fill('400');
  await page.getByRole('button', { name: 'Calculate chain' }).click();
  await expect(page.locator('#chain-status')).toHaveText('Calculated 3 steps.');
  await expect(last).not.toHaveText(before);
  const after = await last.textContent();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  const other = await context.newPage();
  await other.goto(await page.getByLabel('Chain link').inputValue());
  await expect(other.locator('.chain-result').nth(2)).toHaveText(after);
  await expect(other.locator('#chain-0-clients')).toHaveValue('400');

  // An input can go back to a typed value, which starts from the value it had.
  await page.locator('#chain-2-base-source').selectOption('');
  await expect(page.locator('#chain-2-base')).toBeVisible();
  await expect(page.locator('#chain-2-base-source')).toBeFocused();
  await expect(last).toHaveText(after);
  await other.goto('/workbench.html#chain?steps=broken');
  await expect(other.locator('#chain-status')).toHaveText('The chain link is unreadable.');
});

test('share a comparison with a pinned baseline and restore its original inputs', async ({ page, context }) => {
  await page.goto('/workbench.html#bandwidth-delay-product?rate=1000&rtt=60');
  await page.getByRole('button', { name: 'Set baseline' }).click();
  await page.getByLabel('Round-trip time').fill('20');
  await page.getByRole('button', { name: 'Calculate', exact: true }).click();
  await page.getByText('Compare input values', { exact: true }).click();
  await page.locator('#vary').selectOption('rtt');
  await page.locator('#samples').fill('0, 20, 80');
  await page.getByRole('button', { name: 'Compare values' }).click();
  await expect(page.locator('#compare-results tbody tr')).toHaveCount(3);
  await page.getByRole('button', { name: 'Share comparison' }).click();
  await expect(page.getByLabel('Scenario link')).toBeFocused();
  const link = await page.getByLabel('Scenario link').inputValue();

  const reader = await context.newPage();
  await reader.goto(link);
  await expect(reader.locator('#result .value')).toHaveText('2,500,000');
  await expect(reader.locator('#baseline-info')).toContainText('7,500,000 bytes');
  await expect(reader.locator('#delta')).toContainText('-5,000,000 bytes');
  await expect(reader.locator('#baseline-changes')).toContainText('Round-trip time');
  await expect(reader.locator('#vary')).toHaveValue('rtt');
  await expect(reader.locator('#samples')).toHaveValue('0, 20, 80');
  await expect(reader.locator('#compare-results tbody tr')).toHaveCount(3);
  await expect(reader.locator('#compare-results tbody tr').last()).toContainText('+7,500,000 bytes');
  await reader.getByRole('button', { name: 'Restore baseline inputs' }).click();
  await expect(reader.locator('#result .value')).toHaveText('7,500,000');
  await expect(reader.getByLabel('Round-trip time')).toHaveValue('60');
  await expect(reader.locator('#compare-results tbody tr')).toHaveCount(0);
  await reader.getByRole('button', { name: 'Clear baseline' }).click();
  await reader.getByText('Share these inputs', { exact: true }).click();
  expect(new URL(await reader.getByLabel('Scenario link').inputValue()).hash).toBe('#bandwidth-delay-product?rate=1000&rtt=60');
});

test('share a plotted range, skip invalid points and clear stale results on edits', async ({ page }) => {
  await page.goto('/workbench.html#in-sync-write-admission');
  await page.getByText('Compare input values', { exact: true }).click();
  await page.locator('#vary').selectOption('minimum');
  await page.locator('#sweep-from').fill('1');
  await page.locator('#sweep-to').fill('5');
  await page.locator('#sweep-points').fill('5');
  await page.getByRole('button', { name: 'Plot range' }).click();
  await expect(page.locator('.sweep-missing')).toHaveCount(2);
  await page.getByText('Share these inputs', { exact: true }).click();
  const link = await page.getByLabel('Scenario link').inputValue();
  await page.goto(link);
  await page.reload();
  await expect(page.locator('.sweep-missing')).toHaveCount(2);
  await expect(page.locator('#vary')).toHaveValue('minimum');
  await expect(page.locator('#sweep-to')).toHaveValue('5');
  await expect(page.locator('#sweep-points')).toHaveValue('5');
  await page.getByText('Show these points as a table').click();
  const rows = page.locator('#compare-results tbody tr');
  await expect(rows).toHaveCount(5);
  await expect(rows.last()).toContainText('No valid result');
  await expect(rows.last().getByRole('button')).toHaveCount(0);
  await page.locator('#sweep-to').fill('3');
  await expect(page.locator('#compare-results')).toBeEmpty();
  await page.getByText('Share these inputs', { exact: true }).click();
  expect(await page.getByLabel('Scenario link').inputValue()).not.toBe(link);
});

test('a late chain response cannot replace an edit or publish outdated results', async ({ page }) => {
  await page.goto('/workbench.html#closed-loop-throughput');
  await page.locator('#feed-target').selectOption('request-storage-growth rate');
  await page.getByRole('button', { name: 'Start a chain' }).click();
  await expect(page.locator('#chain-status')).toHaveText('Calculated 2 steps.');
  // A shared calculation captures unlinked defaults even for steps added without typing.
  const link = new URL(await page.getByLabel('Chain link').inputValue());
  const steps = JSON.parse(new URLSearchParams(link.hash.split('?')[1]).get('steps'));
  expect(steps[1][1]).toMatchObject({ record: 600 });
  expect(steps[1][1]).not.toHaveProperty('rate');
  const first = page.locator('#chain-0-clients');
  const submitted = Promise.withResolvers();
  const release = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  await page.route('**/api/workbench/chain', async route => {
    const response = await route.fetch();
    submitted.resolve();
    await release.promise;
    await route.fulfill({ response }).catch(() => {});
    delivered.resolve();
  }, { times: 1 });
  try {
    await first.fill('400');
    await page.getByRole('button', { name: 'Calculate chain' }).click();
    await submitted.promise;
    await first.fill('600');
  } finally {
    release.resolve();
  }
  await delivered.promise;
  await expect(page.locator('#chain-share')).toBeHidden();
  await expect(page.locator('#chain-add')).toBeHidden();
  await expect(page.locator('.chain-result').first()).toContainText('not calculated');
  await expect(first).toHaveValue('600');
  await page.getByRole('button', { name: 'Calculate chain' }).click();
  await expect(page.locator('.chain-result').first()).toContainText('3,000 requests/s');
  await expect(page.locator('#chain-share')).toBeVisible();
});

test('inspect one step with its linked inputs as a worksheet and return to the chain', async ({ page }) => {
  // Original compact links can omit defaults and omit typed values for linked inputs.
  const stepData = [['closed-loop-throughput', { clients: 400 }, {}], ['request-storage-growth', {}, { rate: 0 }]];
  await page.goto('/workbench.html#chain?steps=' + encodeURIComponent(JSON.stringify(stepData)));
  await expect(page.locator('#chain-status')).toHaveText('Calculated 2 steps.');
  await expect(page.locator('.chain-linked-value')).toHaveText('2,000 requests/s');
  const chain = page.url();
  await page.getByRole('link', { name: 'Open step 2 as a worksheet' }).click();
  await expect(page.getByRole('heading', { name: 'Storage growth from requests' })).toBeVisible();
  await expect(page.locator('#field-rate')).toHaveValue('2000');
  await expect(page.locator('#field-record')).toHaveValue('600');
  await page.goBack();
  await expect(page).toHaveURL(chain);
  await expect(page.locator('#chain-status')).toHaveText('Calculated 2 steps.');
  await expect(page.locator('#chain-1-rate-source')).toHaveValue('0');
  await page.locator('#chain-0-clients').fill('500');
  await expect(page.locator('.chain-linked-value')).toBeHidden();
  await expect(page.getByRole('link', { name: 'Open step 2 as a worksheet' })).toBeHidden();
});

test('apply a chart point from the keyboard only when the model has a result', async ({ page }) => {
  await page.goto('/workbench.html#in-sync-write-admission?_vary=minimum&_range=1,5,5');
  const slider = page.getByRole('slider', { name: 'Read a point' });
  await slider.focus();
  await page.keyboard.press('End');
  const apply = page.getByRole('button', { name: 'Use selected point' });
  await expect(apply).toBeDisabled();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expect(apply).toBeEnabled();
  await page.keyboard.press('Tab');
  await expect(apply).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#field-minimum')).toHaveValue('3');
  await expect(page.locator('#field-minimum')).toBeFocused();
  await expect(page.locator('#result .value')).toHaveText('90.25');
  await expect(page.locator('#compare-results')).toBeEmpty();
});
