/**
 * Authentication Lab: Stateful Sessions vs Stateless JWTs, Refresh Token Rotation, OAuth2/OIDC PKCE
 */
import crypto from 'node:crypto';
import { ACCESS_TOKEN_SECONDS, SigningKeys, signingKeyFromSecret, type AccessClaims } from './signing-keys.js';
import { MemoryTokenStore, type TokenStore, type UserSession } from './token-store.js';

const REFRESH_TOKEN_MS = 7 * 24 * 3600 * 1000;
const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

export interface TokenPair { accessToken: string; refreshToken: string; expiresIn: number }
export type RotationResult = ({ success: true } & TokenPair) | { success: false; error: string };

export class AuthService {
  constructor(
    private readonly store: TokenStore = new MemoryTokenStore(),
    readonly signingKeys = new SigningKeys('modern-backend-lab', 'modern-backend-lab-api', process.env.JWT_SECRET ? signingKeyFromSecret(process.env.JWT_SECRET) : undefined),
  ) {}

  // ====================================================
  // 1. STATEFUL SESSIONS (Cookie-Based)
  // ====================================================
  public async createSession(userId: string, email: string, ttlMs = 3600 * 1000): Promise<{ sessionId: string; cookieHeader: string }> {
    const sessionId = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    await this.store.putSession(hashToken(sessionId), { userId, email, createdAt: now, expiresAt: now + ttlMs });
    const cookieHeader = `sessionId=${sessionId}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${ttlMs / 1000}`;
    return { sessionId, cookieHeader };
  }

  public validateSession(sessionId: string): Promise<UserSession | null> {
    return this.store.session(hashToken(sessionId));
  }

  public revokeSession(sessionId: string): Promise<void> {
    return this.store.dropSession(hashToken(sessionId));
  }

  // ====================================================
  // 2. STATELESS JWT WITH REFRESH TOKEN ROTATION
  // ====================================================
  public async issueTokenPair(userId: string, email: string): Promise<TokenPair> {
    const familyId = crypto.randomUUID();
    const refreshToken = crypto.randomBytes(40).toString('hex');
    await this.store.putRefresh(hashToken(refreshToken), { familyId, userId, email }, REFRESH_TOKEN_MS);
    return { accessToken: this.signingKeys.sign({ sub: userId, email, family: familyId }), refreshToken, expiresIn: ACCESS_TOKEN_SECONDS };
  }

  /** Throws `InvalidTokenError` unless this service issued the token for this audience and it is still valid. */
  public verifyAccessToken(token: string): AccessClaims & { exp: number; iat: number } {
    return this.signingKeys.verify(token);
  }

  /**
   * Refresh Token Rotation with Replay Attack Detection:
   * If a stolen refresh token is used a second time, the ENTIRE token family is immediately revoked,
   * cutting off the attacker!
   */
  public async rotateRefreshToken(incomingRefreshToken: string): Promise<RotationResult> {
    const refreshToken = crypto.randomBytes(40).toString('hex');
    const rotation = await this.store.rotate(hashToken(incomingRefreshToken), hashToken(refreshToken), REFRESH_TOKEN_MS);
    switch (rotation.outcome) {
      case 'unknown': return { success: false, error: 'Invalid or unknown refresh token' };
      case 'expired': return { success: false, error: 'Refresh token expired' };
      case 'reused': return { success: false, error: 'CRITICAL SECURITY ALERT: Refresh token reuse detected! All active sessions revoked.' };
      case 'rotated': {
        const { userId, email, familyId } = rotation.grant;
        return { success: true, accessToken: this.signingKeys.sign({ sub: userId, email, family: familyId }), refreshToken, expiresIn: ACCESS_TOKEN_SECONDS };
      }
    }
  }

  // ====================================================
  // 3. OAUTH 2.0 & OIDC PKCE FLOW SIMULATION
  // ====================================================
  public generatePkceChallenge(): { codeVerifier: string; codeChallenge: string } {
    // 1. Client creates high-entropy cryptographic random code_verifier
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    // 2. Client hashes code_verifier with SHA-256 to create code_challenge
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    return { codeVerifier, codeChallenge };
  }

  public verifyPkce(codeVerifier: string, expectedChallenge: string): boolean {
    const computed = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    return computed === expectedChallenge;
  }
}
