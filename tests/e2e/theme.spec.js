import { test, expect } from './fixtures.js';

const PAGES = ['/', '/workbench.html', '/playground.html', '/artifacts.html', '/operations.html', '/studio.html'];
const KEY = 'backend-lab-studio-v1';
const luminance = page => page.evaluate(() => {
  const canvas = getComputedStyle(document.body).backgroundColor === 'rgba(0, 0, 0, 0)' ? document.documentElement : document.body;
  return getComputedStyle(canvas).backgroundColor.match(/\d+/g).slice(0, 3).reduce((sum, value) => sum + Number(value), 0) / 3;
});
const expectTheme = (page, theme) => expect.poll(async () => (await luminance(page)) > 128 ? 'light' : 'dark').toBe(theme);

test('every page follows the system, until a choice overrides it everywhere', async ({ page }) => {
  for (const system of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: system });
    for (const path of PAGES) { await page.goto(path); await expectTheme(page, system); }
  }
  // The system is dark now.
  await page.goto('/workbench.html');
  await page.getByLabel('Theme').selectOption('light');
  await expectTheme(page, 'light');
  for (const path of PAGES) { await page.goto(path); await expectTheme(page, 'light'); }
  await page.goto('/studio.html#settings');
  await expect(page.locator('select[name="theme"]')).toHaveValue('light');
  await page.locator('select[name="theme"]').selectOption('dark');
  await page.locator('[data-form="settings"] button[type="submit"], [data-form="settings"] button:not([type])').first().click();
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/playground.html');
  await expectTheme(page, 'dark');
  await expect(page.getByLabel('Theme')).toHaveValue('dark');
});

test('the first frame already has the chosen theme', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.addInitScript(key => {
    localStorage.setItem(key, JSON.stringify({ settings: { theme: 'dark' } }));
    globalThis.frames_ = [];
    const look = () => {
      if (document.body) globalThis.frames_.push(getComputedStyle(document.documentElement).colorScheme);
      if (globalThis.frames_.length < 20) requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }, KEY);
  for (const path of PAGES) {
    await page.goto(path);
    await expect.poll(() => page.evaluate(() => globalThis.frames_.length)).toBeGreaterThanOrEqual(20);
    expect([path, ...new Set(await page.evaluate(() => globalThis.frames_))]).toEqual([path, 'dark']);
  }
});

test('changing the theme keeps saved work, and other tabs follow', async ({ page, context }) => {
  await page.goto('/studio.html#notes');
  await page.getByRole('button', { name: 'Create new', exact: true }).click();
  const dialog = page.getByRole('dialog');
  for (const input of await dialog.locator('input[required], textarea[required]').all()) if (!await input.inputValue()) await input.fill('Keep me');
  await dialog.getByRole('button', { name: 'Save record' }).click();
  await expect(dialog).toBeHidden();
  const other = await context.newPage();
  await other.goto('/');
  await other.getByLabel('Theme').selectOption('dark');
  await expectTheme(page, 'dark');
  await page.reload();
  await expect(page.locator('#studio-content')).toContainText('Keep me');
  // A workspace that cannot be read stays as it is. The choice still works on this page.
  await other.evaluate(key => localStorage.setItem(key, '{broken'), KEY);
  await other.getByLabel('Theme').selectOption('light');
  await expectTheme(other, 'light');
  expect(await other.evaluate(key => localStorage.getItem(key), KEY)).toBe('{broken');
});
