import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { staticAssets } from '../src/platform/static-assets.js';
// @ts-expect-error The build step is plain JavaScript.
import { buildAssets } from '../scripts/build-assets.mjs';

let folder: string;
let server: Server | undefined;
const write = (files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
    writeFileSync(path.join(folder, file), text);
  }
};
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), 'assets-'));
  write({
    'public/index.html': '<link rel="stylesheet" href="style.css"><script src="/app.js"></script><a href="/other.html">x</a>',
    'public/style.css': "@font-face { src: url('fonts/a.woff2') }",
    'public/fonts/a.woff2': 'font',
    'public/app.js': "import { x } from './lib/x.js';\nimport('./lib/y.js'); new Worker('/lib/worker.js');",
    'public/lib/x.js': 'export const x = 1;',
    'public/lib/y.js': "import { x } from './x.js';",
    'public/lib/worker.js': 'postMessage(1);',
    'public/note.txt': 'plain',
  });
});
afterEach(async () => {
  await new Promise<void>(resolve => { if (server) server.close(() => resolve()); else resolve(); });
  server = undefined;
  rmSync(folder, { recursive: true, force: true });
});
const build = (target = 'out'): Record<string, string> => buildAssets(path.join(folder, 'public'), path.join(folder, target));
const read = (file: string) => readFileSync(path.join(folder, 'out', file), 'utf8');

describe('asset build', () => {
  it('rewrites references in pages, styles, imports and workers', () => {
    const names = build();
    const base = (file: string) => path.basename(names[file]);
    expect(read('index.html')).toBe(`<link rel="stylesheet" href="${names['style.css']}"><script src="/${names['app.js']}"></script><a href="/other.html">x</a>`);
    expect(read(names['style.css'])).toContain(`url('fonts/${base('fonts/a.woff2')}')`);
    expect(read(names['app.js'])).toBe(`import { x } from './lib/${base('lib/x.js')}';\nimport('./lib/${base('lib/y.js')}'); new Worker('/${names['lib/worker.js']}');`);
    expect(read('note.txt')).toBe('plain');
    expect(build()).toEqual(names);
  });

  it('changes the URL of a changed file and of the files that refer to it, and no others', () => {
    const before = build();
    write({ 'public/lib/y.js': "import { x } from './x.js'; // changed" });
    const after = build();
    expect(Object.keys(after).filter(file => after[file] !== before[file]).sort()).toEqual(['app.js', 'lib/y.js']);
  });

  it('refuses a missing file and an import cycle', () => {
    write({ 'public/lib/x.js': "import './gone.js';" });
    expect(() => build()).toThrow('lib/x.js refers to ./gone.js');
    write({ 'public/lib/x.js': "import './y.js';" });
    expect(() => build()).toThrow('Import cycle');
  });

  it('lists every file in the service worker, with a version that follows any change', () => {
    write({ 'public/sw.js': "const BUILD = { version: 'source', files: [] };\nrun();" });
    const read2 = () => { build(); return JSON.parse(/^const BUILD = (.*);$/m.exec(read('sw.js'))![1]) as { version: string; files: string[] }; };
    const first = read2();
    expect(first.files).toContain('/index.html');
    expect(first.files.filter(file => file.endsWith('.js')).every(file => /\.[0-9a-f]{10}\.js$/.test(file))).toBe(true);
    expect(first.files.some(file => /sw\.js|\.txt/.test(file))).toBe(false);
    expect(read2()).toEqual(first);
    write({ 'public/index.html': 'only the page changed' });
    expect(read2().version).not.toBe(first.version);
  });

  it('can add the hashed files to the source folder, more than once', () => {
    const names = build('public');
    const once = readdirSync(path.join(folder, 'public'), { recursive: true }).sort();
    expect(once).toEqual(expect.arrayContaining(['app.js', names['app.js']]));
  });

  it('leaves no unhashed reference in the real pages', () => {
    const names: Record<string, string> = buildAssets(new URL('../public/', import.meta.url).pathname, path.join(folder, 'real'));
    expect(Object.keys(names).length).toBeGreaterThan(50);
    const hidden: string[] = [];
    for (const file of readdirSync(path.join(folder, 'real'), { recursive: true }) as string[]) {
      if (!/\.(js|css|html)$/.test(file)) continue;
      const text = readFileSync(path.join(folder, 'real', file), 'utf8');
      // Any quoted path to a file that exists, however it is used.
      for (const [, reference] of text.matchAll(/["'`(](\.{0,2}\/?[\w./-]+\.(?:js|css|woff2))["'`)]/g)) {
        const wanted = reference.startsWith('/') ? reference.slice(1) : path.posix.join(path.posix.dirname(file), reference);
        if (names[wanted]) hidden.push(`${file}: ${reference}`);
      }
    }
    expect(hidden).toEqual([]);
  });
});

describe('serving assets', () => {
  async function serve(root: string) {
    const app = express();
    app.use(...staticAssets(path.join(folder, root)));
    server = createServer(app);
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    return (file: string) => fetch(`http://127.0.0.1:${address.port}/${file}`, { redirect: 'manual' });
  }

  it('lets browsers keep hashed files, but always check pages', async () => {
    const names = build();
    const get = await serve('out');
    expect((await get(names['app.js'])).headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect((await get('index.html')).headers.get('cache-control')).toBe('public, max-age=0');
  });

  it('sends a page from an earlier version to the current file', async () => {
    const old = build();
    write({ 'public/lib/y.js': "import { x } from './x.js'; // new version" });
    const names = build();
    const get = await serve('out');
    for (const file of [old['lib/y.js'], 'lib/y.js']) {
      const response = await get(file);
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('/' + names['lib/y.js']);
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
    for (const file of ['lib/none.0123456789.js', 'lib/none.js', 'constructor', '..%2f..%2fsecret.0123456789.js']) expect((await get(file)).status).toBe(404);
  });

  it('serves the source files when nothing was built', async () => {
    const get = await serve('public');
    expect((await get('app.js')).headers.get('cache-control')).toBe('public, max-age=0');
    expect((await get('app.0123456789.js')).headers.get('location')).toBe('/app.js');
  });
});
