import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createApp } from '../src/app-factory.js';
import { loadRuntimeConfig } from '../src/platform/config.js';
import { createApiKey, createKeyVerifier, parseApiKeys, SCOPES, type Scope } from '../src/platform/auth/api-keys.js';
import type { RouteAccess } from '../src/platform/auth/access.js';
import { runKeysCli } from '../src/platform/auth/keys-cli.js';
import { apiRoutes } from '../src/routes/api-routes.js';

const keys = Object.fromEntries(SCOPES.map(scope => [scope, createApiKey(scope, [scope])])) as Record<Scope, ReturnType<typeof createApiKey>>;
const everything = createApiKey('everything', SCOPES);
const revoked = createApiKey('revoked', SCOPES);
const records = JSON.stringify([
  ...Object.values(keys).map(({ record }) => record), everything.record, { ...revoked.record, revokedAt: new Date().toISOString() },
]);
const bearer = (key: string) => ({ headers: { Authorization: `Bearer ${key}` } });

async function start(mode: string) {
  const app = createApp(loadRuntimeConfig({ NODE_ENV: 'test', AUTH_MODE: mode, API_KEYS: records }));
  const server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { app, server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
async function stop({ app, server }: { app: ReturnType<typeof createApp>; server: Server }) {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await app.shutdownCoordinator.triggerShutdown('MANUAL');
}

const modes = {} as Record<'off' | 'optional' | 'required', Awaited<ReturnType<typeof start>>>;
beforeAll(async () => { for (const mode of ['off', 'optional', 'required'] as const) modes[mode] = await start(mode); });
afterAll(async () => { for (const running of Object.values(modes)) await stop(running); });

describe('authentication modes', () => {
  const status = async (mode: keyof typeof modes, url: string, init?: RequestInit) => {
    const response = await fetch(modes[mode].base + url, init);
    await response.arrayBuffer();
    return response.status;
  };

  it('asks an anonymous caller for a key only where the mode requires one', async () => {
    const ask = (mode: keyof typeof modes) => Promise.all(['/api/v1/health', '/api/experiments', '/metrics', '/'].map(url => status(mode, url)));
    expect(await ask('off')).toEqual([200, 200, 200, 200]);
    expect(await ask('optional')).toEqual([200, 200, 401, 200]);
    expect(await ask('required')).toEqual([200, 401, 401, 200]);
  });

  it('ignores the header when authentication is off', async () => {
    expect(await status('off', '/api/experiments', { headers: { Authorization: 'nonsense' } })).toBe(200);
  });

  it.each(['optional', 'required'] as const)('accepts a working key and refuses one that does not work (%s)', async mode => {
    const { base } = modes[mode];
    expect(await status(mode, '/metrics', bearer(everything.key))).toBe(200);
    const wrongSecret = everything.key.slice(0, -1) + (everything.key.endsWith('A') ? 'B' : 'A');
    for (const [header, error] of [
      [`Bearer ${revoked.key}`, 'invalid_token'], [`Bearer ${wrongSecret}`, 'invalid_token'], ['Bearer mbl_x', 'invalid_token'],
      [`Bearer ${'a'.repeat(5000)}`, 'invalid_token'], ['Bearer', 'invalid_request'], [`Basic ${everything.key}`, 'invalid_request'], [everything.key, 'invalid_request'],
    ]) {
      // A route open to anonymous callers in `optional`: a broken key must not be ignored there.
      const response = await fetch(base + '/api/experiments', { headers: { Authorization: header } });
      expect([header.slice(0, 12), response.status]).toEqual([header.slice(0, 12), 401]);
      expect(response.headers.get('www-authenticate')).toBe(`Bearer realm="modern-backend-lab", error="${error}"`);
      expect(await response.text()).not.toMatch(/mbl_|aaaa/);
    }
  });

  it('refuses a key in the query string', async () => {
    expect(await status('required', `/api/experiments?access_token=${everything.key}`)).toBe(401);
  });
});

/** One request per route. The type of the test, not the outcome, is whether access lets it through. */
const EXPECTED: Record<string, RouteAccess> = {
  'get /problems': 'public', 'get /problems/:type': 'public',
  'get /api/v1/health': 'public', 'get /api/v1/ready': 'public', 'get /api/openapi.json': 'public',
  'post /api/csp-reports': 'public', 'get /.well-known/security.txt': 'public',
  'get /api/v1/slo': 'read', 'get /metrics': 'operate',
  'get /api/telemetry/trace': 'read', 'get /api/artifact-tools': 'read',
  'get /api/workbench': 'read', 'post /api/workbench/:id': 'run', 'post /api/workbench/chain': 'run', 'post /api/workbench/:id/compare': 'run',
  'get /api/playground': 'read', 'post /api/playground/:id/replay': 'run', 'post /api/playground/:id/challenge': 'run',
  'get /api/v1/orders': 'read', 'get /api/v1/orders/:id': 'read', 'post /api/v1/orders': 'run', 'patch /api/v1/orders/:id': 'run',
  'get /api/experiments': 'read', 'get /api/experiments/controls': 'read', 'get /api/experiments/history': 'read', 'get /api/experiments/events': 'read',
  'post /api/experiments/run': 'run', 'post /api/experiments/sweeps': 'run', 'get /api/experiments/:id/result': 'run',
  'get /api/experiments/jobs': 'read', 'get /api/experiments/jobs/:id': 'read', 'post /api/experiments/jobs': 'run', 'delete /api/experiments/jobs/:id': 'run',
};

describe('scopes', () => {
  it('knows the scope of every route', () => {
    const declared = modes.required.app.declaredRoutes.map(({ method, path: route, access }) => [`${method} ${route}`, access]);
    // A new route must be added here on purpose, with the scope it should have.
    expect(Object.fromEntries(declared)).toEqual(EXPECTED);
    expect(declared).toHaveLength(Object.keys(EXPECTED).length);
  });

  it.each(Object.entries(EXPECTED))('%s admits only %s', async (route, needed) => {
    const [method, template] = route.split(' ');
    const url = modes.required.base + template.replace(/:\w+/g, 'unknown');
    for (const caller of [null, ...SCOPES]) {
      const controller = new AbortController();
      const response = await fetch(url, { method: method.toUpperCase(), signal: controller.signal, headers: caller ? { Authorization: `Bearer ${keys[caller].key}` } : {} });
      const body = response.headers.get('content-type')?.startsWith('text/event-stream') ? '' : await response.text();
      controller.abort();
      const refused = response.status === 401 || response.status === 403;
      expect({ caller, refused: refused ? response.status : 0 }).toEqual({ caller, refused: needed === 'public' || caller === needed ? 0 : caller ? 403 : 401 });
      if (response.status === 403) {
        expect(JSON.parse(body)).toEqual({ error: `This API key does not have the ${needed} scope`, requiredScope: needed });
        expect(response.headers.get('www-authenticate')).toContain(`error="insufficient_scope", scope="${needed}"`);
      }
    }
  });

  it('refuses to register a route without a scope', () => {
    const routes = apiRoutes();
    const handler = () => {};
    // @ts-expect-error The scope is missing.
    expect(() => routes.get('/open', handler)).toThrow('GET /open declares no valid scope');
    expect(() => routes.get('/open', 'admin' as Scope, handler)).toThrow('declares no valid scope');
  });

  it('describes the scopes in the OpenAPI document', async () => {
    const document = await (await fetch(modes.required.base + '/api/openapi.json')).json() as { paths: Record<string, Record<string, { security: unknown; responses: object }>>; components: { securitySchemes: object } };
    expect(document.components.securitySchemes).toHaveProperty('apiKey.scheme', 'bearer');
    for (const [url, methods] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        const needed = EXPECTED[`${method} ${url.replace(/\{(\w+)\}/g, ':$1')}`];
        expect([url, operation.security]).toEqual([url, needed === 'public' ? [] : [{ apiKey: [needed] }, {}]]);
        expect('401' in operation.responses && '403' in operation.responses).toBe(needed !== 'public');
      }
    }
  });
});

describe('key records', () => {
  it('accepts exactly the created key', () => {
    const verify = createKeyVerifier([everything.record, keys.read.record]);
    expect(verify(everything.key)?.name).toBe('everything');
    // The secret of one key does not work with the ID of another.
    expect(verify(everything.key.replace(everything.record.id, keys.read.record.id))).toBeNull();
    expect(verify(everything.record.hash)).toBeNull();
    expect(JSON.stringify(everything.record)).not.toContain(everything.key.split('_').slice(2).join('_'));
  });

  it.each([
    ['not JSON', 'nope', 'is not valid JSON'], ['no list', '{}', 'must be a JSON list'], ['an empty entry', '[null]', 'invalid format'],
    ['a short hash', JSON.stringify([{ ...everything.record, hash: 'secret-value' }]), 'invalid hash'],
    ['an unknown scope', JSON.stringify([{ ...everything.record, scopes: ['root'] }]), 'invalid list of scopes'],
    ['no scopes', JSON.stringify([{ ...everything.record, scopes: [] }]), 'invalid list of scopes'],
    ['a repeated ID', JSON.stringify([everything.record, everything.record]), 'repeated id'],
    ['an unreadable revocation', JSON.stringify([{ ...everything.record, revokedAt: true }]), 'invalid revokedAt'],
  ])('refuses %s without repeating the value', (_name, json, message) => {
    expect(() => parseApiKeys(json)).toThrow(message);
    expect(() => loadRuntimeConfig({ NODE_ENV: 'test', API_KEYS: json })).toThrow(`API_KEYS`);
    try { parseApiKeys(json); } catch (error) { expect((error as Error).message).not.toContain('secret-value'); }
  });

  it('refuses a mode that cannot work', () => {
    expect(() => loadRuntimeConfig({ NODE_ENV: 'test', AUTH_MODE: 'on' })).toThrow('AUTH_MODE must be off, optional or required');
    expect(() => loadRuntimeConfig({ NODE_ENV: 'test', AUTH_MODE: 'required' })).toThrow('needs an active key');
    const onlyRevoked = JSON.stringify([{ ...revoked.record, revokedAt: '2026-01-01T00:00:00Z' }]);
    expect(() => loadRuntimeConfig({ NODE_ENV: 'test', AUTH_MODE: 'required', API_KEYS: onlyRevoked })).toThrow('needs an active key');
    expect(() => loadRuntimeConfig({ NODE_ENV: 'test', API_KEYS_FILE: '/nonexistent/keys.json' })).toThrow('API_KEYS_FILE cannot be read (ENOENT)');
  });
});

describe('with files', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'mbl-keys-'));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));
  const cli = (...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = runKeysCli([...args, '--file', path.join(directory, 'keys.json')], {}, line => out.push(line), line => err.push(line));
    return { code, out: out.join('\n'), err: err.join('\n') };
  };

  it('creates, lists and revokes keys', () => {
    const file = path.join(directory, 'keys.json');
    const first = cli('create', 'ci');
    const second = cli('create', 'grafana', '--scopes', 'operate');
    expect(first).toMatchObject({ code: 0, out: expect.stringMatching(/^mbl_[0-9a-f]{12}_[\w-]{43}$/) });
    expect(first.err).not.toContain(first.out);
    expect(readFileSync(file, 'utf8')).not.toContain(first.out.split('_').slice(2).join('_'));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const active = () => createKeyVerifier(parseApiKeys(readFileSync(file, 'utf8')));
    expect(active()(first.out)?.scopes).toEqual(['read', 'run']);
    expect(active()(second.out)?.scopes).toEqual(['operate']);
    expect(cli('revoke', first.out.split('_')[1]).code).toBe(0);
    expect(active()(first.out)).toBeNull();
    expect(active()(second.out)).not.toBeNull();
    expect(cli('list').out.split('\n').map(line => line.split('\t').at(-1)!.split(' ')[0])).toEqual(['revoked', 'active']);
  });

  it('refuses bad arguments and leaves a damaged file alone', () => {
    const file = path.join(directory, 'keys.json');
    for (const args of [['create'], ['create', 'x', '--scopes', 'root'], ['create', 'bad/name'], ['revoke', 'nope'], ['remove', 'x'], []]) expect(cli(...args).code).toBe(1);
    writeFileSync(file, '{broken');
    expect(cli('create', 'late')).toMatchObject({ code: 1, err: expect.stringContaining('is not valid JSON') });
    expect(readFileSync(file, 'utf8')).toBe('{broken');
  });

  it('protects the WebSocket and writes no key to the logs', async () => {
    const server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: '0', LOG_LEVEL: 'trace', AUTH_MODE: 'required', API_KEYS: records },
    });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    try {
      await expect.poll(() => logs, { timeout: 20000 }).toMatch(/localhost:\d+|127\.0\.0\.1:\d+|"port":\d+/);
      const port = /(?:localhost|127\.0\.0\.1):(\d+)|"port":(\d+)/.exec(logs)!.slice(1).find(Boolean);
      const connect = (key?: string) => new Promise(resolve => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, key ? bearer(key) : {});
        socket.on('open', () => { socket.terminate(); resolve('open'); });
        socket.on('unexpected-response', (_request, response) => { socket.terminate(); resolve(response.statusCode); });
        socket.on('error', () => {});
      });
      expect([await connect(), await connect(revoked.key), await connect(keys.operate.key), await connect(keys.read.key)]).toEqual([401, 401, 403, 'open']);
      for (const key of [everything.key, revoked.key, keys.read.key]) await (await fetch(`http://127.0.0.1:${port}/api/experiments`, bearer(key))).arrayBuffer();
      await expect.poll(() => logs).toContain(`"keyId":"${everything.record.id}"`);
    } finally {
      server.kill('SIGTERM');
      await once(server, 'exit');
    }
    for (const { key, record } of [everything, revoked, ...Object.values(keys)]) {
      expect(logs).not.toContain(key.split('_').slice(2).join('_'));
      expect(logs).not.toContain(record.hash);
    }
  }, 40000);
});
