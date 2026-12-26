// Not the shared fixture: it fails on every policy violation, and this test causes one.
import { expect, test } from '@playwright/test';

test.skip(Boolean(process.env.E2E_BASE_URL), 'A deployment keeps its metrics private.');

test('the browser reports a blocked script, and the server counts it', async ({ page, request }) => {
  const count = async () => Number(/^csp_violations_total\{directive="script-src-elem"\} (\d+)$/m.exec(await (await request.get('/metrics')).text())?.[1] ?? 0);
  const before = await count();
  await page.goto('/');
  await page.evaluate(() => {
    const script = document.createElement('script');
    script.src = 'https://blocked.example/tracker.js?visitor=1';
    document.head.append(script);
  });
  await expect.poll(count).toBeGreaterThan(before);
});
