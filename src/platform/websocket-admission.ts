/**
 * Decides on a WebSocket before the upgrade.
 *
 * Browsers let any website open a WebSocket to any server, and do not apply CORS to it. They do send
 * a truthful `Origin`, so a page of another site is refused here. Other clients send no `Origin`.
 */
import type { IncomingMessage } from 'node:http';
import type { AuditEvent } from './auth/audit-log.js';
import { refusal, type Authenticate } from './auth/access.js';
import { clientAddress } from './rate-limit.js';

export interface AdmissionOptions {
  authenticate: Authenticate;
  allowedOrigins: readonly string[];
  trustProxyHops: number;
  maxPerClient: number;
  /** Sockets that the client holds now. */
  openFor: (client: string) => number;
}

export interface UpgradeRefusal { status: number; message: string; headers: Record<string, string>; reason: 'foreign_origin' | 'unauthenticated' | 'forbidden' | 'client_limit'; event: AuditEvent; outcome: string }

/** The client's address, found as Express does: each trusted proxy adds one entry on the right. */
export function upgradeAddress(req: IncomingMessage, trustProxyHops: number): string | undefined {
  const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').map(address => address.trim()).filter(Boolean).reverse();
  const addresses = [req.socket.remoteAddress, ...forwarded];
  return addresses[Math.min(trustProxyHops, addresses.length - 1)];
}

export function upgradeClient(req: IncomingMessage, options: Pick<AdmissionOptions, 'authenticate' | 'trustProxyHops'>): string {
  const { key } = options.authenticate(req.headers.authorization);
  return key ? `key:${key.id}` : clientAddress(upgradeAddress(req, options.trustProxyHops));
}

function isOwnOrigin(origin: string, host: string | undefined): boolean {
  // Only the host: behind a proxy that ends TLS, this process cannot know the scheme.
  return host !== undefined && URL.canParse(origin) && new URL(origin).host === host.toLowerCase();
}

export function refuseUpgrade(req: IncomingMessage, options: AdmissionOptions): UpgradeRefusal | null {
  const { origin, host } = req.headers;
  if (origin !== undefined && !isOwnOrigin(origin, host) && !options.allowedOrigins.includes(origin)) {
    return { status: 403, message: 'This origin may not open a WebSocket', headers: {}, reason: 'foreign_origin', event: 'connection_refused', outcome: 'foreign_origin' };
  }
  // The socket carries the same events as the event stream, so it needs the same scope.
  const refused = refusal(options.authenticate(req.headers.authorization), 'read');
  if (refused) {
    return { status: refused.status, message: refused.detail, headers: { 'WWW-Authenticate': refused.challenge }, reason: refused.status === 401 ? 'unauthenticated' : 'forbidden', event: refused.event, outcome: refused.outcome };
  }
  if (options.openFor(upgradeClient(req, options)) >= options.maxPerClient) {
    return { status: 429, message: `You already have ${options.maxPerClient} WebSockets open`, headers: { 'Retry-After': '5' }, reason: 'client_limit', event: 'connection_refused', outcome: 'client_limit' };
  }
  return null;
}
