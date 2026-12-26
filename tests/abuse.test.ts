/** Requests that no honest client sends, against a real server process. */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let server: ChildProcess;
let port: number;
let output = '';
beforeAll(async () => {
  server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: '0', RATE_LIMIT_ENABLED: 'false', HTTP_HEADERS_TIMEOUT_MS: '1000', HTTP_REQUEST_TIMEOUT_MS: '1500', EXPERIMENT_TIMEOUT_MS: '1500' },
  });
  server.stdout!.on('data', chunk => { output += chunk; });
  await vi.waitFor(() => expect(output).toMatch(/(?:localhost|127\.0\.0\.1):\d+/), { timeout: 20000 });
  port = Number(/(?:localhost|127\.0\.0\.1):(\d+)/.exec(output)![1]);
}, 30000);
afterAll(async () => { server.kill('SIGTERM'); await once(server, 'exit'); });

/** Writes raw bytes, and returns the status line and how long the server kept the connection. */
async function raw(...parts: (string | number)[]): Promise<{ status: number | null; closedAfterMs: number }> {
  const started = performance.now();
  const socket = connect(port, '127.0.0.1');
  let reply = '';
  socket.on('data', chunk => { reply += chunk; });
  socket.on('error', () => {});
  const closed = new Promise<void>(resolve => socket.on('close', () => resolve()));
  for (const part of parts) {
    if (typeof part === 'number') await Promise.race([closed, new Promise(resolve => setTimeout(resolve, part))]);
    else if (!socket.destroyed) socket.write(part);
  }
  await closed;
  return { status: Number(/^HTTP\/1\.1 (\d+)/.exec(reply)?.[1]) || null, closedAfterMs: performance.now() - started };
}
const post = (path: string, body: string | Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) => (
  fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body })
);
const responsive = async () => {
  const started = performance.now();
  expect((await fetch(`http://127.0.0.1:${port}/api/v1/health`)).status).toBe(200);
  return performance.now() - started;
};
const HEAD = 'GET /api/v1/health HTTP/1.1\r\nHost: lab\r\nConnection: close\r\n';

describe('hostile requests', () => {
  it('refuses a flood of headers', async () => {
    expect((await raw(`${HEAD}X-Big: ${'x'.repeat(20000)}\r\n\r\n`)).status).toBe(431);
    expect((await raw(`${HEAD}${Array.from({ length: 3000 }, (_, i) => `X-${i}: 1`).join('\r\n')}\r\n\r\n`)).status).toBe(431);
    await responsive();
  });

  it('cuts off a client that sends its headers or body slowly', async () => {
    // A byte now and then, forever: each one arrives in time, but the whole request does not.
    const drip = (count: number) => Array.from({ length: count }, () => [300, 'x']).flat();
    const [headers, body] = await Promise.all([
      raw('GET / HTTP/1.1\r\nHost: lab\r\nX-Slow: ', ...drip(60)),
      raw('POST /api/experiments/run HTTP/1.1\r\nHost: lab\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n', ...drip(60)),
    ]);
    expect([headers.status, body.status]).toEqual([408, 408]);
    expect(Math.max(headers.closedAfterMs, body.closedAfterMs)).toBeLessThan(6000);
    await responsive();
  }, 30000);

  it.each(['/api/experiments/run', '/api/experiments/jobs', '/api/experiments/sweeps', '/api/v1/orders', '/api/workbench/bandwidth-delay-product', '/api/workbench/chain', '/api/playground/raft/replay', '/api/csp-reports'])('refuses deeply nested JSON at %s', async path => {
    const depth = 30000;
    for (const body of [`${'['.repeat(depth)}${']'.repeat(depth)}`, `{"params":${'['.repeat(depth)}${']'.repeat(depth)},"experimentId":"tcp-congestion"}`, `${'{"a":'.repeat(10000)}1${'}'.repeat(10000)}`]) {
      const response = await post(path, body);
      expect([400, 404, 413]).toContain(response.status);
      expect(await response.text()).not.toMatch(/stack|node_modules/i);
    }
    expect(await responsive()).toBeLessThan(1000);
  });

  it('counts the size of a body after decompression, and of one without a length', async () => {
    const bomb = gzipSync(JSON.stringify({ experimentId: 'x'.repeat(5_000_000) }));
    expect(bomb.length).toBeLessThan(64 * 1024);
    expect((await post('/api/experiments/run', new Uint8Array(bomb), { 'Content-Encoding': 'gzip' })).status).toBe(413);
    const chunk = `4000\r\n${'x'.repeat(0x4000)}\r\n`;
    expect((await raw(`POST /api/experiments/run HTTP/1.1\r\nHost: lab\r\nConnection: close\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n${chunk.repeat(5)}0\r\n\r\n`)).status).toBe(413);
  });

  it('refuses a request with two lengths, which a proxy could read differently', async () => {
    const start = 'POST /api/experiments/run HTTP/1.1\r\nHost: lab\r\nConnection: close\r\nContent-Type: application/json\r\n';
    expect((await raw(`${start}Content-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /metrics HTTP/1.1\r\nHost: lab\r\n\r\n`)).status).toBe(400);
    expect((await raw(`${start}Content-Length: 2\r\nContent-Length: 3\r\n\r\n{}`)).status).toBe(400);
  });

  it('does not let a request change object prototypes', async () => {
    for (const body of ['{"experimentId":"tcp-congestion","params":{"__proto__":{"lossRound":1}}}', '{"experimentId":"tcp-congestion","params":{"constructor":{"prototype":{"x":1}}}}', '{"experimentId":"__proto__"}']) {
      expect([400, 404]).toContain((await post('/api/experiments/run', body)).status);
    }
    expect((await fetch(`http://127.0.0.1:${port}/api/experiments/constructor/result`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/api/v1/orders?limit=1&limit=2`)).status).toBe(400);
  });

  it('serves no file outside the public folder', async () => {
    for (const target of ['/../package.json', '/..%2fpackage.json', '/%2e%2e/%2e%2e/etc/passwd', '/.env', '/renderers/..%5c..%5cpackage.json', '/package.json%00.html']) {
      expect([target, (await raw(`GET ${target} HTTP/1.1\r\nHost: lab\r\nConnection: close\r\n\r\n`)).status]).toEqual([target, expect.toSatisfy(status => [400, 403, 404].includes(status))]);
    }
  });

  it('logs no failure for any of this', () => {
    // A refused request is the caller's mistake. An error entry would mean the server was surprised.
    expect(output.split('\n').filter(line => line.includes('"level":"error"'))).toEqual([]);
  });
});
