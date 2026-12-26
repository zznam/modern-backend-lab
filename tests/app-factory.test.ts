import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { createApp } from '../src/app-factory.js';
import { loadRuntimeConfig } from '../src/platform/config.js';

it('keeps client limits and shutdown state local to each application', async () => {
  const instances = [1, 2].map(burst => {
    const config = loadRuntimeConfig({
      NODE_ENV: 'test', RATE_LIMIT_ENABLED: 'true', RATE_LIMIT_BURST: String(burst),
    });
    const app = createApp(config, { clock: () => 100000000 });
    return { app, server: createServer(app) };
  });
  try {
    const [first, second] = await Promise.all(instances.map(async ({ server }) => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No HTTP address');
      return async () => {
        const response = await fetch(`http://127.0.0.1:${address.port}/api/experiments`);
        await response.arrayBuffer();
        return response.status;
      };
    }));
    expect([await first(), await first(), await second()]).toEqual([200, 429, 200]);
    await instances[0].app.shutdownCoordinator.triggerShutdown('MANUAL');
    expect([await second(), await second()]).toEqual([200, 429]);
  } finally {
    for (const { app, server } of instances) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      if (!app.shutdownCoordinator.isDraining()) await app.shutdownCoordinator.triggerShutdown('MANUAL');
    }
  }
});
