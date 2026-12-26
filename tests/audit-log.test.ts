import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createApp } from '../src/app-factory.js';
import { createApiKey } from '../src/platform/auth/api-keys.js';
import { runAuditCli } from '../src/platform/auth/audit-cli.js';
import { AuditLog, verifyAuditLog, type AuditEntry, type AuditFacts } from '../src/platform/auth/audit-log.js';
import { loadRuntimeConfig } from '../src/platform/config.js';

const directory = mkdtempSync(path.join(tmpdir(), 'mbl-audit-'));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
let files = 0;
const newFile = () => path.join(directory, `${++files}.log`);
const read = (file: string) => readFileSync(file, 'utf8');
const entries = (file: string) => read(file).trimEnd().split('\n').map(line => JSON.parse(line) as AuditEntry);
const facts = (outcome = 'over_budget'): AuditFacts => ({ event: 'rate_limited', outcome, keyId: null, address: '192.0.2.1', method: 'GET', route: '/api/x', correlationId: 'c1' });
const verify = (...paths: string[]) => {
  const lines: string[] = [];
  const code = runAuditCli(paths, line => lines.push(line), line => lines.push(line));
  return { code, output: lines.join('\n') };
};
const logOf = (count: number) => {
  const file = newFile();
  const log = new AuditLog({ file });
  for (let i = 1; i <= count; i++) log.record(facts(`n${i}`));
  return file;
};

describe('the chain', () => {
  it('names the first entry after a deleted line, and an edited line itself', () => {
    const lines = read(logOf(5)).trimEnd().split('\n');
    const check = (changed: string[]) => { const file = newFile(); writeFileSync(file, `${changed.join('\n')}\n`); const { code, output } = verify(file); return code ? output.replace(file, 'log') : 'intact'; };
    expect(check(lines)).toBe('intact');
    for (const index of [0, 1, 2, 3]) expect(check(lines.filter((_, i) => i !== index))).toBe(`log:${index + 1}: entry ${index + 2} follows entry ${index}: entries are missing or in the wrong order`);
    for (const index of [0, 2, 4]) {
      for (const [from, to] of [['192.0.2.1', '192.0.2.2'], [`"n${index + 1}"`, '"n9"'], ['"keyId":null', '"keyId": null'], ['"log":"audit"', '"log":"other"']]) {
        const changed = lines.map((line, i) => i === index ? line.replace(from!, to!) : line);
        const report = check(changed);
        // An entry disguised as another log is noticed at the next entry.
        expect([from, report.split(':')[1]]).toEqual([from, String(from === '"log":"audit"' && index === 0 ? 2 : index + 1)]);
      }
    }
    expect(check([lines[0]!, lines[2]!, lines[1]!, lines[3]!])).toContain('log:2:');
    expect(check([lines[0]!, lines[1]!, lines[1]!, lines[2]!])).toContain('log:3:');
  });

  it('continues across restarts and rotated files', () => {
    const file = logOf(2);
    new AuditLog({ file }).record(facts());
    expect(verify(file)).toMatchObject({ code: 0, output: expect.stringMatching(/^3 entries are intact\nchain [\w-]{36}: 3 entries, last hash [0-9a-f]{64}$/) });
    const lines = read(file).split('\n');
    const [old, current] = [newFile(), newFile()];
    writeFileSync(old, `${lines.slice(0, 1).join('\n')}\n`);
    writeFileSync(current, `${lines.slice(1, 3).join('\n')}\n`);
    expect(verify(old, current).code).toBe(0);
    expect(verify(current)).toMatchObject({ code: 1, output: expect.stringContaining(`${current}:1:`) });
    expect(verify(current, old)).toMatchObject({ code: 1 });
  });

  it('keeps logging after a line that a crash cut off, and still reports it', () => {
    const file = logOf(1);
    appendFileSync(file, '{"log":"audit","v":1,"cha');
    new AuditLog({ file }).record(facts('after'));
    expect(read(file).trimEnd().split('\n')).toHaveLength(3);
    expect(verify(file)).toMatchObject({ code: 1, output: expect.stringContaining(`${file}:2: the entry was changed or is damaged`) });
  });

  it('finds its entries between the lines of other logs', () => {
    const lines = read(logOf(2)).trimEnd().split('\n');
    const other = '{"level":"info","msg":"request completed"}';
    expect(verifyAuditLog([other, lines[0], other, lines[1], ''].join('\n'))).toMatchObject({ ok: true, entries: 2 });
    expect(verifyAuditLog([other, other, lines[1]].join('\n'))).toMatchObject({ ok: false, line: 3 });
  });

  it('reports what it cannot read or write', () => {
    expect(verify().code).toBe(2);
    expect(verify('/nonexistent/audit.log')).toMatchObject({ code: 2, output: expect.stringContaining('ENOENT') });
    expect(() => new AuditLog({ file: '/nonexistent/audit.log' })).toThrow('AUDIT_LOG_FILE cannot be written (ENOENT)');
    const file = logOf(1);
    const errors: Error[] = [];
    const log = new AuditLog({ file, onError: error => errors.push(error) });
    rmSync(file);
    writeFileSync(`${file}.x`, '');
    // A directory in its place makes every write fail.
    (log as unknown as { options: { file: string } }).options.file = directory;
    log.record(facts());
    expect(errors).toHaveLength(1);
    (log as unknown as { options: { file: string } }).options.file = file;
    log.record(facts());
    expect(entries(file)[0]!.seq).toBe(2);
  });
});

