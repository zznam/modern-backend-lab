import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DualModeRedisAdapter } from '../src/02-api-security-db/adapters/dual-mode-adapters.js';
import { AuthService } from '../src/02-api-security-db/auth-security/auth-service.js';
import { InvalidTokenError, SigningKeys, signingKeyFromSecret } from '../src/02-api-security-db/auth-security/signing-keys.js';
import { runTokenLab } from '../src/02-api-security-db/auth-security/token-lab.js';
import { MemoryTokenStore, RedisTokenStore, type TokenStore } from '../src/02-api-security-db/auth-security/token-store.js';

const claims = { sub: 'usr_1', email: 'user@example.com', family: 'f1' };

describe('access tokens', () => {
  beforeEach(() => { vi.useFakeTimers({ now: new Date('2026-12-26T00:00:00Z'), toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); });
  const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
  const keys = () => new SigningKeys('issuer', 'audience');
  /** Signs anything with the current private key, as a bug or another service with the same key could. */
  const setup = () => {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const signing = new SigningKeys('issuer', 'audience', privateKey);
    const keyid = signing.jwks().keys[0]!.kid;
    const sign = (payload: object, { expiresIn = 60, ...options }: Omit<jwt.SignOptions, 'expiresIn'> & { expiresIn?: number | null } = {}) => (
      jwt.sign(payload, privateKey, { algorithm: 'ES256', keyid, issuer: 'issuer', audience: 'audience', ...(expiresIn === null ? {} : { expiresIn }), ...options }));
    return { signing, keyid, sign, publicKey: crypto.createPublicKey(privateKey) };
  };

  it('verifies its own tokens', () => {
    const { signing, sign } = setup();
    expect(signing.verify(signing.sign(claims))).toMatchObject(claims);
    expect(signing.verify(sign(claims))).toMatchObject(claims);
  });

  it('refuses tokens for someone else, expired ones and incomplete ones', () => {
    const { signing, sign } = setup();
    expect(() => signing.verify(sign(claims, { issuer: 'other' }))).toThrow('jwt issuer invalid');
    expect(() => signing.verify(sign(claims, { audience: 'other' }))).toThrow('jwt audience invalid');
    expect(() => signing.verify(sign({ sub: 'usr_1' }))).toThrow('missing claims');
    // jsonwebtoken itself accepts a token without an expiry.
    expect(() => signing.verify(sign(claims, { expiresIn: null }))).toThrow('missing claims');
    const token = signing.sign(claims);
    later(900 + 4);
    expect(signing.verify(token)).toMatchObject(claims);
    later(2);
    expect(() => signing.verify(token)).toThrow('jwt expired');
    for (const garbage of ['', 'a.b.c', 'null', token.slice(0, -20)]) expect(() => signing.verify(garbage)).toThrow(InvalidTokenError);
  });

  it('lets no token choose its algorithm', () => {
    const { signing, keyid, publicKey } = setup();
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const body = encode({ ...claims, iss: 'issuer', aud: 'audience', iat: Date.now() / 1000, exp: Date.now() / 1000 + 600 });
    expect(() => signing.verify(`${encode({ alg: 'none', kid: keyid })}.${body}.`)).toThrow(InvalidTokenError);
    for (const secret of [publicKey.export({ type: 'spki', format: 'pem' }), publicKey.export({ type: 'spki', format: 'der' })]) {
      const head = `${encode({ alg: 'HS256', kid: keyid })}.${body}`;
      expect(() => signing.verify(`${head}.${crypto.createHmac('sha256', secret).update(head).digest('base64url')}`)).toThrow('invalid algorithm');
    }
  });

  it('accepts the previous key until its last token has expired', () => {
    const signing = keys();
    const old = signing.sign(claims);
    later(600);
    const lastOfOldKey = signing.sign(claims);
    signing.rotate();
    const fresh = signing.sign(claims);
    expect(jwt.decode(fresh, { complete: true })!.header.kid).not.toBe(jwt.decode(old, { complete: true })!.header.kid);
    expect([old, lastOfOldKey, fresh].map(token => signing.verify(token).sub)).toEqual(['usr_1', 'usr_1', 'usr_1']);
    expect(signing.jwks().keys).toHaveLength(2);
    later(904);
    expect(signing.verify(lastOfOldKey).sub).toBe('usr_1');
    later(2);
    expect(signing.jwks().keys).toHaveLength(1);
    expect(() => signing.verify(lastOfOldKey)).toThrow('Unknown signing key');
  });

  it('publishes public keys that anyone can verify with, and no private part', () => {
    const signing = keys();
    const token = signing.sign(claims);
    const [key] = signing.jwks().keys;
    expect(Object.keys(key!).sort()).toEqual(['alg', 'crv', 'kid', 'kty', 'use', 'x', 'y']);
    const publicKey = crypto.createPublicKey({ key: { ...key }, format: 'jwk' });
    expect(jwt.verify(token, publicKey, { algorithms: ['ES256'], issuer: 'issuer', audience: 'audience' })).toMatchObject(claims);
  });

  it('gives replicas with one secret the same key', () => {
    const [a, b, c] = ['one', 'one', 'two'].map(secret => new SigningKeys('issuer', 'audience', signingKeyFromSecret(secret)));
    expect(b!.verify(a!.sign(claims))).toMatchObject(claims);
    expect(() => c!.verify(a!.sign(claims))).toThrow('Unknown signing key');
  });
});

const redisUrl = process.env.TEST_REDIS_URL;
const adapters: DualModeRedisAdapter[] = [];
afterAll(async () => { await Promise.all(adapters.map(adapter => adapter.close())); });
const redis = () => { const adapter = new DualModeRedisAdapter(redisUrl); adapters.push(adapter); return adapter; };

describe.each([
  { name: 'in memory', skip: false, open: () => { const store = new MemoryTokenStore(); return { stores: [store, store], dump: async () => store.dump() }; } },
  { name: 'in Redis', skip: !redisUrl, open: () => {
    const prefix = `test-auth-${crypto.randomUUID()}:`;
    const [a, b] = [redis(), redis()];
    const dump = async () => JSON.stringify(await a.evalScript(`
      local all = {}
      for _, key in ipairs(redis.call('KEYS', KEYS[1])) do
        all[#all + 1] = { key, redis.call('PTTL', key), redis.call('TYPE', key).ok == 'hash' and redis.call('HGETALL', key) or redis.call('GET', key) }
      end
      return all`, [`${prefix}*`], []));
    return { stores: [new RedisTokenStore(a, prefix), new RedisTokenStore(b, prefix)], dump };
  } },
])('sessions and refresh tokens $name', ({ skip, open }) => {
  const services = () => {
    const { stores, dump } = open();
    const signing = new SigningKeys('issuer', 'audience');
    return { auth: stores.map((store: TokenStore) => new AuthService(store, signing)) as [AuthService, AuthService], dump };
  };

  it.skipIf(skip)('lets one of 20 simultaneous rotations succeed, then revokes the family', async () => {
    const { auth } = services();
    const [{ refreshToken }, other] = await Promise.all([auth[0].issueTokenPair('usr_1', 'a@example.com'), auth[0].issueTokenPair('usr_1', 'a@example.com')]);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => auth[i % 2]!.rotateRefreshToken(refreshToken)));
    const winners = results.filter(result => result.success);
    expect(winners).toHaveLength(1);
    expect(await auth[1].rotateRefreshToken(winners[0]!.refreshToken)).toMatchObject({ success: false, error: expect.stringContaining('reuse detected') });
    // Another login of the same user is not affected.
    const next = await auth[1].rotateRefreshToken(other.refreshToken);
    expect(next.success && auth[0].verifyAccessToken(next.accessToken)).toMatchObject({ sub: 'usr_1', email: 'a@example.com' });
  });

  it.skipIf(skip)('stores no raw token', async () => {
    const { auth, dump } = services();
    const { sessionId } = await auth[0].createSession('usr_1', 'a@example.com');
    const pair = await auth[0].issueTokenPair('usr_1', 'a@example.com');
    const next = await auth[0].rotateRefreshToken(pair.refreshToken);
    const stored = await dump();
    expect(stored).toContain('usr_1');
    for (const secret of [sessionId, pair.refreshToken, pair.accessToken, next.success && next.refreshToken, next.success && next.accessToken]) {
      expect(secret).toMatch(/.{60}/);
      expect(stored).not.toContain(secret);
    }
  });

  it.skipIf(skip)('ends sessions on time and on request', async () => {
    const { auth } = services();
    const kept = await auth[0].createSession('usr_1', 'a@example.com');
    const short = await auth[0].createSession('usr_2', 'b@example.com', 50);
    expect(await auth[1].validateSession(kept.sessionId)).toMatchObject({ userId: 'usr_1' });
    await new Promise(resolve => setTimeout(resolve, 70));
    expect(await auth[1].validateSession(short.sessionId)).toBeNull();
    await auth[1].revokeSession(kept.sessionId);
    expect(await auth[0].validateSession(kept.sessionId)).toBeNull();
    expect(await auth[0].validateSession('unknown')).toBeNull();
    expect(await auth[0].rotateRefreshToken('unknown')).toMatchObject({ success: false });
  });

  it.skipIf(skip || !redisUrl)('gives every entry in Redis a lifetime', async () => {
    const { auth, dump } = services();
    await auth[0].createSession('usr_1', 'a@example.com');
    const { refreshToken } = await auth[0].issueTokenPair('usr_1', 'a@example.com');
    await auth[0].rotateRefreshToken(refreshToken);
    await auth[0].rotateRefreshToken(refreshToken);
    const entries = JSON.parse(await dump()) as [string, number][];
    if (typeof entries[0]?.[1] === 'number') expect(entries.map(([key, ttl]) => [key.split(':')[1], ttl > 0]).sort()).toEqual([['refresh', true], ['refresh', true], ['revoked', true], ['session', true]]);
  });
});

