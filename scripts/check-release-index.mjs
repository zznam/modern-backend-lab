import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const { manifests } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const images = manifests.filter(item => item.platform?.os === 'linux');
assert.deepEqual(images.map(item => item.platform.architecture).sort(), ['amd64', 'arm64']);
for (const image of images) {
  assert.match(image.digest, /^sha256:[a-f0-9]{64}$/);
  assert.ok(manifests.some(item =>
    item.annotations?.['vnd.docker.reference.type'] === 'attestation-manifest'
    && item.annotations?.['vnd.docker.reference.digest'] === image.digest
  ), 'Missing attestation for ' + image.platform.architecture);
}
