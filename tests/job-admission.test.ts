import { once } from 'node:events';
import express from 'express';
import { expect, it, vi } from 'vitest';
import { identifyCaller } from '../src/platform/auth/access.js';
import { createRuntime } from '../src/app-runtime.js';
import { loadRuntimeConfig } from '../src/platform/config.js';
import { jobsRouter } from '../src/routes/jobs.js';

it('names the per-client limit over HTTP while other clients can still queue', async () => {
  const runtime = createRuntime(loadRuntimeConfig({ NODE_ENV: 'test', EXPERIMENT_JOBS_MAX_PER_CLIENT: '1' }), {});
  vi.spyOn(runtime.experimentRunner, 'hasCapacity').mockReturnValue(false);
  const app = express().set('trust proxy', 1).use(express.json()).use(identifyCaller(runtime.authenticate), jobsRouter(runtime));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing port');
    const submit = (ip: string) => fetch('http://127.0.0.1:' + address.port + '/api/experiments/jobs', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
      body: JSON.stringify({ experimentId: 'snapshot-isolation' }),
    });
    expect((await submit('192.0.2.1')).status).toBe(202);
    const rejected = await submit('192.0.2.1');
    expect(rejected.status).toBe(429);
    expect(await rejected.text()).toContain('Per-client queue limit reached (1 waiting)');
    expect((await submit('192.0.2.2')).status).toBe(202);
  } finally {
    server.closeAllConnections();
    server.close();
    await runtime.shutdown.triggerShutdown('MANUAL');
  }
});
