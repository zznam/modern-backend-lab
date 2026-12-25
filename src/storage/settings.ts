/** Connection settings for PostgreSQL and Redis, read from the environment. */
export interface StorageSettings {
  readonly postgres: { readonly poolMax: number; readonly connectTimeoutMs: number; readonly statementTimeoutMs: number };
  readonly redis: { readonly keyPrefix: string };
}

/**
 * The adapters are created on import, also by the CLI and by tests, so a bad value must not throw
 * here. It falls back to the default, and the server reports it with every other problem at startup.
 */
export function readStorageSettings(env: Readonly<Record<string, string | undefined>> = process.env): { settings: StorageSettings; problems: string[] } {
  const problems: string[] = [];
  const int = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    if (/^\d+$/.test(raw) && Number(raw) >= min && Number(raw) <= max) return Number(raw);
    problems.push(`${name} must be an integer between ${min} and ${max} (received "${raw}")`);
    return fallback;
  };
  let keyPrefix = env.REDIS_KEY_PREFIX?.trim() ?? '';
  if (!/^[\w:.-]{0,64}$/.test(keyPrefix)) {
    problems.push('REDIS_KEY_PREFIX may only contain up to 64 letters, digits, and the characters _ : . -');
    keyPrefix = '';
  }
  return {
    problems,
    settings: {
      postgres: {
        // The isolation lab holds two connections at once, so one would never be enough.
        poolMax: int('PG_POOL_MAX', 10, 2, 1000),
        connectTimeoutMs: int('PG_CONNECT_TIMEOUT_MS', 3000, 50, 60000),
        statementTimeoutMs: int('PG_STATEMENT_TIMEOUT_MS', 3000, 50, 600000),
      },
      redis: { keyPrefix },
    },
  };
}
