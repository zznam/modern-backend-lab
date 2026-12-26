import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createApp } from '../src/app-factory.js';
import type { AppDependencies } from '../src/app-runtime.js';
import { DualModePostgresAdapter } from '../src/02-api-security-db/adapters/dual-mode-adapters.js';
import { OrderDatabase } from '../src/02-api-security-db/rest-standards/rest-controller.js';
import { createApiKey, SCOPES } from '../src/platform/auth/api-keys.js';
import { ClientSlots } from '../src/platform/client-slots.js';
import { loadRuntimeConfig } from '../src/platform/config.js';
import { clientAddress } from '../src/platform/rate-limit.js';
import { refuseUpgrade, upgradeAddress } from '../src/platform/websocket-admission.js';

const metricsToken = 'f'.repeat(40);
const operator = createApiKey('operator', SCOPES);
const reader = createApiKey('reader', ['read']);
const limited = createApiKey('limited', ['read', 'run']);
const keys = JSON.stringify([operator.record, reader.record, { ...limited.record, rateLimit: { burst: 3, refillPerSecond: 1 } }]);
const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function start(env: Record<string, string>, dependencies: AppDependencies = {}) {
  const app = createApp(loadRuntimeConfig({ ACCESS_LOG_ENABLED: 'false', LOAD_SHEDDING_ENABLED: 'false', ...env }), dependencies);
  const server: Server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await app.shutdownCoordinator.triggerShutdown('MANUAL');
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return async (path: string, headers: Record<string, string> = {}, init: RequestInit = {}) => {
    const response = await fetch(base + path, { headers, ...init });
    return { status: response.status, headers: response.headers, text: await response.text() };
  };
}

describe('operational detail in production', () => {
  const secretive = () => {
    const postgres = new DualModePostgresAdapter('postgresql://someone:secret-password@127.0.0.1:1/private_db');
    cleanups.push(() => postgres.close());
    return { postgres, orders: new OrderDatabase() };
  };

  it('is hidden from anonymous callers and open to the metrics token', async () => {
    const get = await start({ NODE_ENV: 'production', METRICS_TOKEN: metricsToken }, secretive());
    const [health, ready, metrics, slo] = await Promise.all(['/api/v1/health', '/api/v1/ready', '/metrics', '/api/v1/slo'].map(path => get(path)));
    expect(Object.keys(JSON.parse(health.text)).sort()).toEqual(['status', 'timestamp']);
    expect(JSON.parse(ready.text)).toMatchObject({ deployment: { id: null }, load: { openWebSockets: 0 } });
    expect(JSON.parse(ready.text).adapters).toEqual({
      postgres: { mode: 'LIVE_DATABASE', status: 'DISCONNECTED' }, redis: { mode: 'IN_MEMORY_FALLBACK', status: 'FALLBACK_READY' },
    });
    expect([metrics.status, slo.status]).toEqual([401, 200]);
    // What the Live operations page reads must stay public.
    expect(JSON.parse(slo.text)).toMatchObject({ windows: expect.any(Array), latency: expect.any(Object), observedSince: expect.any(String) });
    expect(slo.text).not.toContain('tracing');
    expect(JSON.parse(ready.text).load).toHaveProperty('activeExperiments');
    for (const { text } of [health, ready, metrics, slo]) expect(text).not.toMatch(/heap|private_db|127\.0\.0\.1|someone|secret/i);

    const detail = bearer(metricsToken);
    expect((await get('/metrics', detail)).text).toContain('http_requests_total');
    expect((await get('/api/v1/health', detail)).text).toContain('heap');
    const detailed = (await get('/api/v1/ready', detail)).text;
    expect(detailed).toContain('private_db');
    expect(detailed).not.toContain('secret-password');
    expect((await get('/metrics', bearer('e'.repeat(40)))).status).toBe(401);
    // The token is for reading metrics. It must not run labs.
    expect((await get('/api/experiments/replication-quorums/result', detail)).status).toBe(403);
  });

  it('stays open in development', async () => {
    const get = await start({ NODE_ENV: 'development' }, secretive());
    expect((await get('/metrics')).status).toBe(200);
    expect((await get('/api/v1/health')).text).toContain('heap');
    expect((await get('/api/v1/ready')).text).toContain('private_db');
  });

  it('refuses a weak or ambiguous metrics token at startup', () => {
    for (const env of [{ METRICS_TOKEN: 'short' }, { METRICS_TOKEN: `REPLACE_ME${'x'.repeat(40)}` }, { METRICS_TOKEN: metricsToken, METRICS_TOKEN_FILE: '/x' }, { METRICS_TOKEN_FILE: '/nonexistent' }]) {
      expect(() => loadRuntimeConfig(env)).toThrow('METRICS_TOKEN');
    }
  });
});

