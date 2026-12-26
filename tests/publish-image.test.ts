import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const directory = new URL('../.github/workflows/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, directory), 'utf8');

it('lets only the publishing workflow and its caller write packages', () => {
  const writers = readdirSync(directory).flatMap(name => [...read(name).matchAll(/packages:\s*write|write-all/g)].map(() => name));
  expect(writers).toEqual(['ci-cd.yml', 'publish-image.yml']);
});

it('publishes from main only, after every test, and only when the owner has turned it on', () => {
  const job = /\n {2}publish-image:\n(?: {4}.*\n)+/.exec(read('ci-cd.yml'))![0];
  expect(job).toContain("if: github.ref == 'refs/heads/main' && github.event_name == 'push' && vars.PUBLISH_IMAGES == 'true'");
  expect(job).toContain('needs: [test, browser-e2e, build-container]');
  expect(read('publish-image.yml')).toMatch(/\non:\n {2}workflow_call:\n\n/);
});

it.each([['lab:main', 'x'], ['lab@sha256:abc', 'x'], [`lab@sha256:${'a'.repeat(64)}`]])('refuses to publish %s %s', (...args) => {
  const { status, stderr } = spawnSync('bash', ['scripts/publish-image.sh', ...args], { encoding: 'utf8' });
  expect(status).toBe(2);
  expect(stderr).toMatch(/^Name (?:the image by its digest|at least one tag)/);
});
