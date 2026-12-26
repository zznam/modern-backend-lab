/**
 * An audit log of security events, as JSON lines in which each entry holds the hash of the one before.
 *
 * Removing or editing a line breaks the chain at that place. The chain does not stop someone who can
 * rewrite the whole file and compute every later hash again, nor does it show that the newest lines
 * were cut off. Against both, keep the last hash that `audit:verify` prints somewhere else.
 */
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';

export const AUDIT_EVENTS = ['authentication_failed', 'access_denied', 'rate_limited', 'connection_refused'] as const;
export type AuditEvent = typeof AUDIT_EVENTS[number];

export interface AuditFacts {
  event: AuditEvent;
  /** Why the request was refused, such as `unknown_key`. */
  outcome: string;
  keyId: string | null;
  address: string | null;
  method: string;
  route: string;
  correlationId: string;
}

export interface AuditEntry extends AuditFacts { log: 'audit'; v: 1; chain: string; seq: number; time: string; prev: string; hash: string }

const START = '0'.repeat(64);
const hashOf = (entry: Omit<AuditEntry, 'hash'>) => createHash('sha256').update(JSON.stringify(entry)).digest('hex');

/** Reads one line, or returns null when it is no intact entry. */
function parseEntry(line: string): AuditEntry | null {
  try {
    const entry = JSON.parse(line) as AuditEntry;
    const { hash, ...rest } = entry;
    // Comparing the text as well finds changes that the parser would hide, such as a repeated field.
    return entry.log === 'audit' && hashOf(rest) === hash && JSON.stringify(entry) === line ? entry : null;
  } catch { return null; }
}

export interface AuditLogOptions {
  /** Appends to this file. Without it, entries go to standard output between the other logs. */
  file: string | null;
  onError?: (error: Error) => void;
  now?: () => Date;
}

export class AuditLog {
  private chain: string = randomUUID();
  private seq = 0;
  private prev = START;

  constructor(private readonly options: AuditLogOptions) {
    if (!options.file) return;
    this.resume(options.file);
    // Fail at startup if the file cannot be written, not at the first event.
    try { appendFileSync(options.file, '', { mode: 0o600 }); } catch (error) { throw new Error(`AUDIT_LOG_FILE cannot be written (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`); }
  }

  record({ event, outcome, keyId, address, method, route, correlationId }: AuditFacts): void {
    const entry = {
      log: 'audit' as const, v: 1 as const, chain: this.chain, seq: this.seq + 1, time: (this.options.now?.() ?? new Date()).toISOString(),
      event, outcome, keyId, address, method, route: route.slice(0, 200), correlationId, prev: this.prev,
    };
    const hash = hashOf(entry);
    const line = `${JSON.stringify({ ...entry, hash })}\n`;
    try {
      // Written at once: an entry that waits in memory is lost in the crash it could explain.
      if (this.options.file) appendFileSync(this.options.file, line, { mode: 0o600 });
      else process.stdout.write(line);
      this.seq = entry.seq;
      this.prev = hash;
    } catch (error) {
      // A full disk must not turn every refusal into a server error.
      this.options.onError?.(error as Error);
    }
  }

  /** Continues the chain of an existing file, so a restart leaves no gap. */
  private resume(file: string): void {
    let text: string;
    try { text = readFileSync(file, 'utf8'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new Error(`AUDIT_LOG_FILE cannot be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`);
    }
    if (!text) return;
    const last = parseEntry(text.trimEnd().split('\n').at(-1)!);
    // After a damaged line a new chain starts. Verification still reports the damage.
    if (last) ({ chain: this.chain, seq: this.seq, hash: this.prev } = last);
    if (!text.endsWith('\n')) appendFileSync(file, '\n');
  }
}

export type AuditReport = { ok: true; entries: number; last: string[] } | { ok: false; line: number; reason: string };

/** Checks every chain in the text. Lines of other logs are skipped, so captured output works too. */
export function verifyAuditLog(text: string, { ownFile = false } = {}): AuditReport {
  const chains = new Map<string, { seq: number; hash: string }>();
  let entries = 0;
  for (const [index, line] of text.split('\n').entries()) {
    if (!line.trim() || (!ownFile && !line.includes('"log":"audit"'))) continue;
    const bad = (reason: string): AuditReport => ({ ok: false, line: index + 1, reason });
    const entry = parseEntry(line);
    if (!entry) return bad('the entry was changed or is damaged');
    const before = chains.get(entry.chain) ?? { seq: 0, hash: START };
    if (entry.seq !== before.seq + 1) return bad(`entry ${entry.seq} follows entry ${before.seq}: entries are missing or in the wrong order`);
    if (entry.prev !== before.hash) return bad(`entry ${entry.seq} does not continue entry ${before.seq}`);
    chains.set(entry.chain, { seq: entry.seq, hash: entry.hash });
    entries++;
  }
  return { ok: true, entries, last: [...chains].map(([chain, { seq, hash }]) => `chain ${chain}: ${seq} entries, last hash ${hash}`) };
}
