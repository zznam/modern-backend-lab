import { readFileSync, readdirSync } from 'node:fs';

const workflows = readdirSync('.github/workflows').filter(f => /\.ya?ml$/.test(f)).map(f => '.github/workflows/' + f);
for (const file of [...workflows, 'Dockerfile', 'Dockerfile.e2e', 'ops/local-runner/Dockerfile', 'docker-compose.yml']) {
  const lines = readFileSync(file, 'utf8').split('\n');
  for (const [i, line] of lines.entries()) {
    const action = line.match(/^\s*(?:-\s*)?uses:\s*['"]?([^\s'"]+)/)?.[1];
    const image = line.match(/^\s*(?:FROM\s+(?:--platform=\S+\s+)?|(?:image|\w+_IMAGE):\s*)['"]?([^\s'"]+)/)?.[1];
    const refs = [...line.matchAll(/(?:^|\s)([\w.-]+(?:\/[\w.-]+)+:[\w.-]+(?:@sha256:[\da-f]+)?)(?=\s|$)/g)].map(m => m[1]);
    if (image) refs.push(image);
    if ((action && !action.startsWith('./') && !/@[a-f0-9]{40}$/.test(action))
        || refs.some(ref => !/:(?!latest@)[\w.-]+@sha256:[a-f0-9]{64}$/.test(ref))) {
      console.error(file + ':' + (i + 1) + ' requires an immutable action or image reference');
      process.exitCode = 1;
    }
  }
}
