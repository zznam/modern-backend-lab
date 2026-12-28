import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const compose = readFileSync('docker-compose.yml', 'utf8');
const workflow = readFileSync('.github/workflows/ci-cd.yml', 'utf8');

it.each(['postgres', 'redis', 'prom/prometheus', 'prom/alertmanager'])(
  'uses the same pinned %s image in every Compose and CI invocation',
  image => {
    const references = (source: string) => source.split(/\s+/).filter(token => token.startsWith(image + ':') && token !== image + ':' && !token.startsWith(image + '://'));
    const local = references(compose);
    const ci = references(workflow);
    expect(local[0]).toMatch(/@sha256:[a-f0-9]{64}$/);
    expect(ci.length).toBeGreaterThan(0);
    expect([...new Set([...local, ...ci])]).toEqual([local[0]]);
  },
);
