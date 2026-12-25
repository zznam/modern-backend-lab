import http from 'node:http';
import http2 from 'node:http2';
import type { AddressInfo, Socket } from 'node:net';
import type { LabResult } from '../../05-advanced-systems/lab-result.js';

const SLOW_MS = 200;
const PATHS = ['/slow', '/fast-1', '/fast-2', '/fast-3', '/fast-4', '/fast-5'];

export interface Measurement { client: string; connections: number; completions: { path: string; ms: number }[] }

/** Sends one slow and five fast requests at the same moment over HTTP/1.1 and HTTP/2 on this machine. */
export async function measureMultiplexing(slowMs = SLOW_MS): Promise<Measurement[]> {
  const sockets = new Set<Socket>();
  let connections = 0;
  const handler = (path: string | undefined, end: () => void) => { if (path === '/slow') setTimeout(end, slowMs); else end(); };
  const http1Server = http.createServer((req, res) => handler(req.url, () => res.end('ok')));
  const http2Server = http2.createServer((req, res) => handler(req.url, () => res.end('ok')));
  for (const server of [http1Server, http2Server]) {
    server.on('connection', (socket: Socket) => { connections++; sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  }
  const cleanups: (() => void)[] = [];

  const listen = (server: http.Server | http2.Http2Server) => new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
  async function measure(client: string, get: (path: string) => Promise<void>): Promise<Measurement> {
    connections = 0;
    const start = performance.now();
    const completions: Measurement['completions'] = [];
    await Promise.all(PATHS.map(async path => {
      await get(path);
      completions.push({ path, ms: Math.round((performance.now() - start) * 10) / 10 });
    }));
    return { client, connections, completions };
  }

  try {
    const [port1, port2] = await Promise.all([listen(http1Server), listen(http2Server)]);
    const overHttp1 = (maxSockets: number) => {
      const agent = new http.Agent({ keepAlive: true, maxSockets });
      cleanups.push(() => agent.destroy());
      return (path: string) => new Promise<void>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: port1, path, agent }, res => { res.on('error', reject).on('end', resolve).resume(); }).on('error', reject);
      });
    };
    const one = await measure('HTTP/1.1, one connection', overHttp1(1));
    const six = await measure('HTTP/1.1, six connections', overHttp1(6));
    const session = http2.connect(`http://127.0.0.1:${port2}`);
    cleanups.push(() => session.destroy());
    const multiplexed = await measure('HTTP/2, one connection', path => new Promise((resolve, reject) => {
      session.once('error', reject);
      session.request({ ':path': path }).on('error', reject).on('end', resolve).resume();
    }));
    return [one, six, multiplexed];
  } finally {
    // Runs after a failure too, so no server or socket outlives the lab.
    for (const cleanup of cleanups) cleanup();
    for (const socket of sockets) socket.destroy();
    await Promise.all([http1Server, http2Server].map(server => new Promise<void>(resolve => { server.close(() => resolve()); })));
  }
}

export async function runMultiplexingLab() {
  const measurements = await measureMultiplexing();
  const lastFast = (run: Measurement) => Math.max(...run.completions.filter(done => done.path !== '/slow').map(done => done.ms));
  const [one, six, multiplexed] = measurements;
  return {
    model: `Measured on this machine with unencrypted loopback connections and no packet loss, so the table's claims about lost packets are not tested here. Node's client sends the next HTTP/1.1 request only after the previous response.`,
    summary: `One response takes ${SLOW_MS} ms. Sharing one HTTP/1.1 connection, the last fast response arrives after ${lastFast(one)} ms. Sharing one HTTP/2 connection, it arrives after ${lastFast(multiplexed)} ms.`,
    metrics: measurements.map(run => ({ label: run.client, value: `${lastFast(run)} ms`, hint: `Until all five fast responses arrived. Connections opened: ${run.connections}` })),
    steps: [
      { title: 'Send six requests together', detail: `The first takes ${SLOW_MS} ms on the server and the other five answer at once.`, state: 'ok' as const },
      { title: 'One HTTP/1.1 connection', detail: `Fast requests queue behind the slow one. Order: ${one.completions.map(done => done.path).join(', ')}.`, state: 'blocked' as const },
      { title: 'Six HTTP/1.1 connections', detail: `No waiting, but it takes ${six.connections} connections.`, state: 'warning' as const },
      { title: 'One HTTP/2 connection', detail: `Responses share the connection. Order: ${multiplexed.completions.map(done => done.path).join(', ')}.`, state: 'ok' as const },
    ],
    measurements,
  } satisfies LabResult & Record<string, unknown>;
}
