import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const targets = process.argv.slice(2);
assert.equal(targets.length, 3);
const start = Date.now();
const statuses = await Promise.all(Array.from({ length: 60 }, async (_, index) => {
  const response = await fetch('http://' + targets[index % 3] + ':4000/api/experiments', {
    signal: AbortSignal.timeout(5000),
  });
  await response.arrayBuffer();
  assert.ok([200, 429].includes(response.status), String(response.status));
  return response.status;
}));
const allowed = statuses.filter(status => status === 200).length;
console.log({ allowed, limited: statuses.length - allowed });
assert.ok(allowed >= 30 && allowed <= 30 + Math.ceil((Date.now() - start) / 1000));

let requests = 0;
while (!existsSync('/tmp/end-test')) {
  const response = await fetch('http://modern-backend-lab-svc.default/api/v1/ready', {
    headers: { connection: 'close' }, signal: AbortSignal.timeout(2500),
  });
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  if (++requests === 1) writeFileSync('/tmp/test-started', '');
  await sleep(100);
}
console.log({ requests, lost: 0 });
assert.ok(requests >= 20);
