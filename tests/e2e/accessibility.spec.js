import { test, expect, openHub, runLab } from './fixtures.js';
import { expectAccessible, MOBILE } from './accessibility.js';

const STUDIO_VIEWS = ['notes', 'cards', 'plans', 'scenarios', 'snippets', 'decisions'];

const openDetails = (page, root) => page.locator(`${root} details`).evaluateAll(details => details.forEach(element => { element.open = true; }));

/** Results of labs are scanned in labs.spec.js, where each lab runs anyway. */
for (const [name, viewport, colorScheme] of [['desktop', undefined, 'light'], ['desktop', undefined, 'dark'], ['mobile', MOBILE, 'light'], ['mobile', MOBILE, 'dark']]) {
  test.describe(`accessibility on ${name}, ${colorScheme}`, () => {
    test.use({ colorScheme });
    if (viewport) test.use({ viewport });
    // Each test visits many states, and a scan takes up to a second.
    test.slow();

    test('dashboard', async ({ page }) => {
      await page.goto('/#replication-quorums');
      await expect(page.locator('#exp-title')).not.toHaveText('');
      await expectAccessible(page, 'a lab before its first run');
      await runLab(page, 'replication-quorums');
      await page.locator('#param-readQuorum').fill('1');
      await runLab(page, 'replication-quorums');
      await expect(page.getByRole('region', { name: 'Run comparison' })).toBeVisible();
      for (const tab of ['architecture', 'production', 'challenge', 'json']) {
        await page.locator(`[data-tab="${tab}"]`).click();
        await expectAccessible(page, `the ${tab} tab after a comparison`);
      }
      await page.route('**/api/experiments/run', route => route.fulfill({ status: 503, json: { error: 'Overloaded' } }));
      await page.locator('#run-btn').click();
      await expect(page.locator('#exec-status')).toHaveText('Error');
      await expectAccessible(page, 'a failed run');
      if (name === 'desktop') {
        await page.locator('#topic-search').fill('no such lab');
        await expect(page.locator('#no-topics')).toBeVisible();
        await expectAccessible(page, 'a search without matches');
      }
    });

    test('quests', async ({ page }) => {
      await page.goto('/#event-loop');
      await runLab(page, 'event-loop');
      for (const tab of ['overview', 'campaigns', 'knowledge', 'practice', 'profile', 'progress']) {
        await openHub(page, tab);
        await expectAccessible(page, `the ${tab} section`);
      }
    });

    test('study studio', async ({ page }) => {
      await page.goto('/#event-loop');
      await runLab(page, 'event-loop');
      await runLab(page, 'event-loop');
      const dialog = page.getByRole('dialog');
      const close = async () => { await page.getByRole('button', { name: 'Close dialog' }).click(); await expect(dialog).toBeHidden(); };
      const open = async view => { await page.goto(`/studio.html#${view}`); await expect(page.locator(`#studio-nav [href="#${view}"]`)).toHaveAttribute('aria-current', 'page'); };

      for (const view of STUDIO_VIEWS) {
        await open(view);
        await expectAccessible(page, `the empty ${view} view`);
        await page.getByRole('button', { name: 'Create new', exact: true }).click();
        await expectAccessible(page, `the ${view} form`);
        for (const input of await dialog.locator('input[required], textarea[required]').all()) if (!await input.inputValue()) await input.fill('Example');
        const lab = dialog.locator('select[name="topic"][required]');
        if (await lab.count()) await lab.selectOption('event-loop');
        await dialog.getByRole('button', { name: 'Save record' }).click();
        await expect(dialog).toBeHidden();
        await expectAccessible(page, `the ${view} view with a record`);
      }

      await open('plans');
      await page.getByRole('button', { name: 'Manage steps' }).click();
      await dialog.getByLabel('Lab to add').selectOption('event-loop');
      await dialog.getByRole('button', { name: 'Add step' }).click();
      await expectAccessible(page, 'the steps of a plan');
      await close();

      await open('cards');
      await page.getByRole('button', { name: 'Review due cards' }).click();
      await page.getByRole('button', { name: 'Reveal answer' }).click();
      await expectAccessible(page, 'a card review');

      await open('runs');
      await page.locator('#studio-content .card').nth(1).getByRole('button', { name: 'Set baseline' }).click();
      await expectAccessible(page, 'the experiment history');
      await page.locator('#studio-content .card').first().getByRole('button', { name: 'Compare', exact: true }).click();
      await expectAccessible(page, 'a comparison of runs');
      await close();

      await open('exams');
      await expectAccessible(page, 'the exam choices');
      await page.getByRole('button', { name: 'Start exam' }).click();
      await page.locator('[data-action="answer"]').first().click();
      await expectAccessible(page, 'an exam question');
      await page.getByRole('button', { name: 'Submit exam', exact: true }).click();
      await expectAccessible(page, 'the exam confirmation');
      await dialog.getByRole('button', { name: 'Confirm', exact: true }).click();
      await page.getByRole('button', { name: 'Review answers' }).click();
      await expectAccessible(page, 'the exam review');
      await close();

      await open('settings');
      await expectAccessible(page, 'the settings');
      await page.getByRole('button', { name: 'Import backup' }).click();
      await expectAccessible(page, 'the import dialog');
      await close();
      await page.getByRole('button', { name: 'Reset studio…' }).click();
      await expectAccessible(page, 'the reset confirmation');
      await close();
      for (const view of await page.locator('#studio-nav a').evaluateAll(links => links.map(link => link.hash.slice(1)))) {
        if ([...STUDIO_VIEWS, 'runs', 'exams', 'settings'].includes(view)) continue;
        await open(view);
        await expectAccessible(page, `the ${view} view`);
      }
    });

    test('engineering workbench', async ({ page }) => {
      await page.goto('/workbench.html');
      await expect(page.locator('#count')).toHaveText('160 calculators');
      await expectAccessible(page, 'the calculator directory');
      await page.goto('/workbench.html#bandwidth-delay-product');
      await expect(page.locator('#result .value')).toBeVisible();
      await page.getByRole('button', { name: 'Set baseline' }).click();
      await page.getByLabel('Round-trip time').fill('20');
      await expectAccessible(page, 'a calculator with changed inputs');
      await page.getByRole('button', { name: 'Calculate', exact: true }).click();
      await openDetails(page, '#worksheet');
      await page.locator('#vary').selectOption('rtt');
      await page.locator('#sweep-from').fill('0');
      await page.locator('#sweep-to').fill('80');
      await page.getByRole('button', { name: 'Plot range' }).click();
      await expect(page.locator('.sweep-line')).toBeVisible();
      await expectAccessible(page, 'a calculator with a baseline and a sweep');
    });

    test('systems playground', async ({ page }) => {
      await page.goto('/playground.html');
      await expect(page.locator('#matches')).toHaveText('27 of 27 simulators');
      await expectAccessible(page, 'the simulator directory');
      await page.locator('#groups a').first().click();
      await expect(page.locator('#lab')).toBeVisible();
      await expectAccessible(page, 'a new simulation');
      for (let step = 0; step < 2; step++) await page.getByRole('button', { name: 'Run operation' }).click();
      await openDetails(page, '#lab');
      await expectAccessible(page, 'a simulation with steps');
    });

    test('artifact toolkit', async ({ page }) => {
      await page.goto('/artifacts.html');
      await expect(page.locator('#matches')).toHaveText('213 of 213 tools');
      await expectAccessible(page, 'the tool directory');
      await page.getByLabel('Find a tool').fill('read a json pointer');
      await page.getByRole('link', { name: /Read a JSON Pointer/i }).click();
      await page.getByRole('button', { name: 'Run tool' }).click();
      await expect(page.locator('#status')).toHaveText('Output ready.');
      await expectAccessible(page, 'a tool with output');
      await page.locator('#source').fill('{');
      await page.getByRole('button', { name: 'Run tool' }).click();
      await expect(page.locator('#status')).not.toHaveText('Output ready.');
      await expectAccessible(page, 'a tool with an error');
    });

    test('operations and problem pages', async ({ page }) => {
      await page.goto('/operations.html');
      await expect(page.locator('#active')).not.toHaveText('');
      await expectAccessible(page, 'live operations');
      await page.route('**/api/**', route => route.abort());
      await expectAccessible(page, 'live operations without a server');
    });
  });
}
