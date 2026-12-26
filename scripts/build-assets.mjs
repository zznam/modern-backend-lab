/**
 * Copies `public/` to a target folder and gives every script, style and font a name that contains a
 * hash of its content, so browsers can keep it for a year. References are rewritten to match.
 *
 * A file's hash covers the new names of the files it refers to. Changing a file therefore changes its
 * own URL and the URLs of the files that refer to it, and no others.
 *
 *   node scripts/build-assets.mjs dist/public   writes HTML, hashed files and everything else
 *   node scripts/build-assets.mjs public        adds the hashed files and rewrites the HTML in place;
 *                                               for a disposable checkout, such as a Vercel build
 */
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HASHED = /\.[0-9a-f]{10}\.(?:js|css|woff2)$/;
// The service worker keeps its name: browsers look for a new version at the same address.
const WORKER = 'sw.js';
const ASSET = /\.(?:js|css|woff2)$/;
// Each pattern captures the text before a reference, and the reference.
const REFERENCES = {
  '.js': [/(\bfrom\s+['"])([^'"\n]+\.js)(?=['"])/g, /(\bimport\s*\(?\s*['"])([^'"\n]+\.js)(?=['"])/g, /(\bnew Worker\(\s*['"])([^'"\n]+\.js)(?=['"])/g],
  '.css': [/(\burl\(\s*['"]?)([^'")]+)(?=['"]?\s*\))/g],
  '.html': [/(<(?:script|link)\b[^>]*?\b(?:src|href)=")([^"]+\.(?:js|css|woff2))(?=")/g],
};

export function buildAssets(source, target) {
  const inPlace = path.resolve(source) === path.resolve(target);
  const files = readdirSync(source, { recursive: true }).map(file => file.split(path.sep).join('/'))
    .filter(file => statSync(path.join(source, file)).isFile() && !HASHED.test(file) && file !== 'asset-manifest.json').sort();
  const known = new Set(files);
  const manifest = {};
  const output = new Map();
  const visiting = [];

  function rewrite(file) {
    const patterns = REFERENCES[path.extname(file)];
    const bytes = readFileSync(path.join(source, file));
    if (!patterns) return bytes;
    let text = bytes.toString('utf8');
    for (const pattern of patterns) {
      text = text.replace(pattern, (whole, before, reference) => {
        if (/^(?:[a-z]+:|\/\/|#)/i.test(reference)) return whole;
        const absolute = reference.startsWith('/');
        const wanted = absolute ? reference.slice(1) : path.posix.join(path.posix.dirname(file), reference);
        if (!known.has(wanted)) throw new Error(`${file} refers to ${reference}, which does not exist`);
        const name = path.posix.basename(hashedName(wanted));
        return before + reference.slice(0, reference.lastIndexOf('/') + 1) + name;
      });
    }
    return Buffer.from(text);
  }
  function hashedName(file) {
    if (manifest[file]) return manifest[file];
    if (visiting.includes(file)) throw new Error(`Import cycle: ${[...visiting, file].join(' -> ')}`);
    visiting.push(file);
    const content = rewrite(file);
    visiting.pop();
    const hash = createHash('sha256').update(content).digest('hex').slice(0, 10);
    const name = file.replace(/\.(\w+)$/, `.${hash}.$1`);
    output.set(name, content);
    return manifest[file] = name;
  }

  const isAsset = file => ASSET.test(file) && file !== WORKER;
  for (const file of files) if (isAsset(file)) hashedName(file);
  for (const file of files) if (!isAsset(file) && file !== WORKER) output.set(file, file.endsWith('.html') ? rewrite(file) : null);
  if (known.has(WORKER)) {
    const offline = [...output.keys()].filter(file => !/\.(?:txt|d\.ts)$/.test(file)).sort();
    const version = createHash('sha256');
    for (const file of offline) version.update(file).update(output.get(file) ?? readFileSync(path.join(source, file)));
    const build = { version: version.digest('hex').slice(0, 10), files: offline.map(file => '/' + file) };
    const worker = readFileSync(path.join(source, WORKER), 'utf8');
    if (!/^const BUILD = .*;$/m.test(worker)) throw new Error(`${WORKER} has no BUILD line to fill in`);
    output.set(WORKER, Buffer.from(worker.replace(/^const BUILD = .*;$/m, () => `const BUILD = ${JSON.stringify(build)};`)));
  }
  if (!inPlace) rmSync(target, { recursive: true, force: true });
  for (const [file, content] of output) {
    const to = path.join(target, file);
    mkdirSync(path.dirname(to), { recursive: true });
    if (content) writeFileSync(to, content);
    else if (!inPlace) copyFileSync(path.join(source, file), to);
  }
  writeFileSync(path.join(target, 'asset-manifest.json'), JSON.stringify(manifest, null, 1) + '\n');
  return manifest;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = process.argv[2];
  if (!target) throw new Error('Name the target folder, for example dist/public');
  const count = Object.keys(buildAssets('public', target)).length;
  console.log(`Hashed ${count} assets into ${target}`);
}
