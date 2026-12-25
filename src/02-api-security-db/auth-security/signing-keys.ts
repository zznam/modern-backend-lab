/**
 * Signing keys for access tokens (ES256), with rotation.
 *
 * Only this process holds the private key. Anyone can verify tokens with the public keys, published
 * as a JWKS (JSON Web Key Set). After a rotation the previous public key stays in the set until the
 * last token it signed has expired, so no valid token is refused.
 */
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

export const ACCESS_TOKEN_SECONDS = 900;
/** Allowed difference between the clocks of the issuer and the verifier. */
const CLOCK_SKEW_SECONDS = 5;

export interface AccessClaims { sub: string; email: string; family: string }
interface SigningKey { kid: string; privateKey: crypto.KeyObject; publicKey: crypto.KeyObject; jwk: PublicJwk; retiredAt?: number }
export interface PublicJwk { kty: string; crv: string; x: string; y: string; kid: string; alg: 'ES256'; use: 'sig' }

export class InvalidTokenError extends Error {}

/** Derives a P-256 key from a shared secret, so replicas and restarts agree without storing a key file. */
export function signingKeyFromSecret(secret: string): crypto.KeyObject {
  const ecdh = crypto.createECDH('prime256v1');
  for (let attempt = 0; ; attempt++) {
    const scalar = Buffer.from(crypto.hkdfSync('sha256', secret, '', `modern-backend-lab ES256 ${attempt}`, 32));
    // About one value in four billion is no valid P-256 key. Then the next attempt is used.
    try { ecdh.setPrivateKey(scalar); } catch { continue; }
    const point = ecdh.getPublicKey();
    const jwk = { kty: 'EC', crv: 'P-256', d: scalar.toString('base64url'), x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') };
    return crypto.createPrivateKey({ key: jwk, format: 'jwk' });
  }
}

export class SigningKeys {
  private readonly keys: SigningKey[] = [];

  constructor(private readonly issuer: string, private readonly audience: string, first?: crypto.KeyObject) {
    this.rotate(first);
  }

  /** New tokens use a new key from now on. */
  rotate(privateKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey): string {
    const publicKey = crypto.createPublicKey(privateKey);
    const { kty, crv, x, y } = publicKey.export({ format: 'jwk' }) as Record<'kty' | 'crv' | 'x' | 'y', string>;
    // The thumbprint of RFC 7638 names a key by its content.
    const kid = crypto.createHash('sha256').update(JSON.stringify({ crv, kty, x, y })).digest('base64url');
    const current = this.keys[0];
    if (current) current.retiredAt = Date.now();
    this.keys.unshift({ kid, privateKey, publicKey, jwk: { kty, crv, x, y, kid, alg: 'ES256', use: 'sig' } });
    this.dropExpired();
    return kid;
  }

  sign(claims: AccessClaims): string {
    const { kid, privateKey } = this.keys[0]!;
    const { sub, ...rest } = claims;
    return jwt.sign(rest, privateKey, {
      algorithm: 'ES256', keyid: kid, subject: sub, issuer: this.issuer, audience: this.audience, expiresIn: ACCESS_TOKEN_SECONDS,
    });
  }

  /** The token chooses neither its algorithm nor its key: both must match a key of this set. */
  verify(token: string): AccessClaims & { exp: number; iat: number } {
    this.dropExpired();
    try {
      const kid = jwt.decode(token, { complete: true })?.header.kid;
      const key = this.keys.find(candidate => candidate.kid === kid);
      if (!key) throw new Error('Unknown signing key');
      const claims = jwt.verify(token, key.publicKey, {
        algorithms: ['ES256'], issuer: this.issuer, audience: this.audience, clockTolerance: CLOCK_SKEW_SECONDS, clockTimestamp: Math.floor(Date.now() / 1000),
      }) as jwt.JwtPayload;
      const { sub, email, family, exp, iat } = claims;
      if (typeof sub !== 'string' || typeof email !== 'string' || typeof family !== 'string' || typeof exp !== 'number' || typeof iat !== 'number') throw new Error('missing claims');
      return { sub, email, family, exp, iat };
    } catch (error) {
      throw new InvalidTokenError((error as Error).message);
    }
  }

  jwks(): { keys: PublicJwk[] } {
    this.dropExpired();
    return { keys: this.keys.map(({ jwk }) => jwk) };
  }

  private dropExpired(): void {
    const lifetime = (ACCESS_TOKEN_SECONDS + CLOCK_SKEW_SECONDS) * 1000;
    const kept = this.keys.filter(({ retiredAt }) => retiredAt === undefined || Date.now() <= retiredAt + lifetime);
    this.keys.splice(0, this.keys.length, ...kept);
  }
}
