import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DualModeRedisAdapter } from '../02-api-security-db/adapters/dual-mode-adapters.js';
import { CircuitBreaker } from '../04-devops-reliability/resilience/circuit-breaker.js';
import type { ModelResult, SharedResultCache } from '../experiments/runner.js';

const TTL_SECONDS = 24 * 60 * 60;

/**
 * Identifies the code that computes results. The commit if the platform provides it, otherwise a
 * hash of this application's own source or build output.
 */
export function releaseId(version: string, env: Readonly<Record<string, string | undefined>> = process.env, root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')): string {
  const commit = env.VERCEL_GIT_COMMIT_SHA || env.GIT_COMMIT_SHA;
  if (commit) return `${version}-${commit}`;
  const hash = createHash('sha256');
  for (const file of (readdirSync(root, { recursive: true }) as string[]).filter(name => /\.[jt]s$/.test(name)).sort()) {
    hash.update(file).update('\0').update(readFileSync(path.join(root, file))).update('\0');
  }
  return `${version}-${hash.digest('hex').slice(0, 16)}`;
}

/** Results of deterministic experiments, shared by every replica of one release. Any trouble with Redis is a miss. */
export class RedisResultCache implements SharedResultCache {
  /** After one failure Redis is left alone for five seconds, so runs do not each wait for it. */
  private readonly breaker = new CircuitBreaker(1, 5000, 1);

  constructor(private readonly redis: Pick<DualModeRedisAdapter, 'get' | 'set'>, private readonly release: string, private readonly timeoutMs = 200) {}

  async get(key: string): Promise<ModelResult | null> {
    try {
      const { result } = await this.breaker.execute(() => this.limited(this.redis.get(this.key(key))));
      return isModelResult(result) ? { body: result.body, etag: result.etag } : null;
    } catch { return null; }
  }

  async put(key: string, value: ModelResult): Promise<void> {
    try { await this.breaker.execute(() => this.limited(this.redis.set(this.key(key), value, TTL_SECONDS))); }
    catch { /* The next replica computes it again. */ }
  }

  private key(key: string): string { return `result:${this.release}:${key}`; }

  private limited<T>(work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout;
    const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Redis took too long')), this.timeoutMs); });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  }
}

function isModelResult(value: unknown): value is ModelResult {
  const candidate = value as ModelResult | null;
  return typeof candidate?.etag === 'string' && typeof candidate.body?.experimentId === 'string' && 'data' in candidate.body;
}
