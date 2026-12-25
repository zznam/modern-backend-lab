import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { AuthService } from './auth-service.js';
import { MemoryTokenStore } from './token-store.js';

/** Rotates and replays a refresh token, forges access tokens, then rotates the signing key. */
export async function runTokenLab() {
  const store = new MemoryTokenStore();
  try {
    const auth = new AuthService(store);
    const initial = await auth.issueTokenPair('usr_test', 'user@example.com');
    const rotated = await auth.rotateRefreshToken(initial.refreshToken);
    const replayAttack = await auth.rotateRefreshToken(initial.refreshToken);

    const check = (token: string) => {
      try { return { accepted: true, subject: auth.verifyAccessToken(token).sub }; } catch (error) { return { accepted: false, error: (error as Error).message }; }
    };
    const { payload } = jwt.decode(initial.accessToken, { complete: true })!;
    const [publicKey] = auth.signingKeys.jwks().keys;
    const forged = { ...payload as jwt.JwtPayload, sub: 'admin' };
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const sharedSecret = crypto.createPublicKey({ key: { ...publicKey }, format: 'jwk' }).export({ type: 'spki', format: 'pem' });
    const unsigned = `${encode({ alg: 'HS256', typ: 'JWT', kid: publicKey!.kid })}.${encode(forged)}`;
    const algorithmAttacks = {
      genuine: check(initial.accessToken),
      algorithmNone: check(`${encode({ alg: 'none', typ: 'JWT', kid: publicKey!.kid })}.${encode(forged)}.`),
      // The public key is no secret. A verifier that let the token choose HS256 would accept this.
      algorithmSwap: check(`${unsigned}.${crypto.createHmac('sha256', sharedSecret).update(unsigned).digest('base64url')}`),
    };
    auth.signingKeys.rotate();
    const next = await auth.issueTokenPair('usr_test', 'user@example.com');
    const keyRotation = {
      tokenOfPreviousKey: check(initial.accessToken), tokenOfNewKey: check(next.accessToken),
      publishedKeyIds: auth.signingKeys.jwks().keys.map(key => key.kid),
    };
    return { initial, rotated, replayAttack, algorithmAttacks, keyRotation };
  } finally {
    store.stop();
  }
}
