import { expect, runLab, test } from './fixtures.js';

test('a second visit asks for no script, style or font', async ({ page }) => {
  // A transfer size of zero means the browser used its cache without asking the server.
  for (const path of ['/', '/studio.html', '/workbench.html', '/playground.html', '/artifacts.html']) {
    await page.goto(path, { waitUntil: 'networkidle' });
    await page.goto('about:blank');
    await page.goto(path, { waitUntil: 'networkidle' });
    const fetched = await page.evaluate(() => performance.getEntriesByType('resource')
      .filter(entry => /\.(js|css|woff2)$/.test(new URL(entry.name).pathname)).map(entry => [entry.name, entry.transferSize]));
    expect(fetched.length, path).toBeGreaterThan(1);
    expect(fetched.filter(([, size]) => size > 0), path).toEqual([]);
  }
});

test('a page from an earlier version can still load a part it had not loaded', async ({ page }) => {
  await page.goto('/#event-loop');
  // The page asks for the hash of an older build, which this server no longer has.
  const location = await page.evaluate(async () => {
    const response = await fetch('/renderers/event-loop.0123456789.js');
    return { url: new URL(response.url).pathname, ok: response.ok };
  });
  expect(location.ok).toBe(true);
  expect(location.url).toMatch(/^\/renderers\/event-loop\.(?!0123456789)[0-9a-f]{10}\.js$/);
  await runLab(page, 'event-loop');
});
