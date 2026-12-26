import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app-factory.js';
import { baseLogger } from '../src/04-devops-reliability/observability/logger.js';
import { loadRuntimeConfig } from '../src/platform/config.js';
import { withoutQuery } from '../src/routes/reports.js';

let server: Server;
let base: string;
const app = createApp(loadRuntimeConfig({ NODE_ENV: 'test' }));
beforeAll(async () => {
  server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await app.shutdownCoordinator.triggerShutdown('MANUAL');
});

const send = async (body: unknown, type = 'application/csp-report') => (
  (await fetch(`${base}/api/csp-reports`, { method: 'POST', headers: { 'Content-Type': type }, body: typeof body === 'string' ? body : JSON.stringify(body) })).status
);
const counts = async () => Object.fromEntries([...(await (await fetch(`${base}/metrics`)).text()).matchAll(/^csp_violations_total\{directive="([^"]+)"\} (\d+)$/gm)].map(([, name, count]) => [name, Number(count)]));

describe('policy violation reports', () => {
  it('counts both report formats by directive, and logs no query string', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(baseLogger, 'warn').mockImplementation(((...args: unknown[]) => { lines.push(JSON.stringify(args)); }) as never);
    try {
      expect(await send({ 'csp-report': { 'effective-directive': 'script-src-elem', 'blocked-uri': 'https://evil.example/x.js?token=query-secret#hash-secret', 'document-uri': 'https://user:url-secret@lab.example/studio.html?name=query-secret' } })).toBe(204);
      expect(await send({ 'csp-report': { 'violated-directive': "img-src 'self'", 'blocked-uri': 'data' } })).toBe(204);
      expect(await send([
        { type: 'csp-violation', body: { effectiveDirective: 'img-src', blockedURL: 'inline', documentURL: 'https://lab.example/' } },
        { type: 'deprecation', body: { id: 'x' } },
        { type: 'csp-violation', body: { effectiveDirective: 'made-up"} 1\nfake_metric 1', blockedURL: 5 } },
      ], 'application/reports+json')).toBe(204);
    } finally { spy.mockRestore(); }
    expect(await counts()).toEqual({ 'script-src-elem': 1, 'img-src': 2, other: 1 });
    expect(lines[0]).toContain('https://evil.example/x.js');
    expect(lines[0]).toContain('https://lab.example/studio.html');
    expect(lines.join()).not.toMatch(/secret/);
  });

  it('refuses what is no report', async () => {
    const before = await counts();
    expect(await Promise.all([send('{'), send({}), send('null'), send([1], 'application/reports+json'), send(Array(21).fill({ type: 'x' }), 'application/reports+json')])).toEqual([400, 400, 400, 400, 400]);
    expect(await send({ 'csp-report': { 'blocked-uri': 'x'.repeat(20000) } })).toBe(413);
    expect(await counts()).toEqual(before);
  });

  it('shortens addresses', () => {
    expect(['eval', 'data:text/html,secret', 'blob:https://a.example/id', 'not a url!', null, 'https://a.example:8443/p?q#h'].map(withoutQuery))
      .toEqual(['eval', 'data:', 'blob:', 'unknown', 'unknown', 'https://a.example:8443/p']);
    expect(withoutQuery(`https://a.example/${'x'.repeat(5000)}`)).toHaveLength(300);
  });

  it('are asked for by the policy', async () => {
    const response = await fetch(base);
    await response.text();
    expect(response.headers.get('content-security-policy')).toContain('report-uri /api/csp-reports');
  });
});

describe('security.txt', () => {
  it('has the fields that RFC 9116 requires, and expires within a year', async () => {
    const response = await fetch(`${base}/.well-known/security.txt`);
    const fields = Object.fromEntries((await response.text()).trim().split('\n').map(line => line.split(/: (.*)/)));
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(fields.Contact).toBe('https://github.com/zznam/modern-backend-lab/security/advisories/new');
    expect(fields.Expires).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/);
    const days = (Date.parse(fields.Expires) - Date.now()) / 86400000;
    expect(days).toBeGreaterThan(90);
    expect(days).toBeLessThan(365);
    expect(existsSync(fields.Policy.split('/blob/main/')[1])).toBe(true);
    expect(readFileSync('SECURITY.md', 'utf8')).toContain(fields.Contact);
  });

  it('uses the configured contact and refuses an unusable one', () => {
    expect(loadRuntimeConfig({ SECURITY_CONTACT: 'mailto:security@example.com' }).securityContact).toBe('mailto:security@example.com');
    expect(() => loadRuntimeConfig({ SECURITY_CONTACT: 'security@example.com' })).toThrow('SECURITY_CONTACT');
    expect(() => loadRuntimeConfig({ SECURITY_CONTACT: 'https://a.example\nExpires: never' })).toThrow('SECURITY_CONTACT');
  });
});
