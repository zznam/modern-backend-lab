/**
 * Manages the API key file: `npm run keys -- create <name> [--scopes read,run]`.
 * A new key is printed once. The file holds only its hash.
 */
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createApiKey, readApiKeysFile, SCOPES, type ApiKeyRecord, type Scope } from './api-keys.js';

const USAGE = `Usage:
  npm run keys -- create <name> [--scopes read,run,operate] [--file api-keys.json]
  npm run keys -- list [--file api-keys.json]
  npm run keys -- revoke <id> [--file api-keys.json]
The file defaults to API_KEYS_FILE, then to api-keys.json. Restart the server after a change.`;

/** Returns the exit code. Takes its output functions so tests can read what it prints. */
export function runKeysCli(args: string[], env: NodeJS.ProcessEnv, print: (line: string) => void, printError: (line: string) => void): number {
  try {
    const { values, positionals: [command, subject, ...rest] } = parseArgs({
      args, allowPositionals: true, options: { scopes: { type: 'string', default: 'read,run' }, file: { type: 'string' } },
    });
    const file = values.file ?? (env.API_KEYS_FILE || 'api-keys.json');
    const load = () => {
      try { return existsSync(file) ? readApiKeysFile(file) : []; } catch (error) { throw new Error(`${file} ${(error as Error).message}`); }
    };
    // Written beside the file and moved over it, so a crash cannot leave half a file.
    const save = (records: ApiKeyRecord[]) => {
      writeFileSync(`${file}.tmp`, `${JSON.stringify(records, null, 2)}\n`, { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    };
    if (rest.length) throw new Error(USAGE);
    if (command === 'create' && subject) {
      const scopes = values.scopes.split(',').map(scope => scope.trim());
      if (!scopes.every((scope): scope is Scope => SCOPES.some(known => known === scope))) throw new Error(`--scopes accepts ${SCOPES.join(', ')}`);
      const records = load();
      const { key, record } = createApiKey(subject, scopes);
      save([...records, record]);
      printError(`Added key ${record.id} (${record.scopes.join(', ')}) to ${file}. Copy the key now: it is not stored.`);
      print(key);
    } else if (command === 'list' && !subject) {
      for (const { id, name, scopes, createdAt, revokedAt } of load()) print([id, name, scopes.join(','), createdAt, revokedAt ? `revoked ${revokedAt}` : 'active'].join('\t'));
    } else if (command === 'revoke' && subject) {
      const records = load();
      const found = records.find(record => record.id === subject);
      if (!found) throw new Error(`No key ${subject} in ${file}`);
      if (!found.revokedAt) save(records.map(record => record === found ? { ...record, revokedAt: new Date().toISOString() } : record));
      printError(`Key ${subject} is revoked. Restart the server to apply this.`);
    } else throw new Error(USAGE);
    return 0;
  } catch (error) {
    printError((error as Error).message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runKeysCli(process.argv.slice(2), process.env, line => console.log(line), line => console.error(line));
}
