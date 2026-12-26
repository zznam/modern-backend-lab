import { readFileSync } from 'node:fs';

const manifest = readFileSync(process.argv[2], 'utf8');
const images = [...manifest.matchAll(/^\s*(?:- )?image:\s*(\S+)/gm)];
if (/latest|REPLACE_ME|^kind:\s*Secret\s*$/m.test(manifest) || !images.length ||
    images.some(([, ref]) => !/@sha256:[a-f0-9]{64}$/.test(ref))) {
  throw new Error('Production requires immutable image digests, external secrets and no placeholder credentials');
}