describe('events', () => {
  const reader = createApiKey('reader', ['read']);
  const keys = JSON.stringify([reader.record]);

  it('writes each refused HTTP request with its caller, route and reason', async () => {
    const file = newFile();
    const app = createApp(loadRuntimeConfig({
      NODE_ENV: 'test', AUTH_MODE: 'required', API_KEYS: keys, AUDIT_LOG_ENABLED: 'true', AUDIT_LOG_FILE: file, EVENT_STREAM_MAX_PER_CLIENT: '1',
      RATE_LIMIT_ENABLED: 'true', RATE_LIMIT_BURST: '9', RATE_LIMIT_REFILL_PER_SECOND: '1',
    }), { clock: () => 0 });
    const server = createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const get = async (url: string, headers: Record<string, string> = {}, init: RequestInit = {}) => {
        const controller = new AbortController();
        const { status } = await fetch(base + url, { headers: { 'X-Correlation-ID': 'test-id', ...headers }, signal: controller.signal, ...init });
        return { status, close: () => controller.abort() };
      };
      const auth = { Authorization: `Bearer ${reader.key}` };
      await get('/api/experiments?secret=in-the-query');
      await get('/api/experiments', { Authorization: 'Bearer mbl_wrong-key' });
      await get('/api/experiments', { Authorization: 'Basic dXNlcg==' });
      await get('/api/v1/orders/ord_1', auth, { method: 'PATCH' });
      const stream = await get('/api/experiments/events', auth);
      await get('/api/experiments/events', auth);
      stream.close();
      expect((await get('/api/experiments', auth)).status).toBe(200);
      const before = entries(file).length;
      for (let i = 0; i < 15; i++) await get('/api/experiments?token=in-the-query', auth);
      expect(entries(file).map(({ event, outcome, keyId, method, route }) => [event, outcome, keyId && 'reader', method, route])).toEqual([
        ['authentication_failed', 'missing_key', null, 'GET', '/api/experiments'],
        ['authentication_failed', 'unknown_key', null, 'GET', '/api/experiments'],
        ['authentication_failed', 'malformed_key', null, 'GET', '/api/experiments'],
        ['access_denied', 'needs_run', 'reader', 'PATCH', '/api/v1/orders/:id'],
        ['connection_refused', 'client_limit', 'reader', 'GET', '/api/experiments/events'],
        // Fifteen refused requests, one entry.
        ['rate_limited', 'over_budget', 'reader', 'GET', '/api/experiments'],
      ]);
      expect(before).toBe(5);
      const { hash: _hash, prev: _prev, chain: _chain, time, ...first } = entries(file)[0]!;
      expect(first).toEqual({ log: 'audit', v: 1, seq: 1, event: 'authentication_failed', outcome: 'missing_key', keyId: null, address: '127.0.0.1', method: 'GET', route: '/api/experiments', correlationId: 'test-id' });
      expect(Date.now() - Date.parse(time)).toBeLessThan(60000);
      expect(entries(file)[3]!.keyId).toBe(reader.record.id);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await app.shutdownCoordinator.triggerShutdown('MANUAL');
    }
    expect(verify(file).code).toBe(0);
    expect(read(file)).not.toMatch(/in-the-query|wrong-key|dXNlcg/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('writes to standard output by default, including refused WebSockets', async () => {
    let output = '';
    const server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: '0', AUTH_MODE: 'optional', API_KEYS: keys, WS_MAX_PER_CLIENT: '1' } });
    server.stdout.on('data', chunk => { output += chunk; });
    const sockets: WebSocket[] = [];
    try {
      await expect.poll(() => output, { timeout: 20000 }).toMatch(/(?:localhost|127\.0\.0\.1):\d+/);
      const port = /(?:localhost|127\.0\.0\.1):(\d+)/.exec(output)![1];
      const connect = (headers: Record<string, string>) => new Promise<void>(resolve => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
        sockets.push(socket);
        socket.on('open', resolve);
        socket.on('unexpected-response', (_request, response) => { response.resume(); resolve(); });
        socket.on('error', () => {});
      });
      for (const headers of [{ Origin: 'https://evil.example' }, { Authorization: 'Bearer nope' }, {}, {}]) await connect(headers as Record<string, string>);
      await expect.poll(() => output).toContain('client_limit');
    } finally {
      for (const socket of sockets) socket.terminate();
      server.kill('SIGTERM');
      await once(server, 'exit');
    }
    const audit = output.split('\n').filter(line => line.includes('"log":"audit"')).map(line => JSON.parse(line) as AuditEntry);
    expect(audit.map(({ event, outcome, route }) => [event, outcome, route])).toEqual([
      ['connection_refused', 'foreign_origin', '/ws'], ['authentication_failed', 'unknown_key', '/ws'], ['connection_refused', 'client_limit', '/ws'],
    ]);
    expect(verifyAuditLog(output)).toMatchObject({ ok: true, entries: 3 });
  }, 40000);
});
