/**
 * Where sessions and refresh tokens are kept. A store sees only SHA-256 hashes, so a leaked copy of
 * it contains nothing that logs anyone in.
 */
import type { DualModeRedisAdapter } from '../adapters/dual-mode-adapters.js';

export interface UserSession { userId: string; email: string; createdAt: number; expiresAt: number }
export interface RefreshGrant { familyId: string; userId: string; email: string }
export type Rotation = { outcome: 'rotated'; grant: RefreshGrant } | { outcome: 'unknown' | 'expired' | 'reused' };

export interface TokenStore {
  putSession(hash: string, session: UserSession): Promise<void>;
  session(hash: string): Promise<UserSession | null>;
  dropSession(hash: string): Promise<void>;
  putRefresh(hash: string, grant: RefreshGrant, ttlMs: number): Promise<void>;
  /**
   * Uses up one token and stores its successor, in one step. A token that was already used shows that
   * two parties hold it, so its whole family is revoked.
   */
  rotate(hash: string, nextHash: string, ttlMs: number): Promise<Rotation>;
}

interface StoredRefresh { grant: RefreshGrant; expiresAt: number; used: boolean }

export class MemoryTokenStore implements TokenStore {
  private readonly sessions = new Map<string, UserSession>();
  private readonly refresh = new Map<string, StoredRefresh>();
  private readonly timer: NodeJS.Timeout;

  /** At `maxEntries` the oldest entry of that kind makes room, so a flood of logins cannot use up memory. */
  constructor(private readonly maxEntries = 10000, sweepMs = 60000) {
    this.timer = setInterval(() => this.sweep(), sweepMs);
    this.timer.unref();
  }

  async putSession(hash: string, session: UserSession): Promise<void> { this.put(this.sessions, hash, session); }

  async session(hash: string): Promise<UserSession | null> {
    const session = this.sessions.get(hash);
    return session && session.expiresAt > Date.now() ? session : null;
  }

  async dropSession(hash: string): Promise<void> { this.sessions.delete(hash); }

  async putRefresh(hash: string, grant: RefreshGrant, ttlMs: number): Promise<void> {
    this.put(this.refresh, hash, { grant, expiresAt: Date.now() + ttlMs, used: false });
  }

  async rotate(hash: string, nextHash: string, ttlMs: number): Promise<Rotation> {
    const stored = this.refresh.get(hash);
    if (!stored) return { outcome: 'unknown' };
    if (stored.expiresAt <= Date.now()) return { outcome: 'expired' };
    if (stored.used) {
      // Marked on the tokens themselves: a separate list of revoked families could be flooded until
      // it forgets this one. The store is small enough to look through.
      for (const other of this.refresh.values()) if (other.grant.familyId === stored.grant.familyId) other.used = true;
      return { outcome: 'reused' };
    }
    stored.used = true;
    this.put(this.refresh, nextHash, { grant: stored.grant, expiresAt: Date.now() + ttlMs, used: false });
    return { outcome: 'rotated', grant: stored.grant };
  }

  sweep(): void {
    for (const entries of [this.sessions, this.refresh]) {
      for (const [key, { expiresAt }] of entries) if (expiresAt <= Date.now()) entries.delete(key);
    }
  }

  size(): number { return this.sessions.size + this.refresh.size; }
  /** Everything the store holds, for tests that look for raw tokens. */
  dump(): string { return JSON.stringify([this.sessions, this.refresh].map(entries => [...entries])); }
  stop(): void { clearInterval(this.timer); }

  private put<T extends { expiresAt: number }>(entries: Map<string, T>, key: string, value: T): void {
    if (!entries.has(key) && entries.size >= this.maxEntries) {
      this.sweep();
      if (entries.size >= this.maxEntries) entries.delete(entries.keys().next().value!);
    }
    entries.set(key, value);
  }
}

/** KEYS: the token, its successor. ARGV: lifetime in ms, key prefix of revoked families. */
const ROTATE = `
local used = redis.call('HGET', KEYS[1], 'used')
if not used then return { 'unknown' } end
local grant = redis.call('HGET', KEYS[1], 'grant')
local revoked = ARGV[2] .. redis.call('HGET', KEYS[1], 'family')
if used == '1' or redis.call('EXISTS', revoked) == 1 then
  redis.call('SET', revoked, '1', 'PX', ARGV[1])
  return { 'reused' }
end
redis.call('HSET', KEYS[1], 'used', '1')
redis.call('HSET', KEYS[2], 'used', '0', 'grant', grant, 'family', redis.call('HGET', KEYS[1], 'family'))
redis.call('PEXPIRE', KEYS[2], ARGV[1])
return { 'rotated', grant }
`;
const PUT = `
redis.call('HSET', KEYS[1], 'used', '0', 'grant', ARGV[2], 'family', ARGV[3])
redis.call('PEXPIRE', KEYS[1], ARGV[1])
`;

/** Shared by all replicas. Redis removes entries when they expire, so an expired token is unknown. */
export class RedisTokenStore implements TokenStore {
  constructor(private readonly redis: Pick<DualModeRedisAdapter, 'evalScript' | 'get' | 'set'>, private readonly prefix = 'auth:') {}

  async putSession(hash: string, session: UserSession): Promise<void> {
    await this.redis.set(`${this.prefix}session:${hash}`, session, Math.max(1, Math.ceil((session.expiresAt - Date.now()) / 1000)));
  }

  async session(hash: string): Promise<UserSession | null> {
    const session = await this.redis.get(`${this.prefix}session:${hash}`) as UserSession | null;
    return session && session.expiresAt > Date.now() ? session : null;
  }

  async dropSession(hash: string): Promise<void> {
    await this.redis.evalScript("return redis.call('DEL', KEYS[1])", [`${this.prefix}session:${hash}`], []);
  }

  async putRefresh(hash: string, grant: RefreshGrant, ttlMs: number): Promise<void> {
    await this.redis.evalScript(PUT, [`${this.prefix}refresh:${hash}`], [ttlMs, JSON.stringify(grant), grant.familyId]);
  }

  async rotate(hash: string, nextHash: string, ttlMs: number): Promise<Rotation> {
    const [outcome, grant] = await this.redis.evalScript(ROTATE, [`${this.prefix}refresh:${hash}`, `${this.prefix}refresh:${nextHash}`], [ttlMs, `${this.prefix}revoked:`]) as [string, string?];
    if (outcome === 'rotated' && grant) return { outcome, grant: JSON.parse(grant) as RefreshGrant };
    if (outcome === 'reused' || outcome === 'unknown') return { outcome };
    throw new Error('Unexpected reply to a token rotation');
  }
}
