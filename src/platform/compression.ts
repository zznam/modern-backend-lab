/**
 * Response compression with gzip or Brotli, negotiated from Accept-Encoding.
 *
 * JSON catalogs and the browser bundles are text that compresses about tenfold; the artifact-tool
 * catalog alone shrinks from 285 KB to 27 KB. Responses are compressed while they stream, so a
 * large static file is never buffered whole. These are left alone: bodies under the threshold,
 * HEAD requests, 1xx/204/304 and partial (206) responses, event streams (which must flush each
 * event at once), already-encoded bodies, and responses marked `Cache-Control: no-transform`.
 *
 * A compressed body differs byte-for-byte from the original, so a strong ETag is weakened, as
 * nginx does. Conditional requests still match because If-None-Match uses weak comparison.
 */
import type { RequestHandler } from 'express';
import { constants, createBrotliCompress, createGzip, type BrotliCompress, type Gzip } from 'node:zlib';

export type Encoding = 'br' | 'gzip';

const COMPRESSIBLE = /^(text\/(?!event-stream)|application\/(json|javascript|xml|x-ndjson|[a-z0-9.+-]*\+json|[a-z0-9.+-]*\+xml)|image\/svg\+xml)/i;

export function isCompressibleType(contentType: string): boolean {
  return COMPRESSIBLE.test(contentType.trim());
}

/** Picks the client's most preferred supported encoding; Brotli wins ties because it is smaller. */
export function negotiateEncoding(header: string | undefined): Encoding | null {
  if (!header) return null;
  // A Map, not an object: coding names come from the client, and names such as `__proto__` must
  // never become object properties.
  const quality = new Map<string, number>();
  for (const part of header.split(',')) {
    const [rawName, ...params] = part.trim().split(';');
    const name = rawName.trim().toLowerCase();
    if (!name) continue;
    const q = params.map(p => p.trim()).find(p => p.startsWith('q='));
    const value = q ? Number(q.slice(2)) : 1;
    quality.set(name, Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);
  }
  const score = (encoding: Encoding) => quality.get(encoding) ?? quality.get('*') ?? 0;
  const best = (['br', 'gzip'] as const).filter(encoding => score(encoding) > 0).sort((a, b) => score(b) - score(a))[0];
  return best ?? null;
}

export function compression(options: { thresholdBytes: number }): RequestHandler {
  return (req, res, next) => {
    const encoding = negotiateEncoding(req.headers['accept-encoding'] as string | undefined);
    const originalWrite = res.write;
    const originalEnd = res.end;
    const originalWriteHead = res.writeHead;
    let decided = false;
    let stream: Gzip | BrotliCompress | null = null;

    const decide = (sizeHint?: number) => {
      if (decided) return;
      decided = true;
      if (!isCompressibleType(String(res.getHeader('Content-Type') ?? ''))) return;
      res.vary('Accept-Encoding');
      if (!encoding || req.method === 'HEAD') return;
      if (res.statusCode < 200 || res.statusCode === 204 || res.statusCode === 206 || res.statusCode === 304) return;
      if (res.getHeader('Content-Encoding') || res.getHeader('Content-Range')) return;
      if (/\bno-transform\b/i.test(String(res.getHeader('Cache-Control') ?? ''))) return;
      const declared = res.getHeader('Content-Length');
      const size = declared !== undefined ? Number(declared) : sizeHint;
      if (size !== undefined && size < options.thresholdBytes) return;

      res.setHeader('Content-Encoding', encoding);
      res.removeHeader('Content-Length');
      const etag = res.getHeader('ETag');
      if (typeof etag === 'string' && etag.startsWith('"')) res.setHeader('ETag', `W/${etag}`);

      // Quality 4 keeps Brotli fast enough for dynamic responses while still beating gzip.
      stream = encoding === 'br'
        ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4, ...(size ? { [constants.BROTLI_PARAM_SIZE_HINT]: size } : {}) } })
        : createGzip({ level: 6 });
      const compressor = stream;
      compressor.on('data', (chunk: Buffer) => {
        if ((originalWrite as any).call(res, chunk) === false) {
          compressor.pause();
          res.once('drain', () => compressor.resume());
        }
      });
      compressor.on('end', () => { (originalEnd as any).call(res); });
      // Writers piping into the response wait for its 'drain'; relay the compressor's.
      compressor.on('drain', () => res.emit('drain'));
      compressor.on('error', error => res.destroy(error));
      res.once('close', () => { if (!res.writableFinished) compressor.destroy(); });
    };

    res.writeHead = function writeHead(this: typeof res, statusCode: number, ...rest: any[]) {
      if (!decided) {
        this.statusCode = statusCode;
        // Headers passed to writeHead must be visible to the decision, and must not re-add Content-Length.
        const headers = rest.find(arg => arg && typeof arg === 'object' && !Array.isArray(arg));
        if (headers) {
          for (const [name, value] of Object.entries(headers)) if (value !== undefined) this.setHeader(name, value as string);
          rest = rest.filter(arg => arg !== headers);
        }
        decide();
      }
      return (originalWriteHead as any).call(this, statusCode, ...rest);
    } as typeof res.writeHead;

    res.write = function write(this: typeof res, chunk: any, encodingOrCallback?: any, callback?: any) {
      if (!decided && !this.headersSent) decide();
      if (!stream) return (originalWrite as any).call(this, chunk, encodingOrCallback, callback);
      return typeof encodingOrCallback === 'string'
        ? stream.write(chunk, encodingOrCallback as BufferEncoding, callback)
        : stream.write(chunk, encodingOrCallback);
    } as typeof res.write;

    res.end = function end(this: typeof res, chunk?: any, encodingOrCallback?: any, callback?: any) {
      if (typeof chunk === 'function') { callback = chunk; chunk = undefined; encodingOrCallback = undefined; }
      if (typeof encodingOrCallback === 'function') { callback = encodingOrCallback; encodingOrCallback = undefined; }
      if (!decided && !this.headersSent) decide(chunk === undefined || chunk === null ? 0 : Buffer.byteLength(chunk, encodingOrCallback));
      if (!stream) return (originalEnd as any).call(this, chunk, encodingOrCallback, callback);
      if (callback) this.once('finish', callback);
      if (chunk !== undefined && chunk !== null) stream.end(chunk, encodingOrCallback);
      else stream.end();
      return this;
    } as typeof res.end;

    next();
  };
}
