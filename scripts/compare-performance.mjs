import { fork } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFileSync } from 'node:fs';

if (process.send) {
  const { startServer, server } = await import(pathToFileURL(resolve('dist/server.js')));
  await startServer(0, '127.0.0.1');
  process.send(server.address().port);
} else {
  const base = process.argv[2];
  if (!base) throw Error('Provide a built base checkout as the first argument');
  const children = [];
  async function launch(cwd) {
    const child = fork(new URL(import.meta.url), [], {
      cwd, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: { PATH: process.env.PATH, NODE_ENV: 'test', RATE_LIMIT_ENABLED: 'false', LOG_LEVEL: 'error' },
    });
    children.push(child);
    const [port] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(30000) }),
      once(child, 'exit').then(() => { throw Error('Server exited before readiness'); }),
    ]);
    return 'http://127.0.0.1:' + port;
  }

  const routes = [
    ['cached', '/api/experiments/run', { experimentId: 'replication-quorums' }],
    ['orders', '/api/v1/orders?limit=10'],
    ['replay', '/api/playground/work-queue/replay', { commands: [{action:'enqueue'}, {action:'lease'}] }],
    ['catalog', '/api/artifact-tools'],
  ];
  const median = samples => [...samples].sort((a,b) => a-b)[Math.floor(samples.length / 2)];
  async function measure(url, [name, path, data], warm = false) {
    const start = performance.now();
    const response = await fetch(url + path, {
      method: data ? 'POST' : 'GET', body: JSON.stringify(data),
      headers: { 'content-type': 'application/json', 'accept-encoding': 'br' },
      signal: AbortSignal.timeout(5000),
    });
    await response.arrayBuffer();
    if (!response.ok || (name === 'cached' && !warm && response.headers.get('x-cache') !== 'HIT')
      || (name === 'catalog' && response.headers.get('content-encoding') !== 'br')) {
      throw Error('Invalid benchmark response for ' + name + ' (' + response.status + ')');
    }
    return performance.now() - start;
  }
  const rows = [];
  async function round(urls, route, trial) {
    const a = [], b = [];
    for (let i=0; i<31; i++) {
      for (const index of (i+trial)%2 ? [0,1] : [1,0]) {
        (index ? b : a).push(await measure(urls[index], route));
      }
    }
    const before = median(a), after = median(b);
    const loss = (after / before - 1) * 100;
    const row = { route: route[0], trial, baseMs: before, candidateMs: after, lossPercent: loss };
    rows.push(row);
    console.log(JSON.stringify(row));
    // Require the paired samples to agree, so a noisy median alone cannot fail a build.
    return loss > 25 && b.filter((t,i) => t > a[i] * 1.25).length >= 22;
  }
  try {
    const urls = [await launch(resolve(base)), await launch(process.cwd())];
    for (const route of routes) {
      for (let i=0; i<12; i++) for (const url of urls) await measure(url,route,true);
      if (await round(urls,route,1) && await round(urls,route,2)) {
        console.error('Confirmed regression on', route[0]);
        process.exitCode = 1;
      }
    }
  } finally {
    for (const child of children) child.kill('SIGTERM');
    if (process.env.PERF_REPORT) writeFileSync(process.env.PERF_REPORT, JSON.stringify(rows,null,2));
  }
}
