/**
 * API keys: 256 random bits, of which the server keeps only a SHA-256 hash.
 *
 * A key reads `mbl_<id>_<secret>`. The ID is public: it finds the record and identifies the caller
 * in logs. A slow password hash is not needed, because nobody can guess 256 random bits.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** What a key may do. `read` lists and shows, `run` computes or changes, `operate` sees operational detail. */
export const SCOPES = ['read', 'run', 'operate'] as const;
export type Scope = typeof SCOPES[number];

export interface ApiKeyRecord {
  readonly id: string;
  readonly name: string;
  readonly hash: string;
  readonly scopes: readonly Scope[];
  readonly createdAt: string;
  readonly revokedAt?: string;
  /** Replaces the general rate limit for this key. */
  readonly rateLimit?: { readonly burst: number; readonly refillPerSecond: number };
}

const KEY = /^mbl_([0-9a-f]{12})_[A-Za-z0-9_-]{43}$/;
const hashKey = (key: string) => createHash('sha256').update(key).digest();

/** The key itself is returned once and stored nowhere. */
export function createApiKey(name: string, scopes: readonly Scope[], now = new Date()): { key: string; record: ApiKeyRecord } {
  const id = randomBytes(6).toString('hex');
  const key = `mbl_${id}_${randomBytes(32).toString('base64url')}`;
  const record = { id, name, hash: hashKey(key).toString('hex'), scopes, createdAt: now.toISOString() };
  // The same rules as for a stored key, so the CLI cannot write a file that the server refuses.
  return { key, record: parseApiKeys(JSON.stringify([record]))[0]! };
}

/** Reads a JSON list of key records. Errors name the entry and the field, never a value. */
export function parseApiKeys(json: string): ApiKeyRecord[] {
  let entries: unknown;
  try { entries = JSON.parse(json); } catch { throw new Error('is not valid JSON'); }
  if (!Array.isArray(entries)) throw new Error('must be a JSON list of keys');
  const ids = new Set<string>();
  return entries.map((entry: Partial<Record<keyof ApiKeyRecord, unknown>> | null, index) => {
    const wrong = (field: string) => new Error(`has an entry (number ${index + 1}) with an invalid ${field}`);
    if (typeof entry !== 'object' || entry === null) throw wrong('format');
    const { id, name, hash, scopes, createdAt, revokedAt, rateLimit } = entry;
    if (typeof id !== 'string' || !/^[0-9a-f]{12}$/.test(id) || ids.has(id)) throw wrong('or repeated id');
    ids.add(id);
    if (typeof name !== 'string' || !/^[\w .-]{1,64}$/.test(name)) throw wrong('name');
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw wrong('hash');
    if (!Array.isArray(scopes) || !scopes.length || !scopes.every(scope => SCOPES.includes(scope))) throw wrong('list of scopes');
    const isTime = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value));
    if (!isTime(createdAt)) throw wrong('createdAt');
    // Any unreadable value must not leave a key active by accident.
    if (revokedAt !== undefined && !isTime(revokedAt)) throw wrong('revokedAt');
    const { burst, refillPerSecond } = (rateLimit ?? {}) as { burst?: unknown; refillPerSecond?: unknown };
    const isLimit = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 100000;
    const hasLimit = isLimit(burst) && isLimit(refillPerSecond);
    if (rateLimit !== undefined && !hasLimit) throw wrong('rateLimit');
    return { id, name, hash, scopes: [...new Set(scopes as Scope[])], createdAt: createdAt as string, ...(revokedAt === undefined ? {} : { revokedAt: revokedAt as string }), ...(hasLimit ? { rateLimit: { burst, refillPerSecond } } : {}) };
  });
}

export function readApiKeysFile(path: string): ApiKeyRecord[] {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (error) { throw new Error(`cannot be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`); }
  return parseApiKeys(text);
}

const UNKNOWN_KEY_HASH = Buffer.alloc(32);

/** Finds the active key that matches. An unknown ID costs the same work as a wrong secret. */
export function createKeyVerifier(records: readonly ApiKeyRecord[]) {
  const byId = new Map(records.map(record => [record.id, { record, hash: Buffer.from(record.hash, 'hex') }]));
  return (key: string): ApiKeyRecord | null => {
    const id = KEY.exec(key)?.[1];
    if (!id) return null;
    const known = byId.get(id);
    const matches = timingSafeEqual(hashKey(key), known?.hash ?? UNKNOWN_KEY_HASH);
    return known && matches && !known.record.revokedAt ? known.record : null;
  };
}
