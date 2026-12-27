import { afterAll, beforeAll, expect, it } from 'vitest';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createApp } from '../src/app-factory.js';
import { loadRuntimeConfig } from '../src/platform/config.js';

const app = createApp(loadRuntimeConfig({ NODE_ENV: 'test' }));
const server = createServer(app);
let base: string;
beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  base = 'http://127.0.0.1:' + address.port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await app.shutdownCoordinator.triggerShutdown('MANUAL');
});

it('derives Allow from each resource and agrees with the OpenAPI paths', async () => {
  const { paths } = await (await fetch(base + '/api/openapi.json')).json() as { paths: Record<string, object> };
  expect(Object.keys(paths).length).toBeGreaterThan(20);
  for (const [path, operations] of Object.entries(paths)) {
    const url = base + path.replaceAll('{id}', 'example');
    const verbs = Object.keys(operations).filter(key => /^(get|patch|post|put|delete)$/.test(key)).map(key => key.toUpperCase());
    if (verbs.includes('GET')) verbs.push('HEAD');
    verbs.push('OPTIONS');
    for (const method of ['PUT', 'OPTIONS']) {
      const response = await fetch(url, { method });
      expect(response.status, method + ' ' + path).toBe(method === 'PUT' ? 405 : 204);
      expect(response.headers.get('Allow')?.split(/, */).sort(), path).toEqual([...verbs].sort());
      if (method === 'OPTIONS') expect(await response.text()).toBe('');
      else await response.arrayBuffer();
    }
  }
  for (const method of ['DELETE', 'OPTIONS']) {
    expect((await fetch(base + '/api/unknown/path', { method })).status).toBe(404);
  }
  expect((await fetch(base + '/api/v1/orders', { method: 'HEAD' })).status).toBe(200);
});

it('serves every published problem as JSON and accessible HTML, including a real type link', async () => {
  const result = await fetch(base + '/api/v1/orders', { method: 'DELETE', headers: { accept: 'application/problem+json' } });
  const { type } = await result.json() as { type: string };
  expect(type).toBe('/problems/method-not-allowed');
  const index = await (await fetch(base + '/problems')).json() as Array<{ type: string }>;
  expect(index.some(item => item.type === type)).toBe(true);
  for (const item of index) {
    const response = await fetch(base + item.type);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      type: item.type, meaning: expect.any(String), cause: expect.any(String), retry: expect.any(String), example: expect.any(String),
    });
    const html = await fetch(base + item.type, { headers: { accept: 'text/html' } });
    expect(html.headers.get('content-type')).toContain('text/html');
    expect(await html.text()).toContain('<h1>');
  }
  expect((await fetch(base + '/problems/unknown')).status).toBe(404);
});
