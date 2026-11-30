import { expect, test } from './fixtures.js';

test('find a calculator, compare a capacity change, and reset to the example', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Engineering workbench' }).click();
  await expect(page.locator('#count')).toHaveText('105 calculators');
  await page.getByLabel('Engineering area').selectOption('Data systems');
  await expect(page.locator('#count')).toHaveText('35 calculators');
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
