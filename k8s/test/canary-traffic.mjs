import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
const name = process.argv[2];
const query = async expr => {
  const url = new URL('http://prometheus-operated:9090/api/v1/query');
  url.searchParams.set('query', expr);
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const { data } = await response.json();
  return Number(data.result[0]?.value[1]);
};
// HEAD distinguishes synthetic checks from the kubelet's GET probes.
let errors = 0;
for (let i = 0; i < 400; i++) {
  const candidate = i % 10 === 0;
  const service = candidate ? name : 'modern-backend-lab-svc';
  const res = await fetch('http://' + service + '.default/api/v1/health', {
    method: 'HEAD', signal: AbortSignal.timeout(3000),
  });
  if (candidate && !res.ok) errors++;
  if (!candidate) assert.equal(res.status, 200);
}
const match = 'job="' + name + '",method="HEAD",route="/api/v1/health"';
for (let i = 0; i < 30; i++) {
  const count = await query('sum(http_requests_total{' + match + '})');
  if (count === 40) break;
  if (i === 29) throw Error('Incomplete scrape, measured ' + count + ' candidate requests');
  await sleep(3000);
}
const failed = await query('sum(http_requests_total{' + match + ',status_code!~"2.."}) or vector(0)');
const p99 = await query('histogram_quantile(0.99,sum by(le)(http_request_duration_seconds_bucket{' + match + '}))');
assert.equal(failed, errors);
assert.ok(Number.isFinite(p99));
console.log(JSON.stringify({ stable: 360, canary: 40, errorRate: failed / 40, p99Seconds: p99 }));
if (failed / 40 > 0.01 || p99 > 0.5) process.exitCode = 42;