describe('the store in memory', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('removes expired entries by itself', async () => {
    vi.useFakeTimers();
    const store = new MemoryTokenStore(100, 1000);
    await store.putSession('s', { userId: 'u', email: 'e', createdAt: Date.now(), expiresAt: Date.now() + 1500 });
    await store.putRefresh('r', { familyId: 'f', userId: 'u', email: 'e' }, 1500);
    vi.advanceTimersByTime(1000);
    expect(store.size()).toBe(2);
    vi.advanceTimersByTime(1000);
    expect(store.size()).toBe(0);
    store.stop();
  });

  it('stays within its limit, and a flood cannot bring back a revoked family', async () => {
    const store = new MemoryTokenStore(10);
    const auth = new AuthService(store);
    const stolen = await auth.issueTokenPair('victim', 'v@example.com');
    const current = await auth.rotateRefreshToken(stolen.refreshToken);
    await auth.rotateRefreshToken(stolen.refreshToken);
    for (let i = 0; i < 50; i++) {
      const pair = await auth.issueTokenPair(`u${i}`, 'e');
      await auth.rotateRefreshToken(pair.refreshToken);
      await auth.rotateRefreshToken(pair.refreshToken);
      expect((await auth.rotateRefreshToken(current.success ? current.refreshToken : '')).success).toBe(false);
      await auth.createSession(`u${i}`, 'e');
    }
    expect(store.size()).toBe(20);
    store.stop();
  });
});

it('shows forged tokens refused and key rotation in the lab', async () => {
  const lab = await runTokenLab();
  expect(lab.rotated.success).toBe(true);
  expect(lab.replayAttack.success).toBe(false);
  expect(lab.algorithmAttacks).toEqual({
    genuine: { accepted: true, subject: 'usr_test' }, algorithmNone: { accepted: false, error: 'jwt signature is required' }, algorithmSwap: { accepted: false, error: 'invalid algorithm' },
  });
  expect(lab.keyRotation).toMatchObject({ tokenOfPreviousKey: { accepted: true }, tokenOfNewKey: { accepted: true } });
  expect(new Set(lab.keyRotation.publishedKeyIds).size).toBe(2);
});
