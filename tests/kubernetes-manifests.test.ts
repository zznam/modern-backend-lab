import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const manifest = readFileSync(new URL('../k8s/overlays/local/secret.yaml', import.meta.url), 'utf8');
const secret = manifest.split(/^---$/m).find(document => /^kind: Secret$/m.test(document)) ?? '';

describe('Kubernetes secret template', () => {
  // Leaving one out makes the server fall back to per-process state without any error.
  it.each(['JWT_SECRET', 'DATABASE_URL', 'REDIS_URL'])('sets %s and shows how to create it', name => {
    expect(secret).toMatch(new RegExp(`^  ${name}: ".*REPLACE_ME`, 'm'));
    expect(secret).toContain(`--from-literal=${name}=`);
  });
});