describe('rate limits per caller', () => {
  const env = { NODE_ENV: 'test', AUTH_MODE: 'optional', API_KEYS: keys, RATE_LIMIT_ENABLED: 'true', RATE_LIMIT_BURST: '6', RATE_LIMIT_REFILL_PER_SECOND: '1' };
  const remaining = (response: { headers: Headers }) => /r=(\d+)/.exec(response.headers.get('ratelimit')!)![1];

  it('gives each key its own budget, and anonymous callers the budget of their address', async () => {
    const get = await start(env, { clock: () => 0 });
    const spend = async (headers: Record<string, string>) => {
      const seen = [];
      for (let i = 0; i < 7; i++) { const response = await get('/api/artifact-tools', headers); seen.push(response.status === 429 ? 'no' : remaining(response)); }
      return seen.join(' ');
    };
    expect(await spend(bearer(operator.key))).toBe('5 4 3 2 1 0 no');
    expect(await spend(bearer(reader.key))).toBe('5 4 3 2 1 0 no');
    expect(await spend(bearer(limited.key))).toBe('2 1 0 no no no no');
    expect(await spend({})).toBe('5 4 3 2 1 0 no');
    // Guessing keys spends the budget of the address, so it cannot go on without limit.
    expect((await get('/api/artifact-tools', bearer('mbl_guess'))).status).toBe(429);
    expect((await get('/api/artifact-tools', bearer(limited.key))).headers.get('ratelimit-policy')).toBe('"burst";q=3;w=3');
    expect((await get('/api/artifact-tools')).headers.get('ratelimit-policy')).toBe('"burst";q=6;w=6');
  });

  it('charges more for running a lab than for reading', async () => {
    const get = await start({ ...env, RATE_LIMIT_BURST: '30' }, { clock: () => 0 });
    const lab = '/api/experiments/replication-quorums/result';
    expect(remaining(await get(lab))).toBe('25');
    // However the URL is written, it reaches the same route at the same price.
    expect(remaining(await get('/API/Experiments/replication-quorums/result/'))).toBe('20');
    expect(remaining(await get(lab, {}, { method: 'HEAD' }))).toBe('15');
    const body = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' };
    expect(remaining(await get('/api/experiments/run', {}, body))).toBe('10');
    expect(remaining(await get('/api/experiments/sweeps', {}, body))).toBe('0');
    const refused = await get('/api/experiments');
    expect([refused.status, refused.headers.get('retry-after')]).toEqual([429, '1']);
    // A key whose whole budget is smaller than the price can still run one lab.
    expect((await get(lab, bearer(limited.key))).status).toBe(200);
    expect((await get(lab, bearer(limited.key))).headers.get('retry-after')).toBe('3');
  });

  it('keeps results out of shared caches when a key is required', async () => {
    const lab = '/api/experiments/replication-quorums/result';
    expect((await (await start({ ...env, AUTH_MODE: 'required' }))(lab, bearer(operator.key))).headers.get('cache-control')).toMatch(/^private,/);
    expect((await (await start(env))(lab)).headers.get('cache-control')).toMatch(/^public,/);
  });

  it('treats an IPv6 network as one client', () => {
    const same = ['2001:db8:1:2::1', '2001:DB8:1:2:ffff:ffff:ffff:ffff', '2001:0db8:0001:0002::'];
    expect(new Set(same.map(clientAddress))).toEqual(new Set(['2001:db8:1:2::/64']));
    expect(clientAddress('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
    expect([clientAddress('::1'), clientAddress('fe80::1%en0')]).toEqual(['0:0:0:0::/64', 'fe80:0:0:0::/64']);
    expect([clientAddress('::ffff:192.0.2.7'), clientAddress('192.0.2.7'), clientAddress(undefined)]).toEqual(['192.0.2.7', '192.0.2.7', 'unknown']);
  });
});

describe('connections per client', () => {
  it('counts slots per client and forgets clients that hold none', () => {
    const slots = new ClientSlots();
    const release = slots.take('a', 1)!;
    expect(slots.take('a', 1)).toBeNull();
    expect(slots.take('b', 1)).not.toBeNull();
    release();
    release();
    expect(slots.count('a')).toBe(0);
    expect(slots.take('a', 1)).not.toBeNull();
  });

  it('caps the event streams of one client and frees the slot when a stream closes', async () => {
    const app = createApp(loadRuntimeConfig({ NODE_ENV: 'test', TRUST_PROXY_HOPS: '1', EVENT_STREAM_MAX_PER_CLIENT: '2', AUTH_MODE: 'optional', API_KEYS: keys }));
    const server = createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await app.shutdownCoordinator.triggerShutdown('MANUAL'); });
    // Node cancels the body of a response that nothing refers to, which would free the slot early.
    const held: Response[] = [];
    const open = async (address: string, headers = {}) => {
      const controller = new AbortController();
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/experiments/events`, { signal: controller.signal, headers: { 'X-Forwarded-For': address, ...headers } });
      held.push(response);
      return { status: response.status, close: () => controller.abort() };
    };
    const first = await open('192.0.2.1');
    expect([first.status, (await open('192.0.2.1')).status, (await open('192.0.2.1')).status]).toEqual([200, 200, 429]);
    expect([(await open('192.0.2.2')).status, (await open('192.0.2.1', bearer(reader.key))).status]).toEqual([200, 200]);
    first.close();
    await expect.poll(async () => (await open('192.0.2.1')).status).toBe(200);
  });

  it('checks the origin, the key and the limit before the upgrade', async () => {
    let logs = '';
    const server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: '0', TRUST_PROXY_HOPS: '1', AUTH_MODE: 'optional', API_KEYS: keys, ALLOWED_ORIGINS: 'https://friend.example' },
    });
    server.stdout.on('data', chunk => { logs += chunk; });
    const sockets: WebSocket[] = [];
    try {
      await expect.poll(() => logs, { timeout: 20000 }).toMatch(/(?:localhost|127\.0\.0\.1):\d+/);
      const port = /(?:localhost|127\.0\.0\.1):(\d+)/.exec(logs)![1];
      const connect = (address: string, headers: Record<string, string> = {}) => new Promise<number | 'open'>(resolve => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { 'X-Forwarded-For': address, ...headers } });
        sockets.push(socket);
        socket.on('open', () => resolve('open'));
        socket.on('unexpected-response', (_request, response) => { response.resume(); resolve(response.statusCode!); });
        socket.on('error', () => {});
      });
      for (const [origin, outcome] of [['https://evil.example', 403], ['null', 403], [`http://127.0.0.1:${port}.evil.example`, 403], [`http://127.0.0.1:${port}`, 'open'], ['https://friend.example', 'open']] as const) {
        expect([origin, await connect('192.0.2.9', { Origin: origin })]).toEqual([origin, outcome]);
      }
      // All at once, so a check that is not atomic would let some through.
      const eleven = await Promise.all(Array.from({ length: 11 }, () => connect('192.0.2.1')));
      expect(eleven.filter(outcome => outcome === 'open')).toHaveLength(10);
      expect(eleven.filter(outcome => outcome === 429)).toHaveLength(1);
      expect(await connect('192.0.2.2')).toBe('open');
      expect(await connect('192.0.2.1', bearer(reader.key))).toBe('open');
      sockets.find(socket => socket.readyState === WebSocket.OPEN && socket !== sockets[3] && socket !== sockets[4])!.terminate();
      await expect.poll(() => connect('192.0.2.1')).toBe('open');
    } finally {
      for (const socket of sockets) socket.terminate();
      server.kill('SIGTERM');
      await once(server, 'exit');
    }
  }, 40000);

  it('believes only as many proxies as it is told to', () => {
    const request = { headers: { 'x-forwarded-for': '198.51.100.1, 192.0.2.5' }, socket: { remoteAddress: '10.0.0.1' } } as unknown as IncomingMessage;
    expect([0, 1, 2, 9].map(hops => upgradeAddress(request, hops))).toEqual(['10.0.0.1', '192.0.2.5', '198.51.100.1', '198.51.100.1']);
    const direct = { headers: {}, socket: { remoteAddress: '10.0.0.1' } } as unknown as IncomingMessage;
    expect(upgradeAddress(direct, 2)).toBe('10.0.0.1');
    // An Origin with no Host to compare to is foreign.
    const options = { authenticate: () => ({ key: null, scopes: SCOPES }), allowedOrigins: [], trustProxyHops: 0, maxPerClient: 1, openFor: () => 0 };
    expect(refuseUpgrade({ ...direct, headers: { origin: 'https://a.example' } } as IncomingMessage, options)?.status).toBe(403);
    const from = (origin: string) => refuseUpgrade({ ...direct, headers: { origin, host: 'Lab.example' } } as IncomingMessage, options)?.status;
    expect([from('https://lab.example'), from('https://lab.example.evil.test'), from('https://evil-lab.example'), from('https://lab.example:8443')]).toEqual([undefined, 403, 403, 403]);
  });
});
