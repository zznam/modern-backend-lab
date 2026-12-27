import { expect, it } from 'vitest';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createApp } from '../src/app-factory.js';
import { loadRuntimeConfig } from '../src/platform/config.js';

it('fits 50 pool sizes into a single slot, matches single runs and validates the full range', async () => {
  const app = createApp(loadRuntimeConfig({ NODE_ENV: 'test', EXPERIMENTS_MAX_CONCURRENT: '1' }));
  const server = createServer(app).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing address');
    const post = (path: string, body: object) => fetch('http://127.0.0.1:' + address.port + '/api/experiments/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const experimentId = 'pool-queueing';
    const range = { experimentId, control: 'poolSize', start: 1, end: 50, step: 1 };
    const sweep = await post('sweeps', range);
    expect(sweep.status).toBe(200);
    const { data } = await sweep.json() as { data: { series: { value: number; metrics: unknown }[] } };
    expect(data.series).toHaveLength(50);
    for (const [i, point] of data.series.entries()) {
      const one = await post('run', { experimentId, params: { poolSize: i + 1 } });
      expect(one.headers.get('X-Cache')).toBe('HIT');
      expect(point).toEqual({ value: i + 1, metrics: (await one.json() as {data: {metrics: unknown}}).data.metrics });
    }
    const reverse = await post('sweeps', { ...range, start: 3, end: 1, step: -2 });
    expect(await reverse.json()).toMatchObject({ data: { series: [{ value: 3 }, { value: 1 }] } });
    for (const invalid of [
      { end: 51 }, { step: 0 }, { step: -1 }, { step: 2 }, { params: { poolSize: 1 } },
      { experimentId: 'memory-leak' }, { control: 'nope' }, { params: { serviceMs: 0 } },
      { experimentId: 'consensus-quorum', control: 'clusterSize', start: 3, end: 5 },
    ]) expect((await post('sweeps', { ...range, ...invalid })).status).toBe(400);
  } finally {
    server.closeAllConnections();
    server.close();
    await app.shutdownCoordinator.triggerShutdown('MANUAL');
  }
});
