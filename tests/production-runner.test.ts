import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('pins both production browser images to the locked Playwright release', () => {
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  const version = lock.packages['node_modules/@playwright/test'].version;
  for (const name of ['Dockerfile.e2e', 'ops/local-runner/Dockerfile']) {
    const image = readFileSync(name, 'utf8').split('\n').find(line => line.startsWith('FROM '));
    expect(image, name).toContain(`mcr.microsoft.com/playwright:v${version}-noble@sha256:`);
  }
});

it('checks the installed package against the actual runner before running production tests', () => {
  const workflow = readFileSync('.github/workflows/production-e2e.yml', 'utf8');
  const guard = workflow.slice(workflow.indexOf('Verify pinned browser version'), workflow.indexOf('Run all desktop'));
  expect(guard).toContain('/ms-playwright/.docker-info');
  expect(guard).toContain("require('@playwright/test/package.json').version");
  expect(guard).not.toMatch(/\d+\.\d+\.\d+/);
});
