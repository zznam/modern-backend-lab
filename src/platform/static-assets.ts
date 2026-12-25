/**
 * Serves the web pages.
 *
 * `npm run build` writes `public/` with content hashes in the names of scripts, styles and fonts. Those
 * files never change, so browsers may keep them for a year. HTML is always checked for a new version.
 * Without a build, as in `npm run dev`, the source files are served and always checked.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import express, { type RequestHandler } from 'express';

const HASHED = /\.[0-9a-f]{10}(\.(?:js|css|woff2))$/;

export function staticAssets(root: string): RequestHandler[] {
  const manifestPath = path.join(root, 'asset-manifest.json');
  const manifest: Record<string, string> = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : {};

  /**
   * A page opened before a deployment can still ask for a file of the old version. Send it to the
   * current version of that file, so the page keeps working until it is reloaded.
   */
  const currentVersion: RequestHandler = (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const requested = req.path.slice(1);
    const plain = requested.replace(HASHED, '$1');
    const current = [Object.hasOwn(manifest, plain) ? manifest[plain] : undefined, plain]
      .find(name => name && name !== requested && !name.includes('..') && /\.(?:js|css|woff2)$/.test(name) && existsSync(path.join(root, name)));
    if (!current) return next();
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, '/' + current);
  };
  return [
    express.static(root, {
      setHeaders: (res, file) => {
        if (HASHED.test(file)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      },
    }),
    currentVersion,
  ];
}
