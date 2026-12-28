import { createInterface } from 'node:readline';
import { executeCommand, menu, parseCommand } from './cli-labs.js';
import { globalPostgresAdapter, globalRedisAdapter } from './02-api-security-db/adapters/dual-mode-adapters.js';

const listing = (rows: typeof menu) => rows.map(({ number, id, title, fields }) =>
  `${number}. ${id} — ${title}${fields.length ? ' (' + fields.join(', ') + ')' : ''}`
).join('\n');

async function run(args: string[]): Promise<number> {
  let command;
  try {
    command = parseCommand(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  try {
    const result = await executeCommand(command);
    console.log(command.json ? JSON.stringify(result) : command.list ? listing(command.rows) || 'No matching labs.' :
      command.usage ?? JSON.stringify(result, null, 2));
    return 0;
  } catch (error) {
    console.error('Experiment failed:', error instanceof Error ? error.message : String(error));
    return 1;
  }
}

async function main() {
  if (process.argv.length > 2) {
    process.exitCode = await run(process.argv.slice(2));
    return;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'Lab ID or number (q to exit)> ' });
  console.log(listing(menu));
  rl.prompt();
  for await (const line of rl) {
    if (/^(q|exit)$/i.test(line.trim())) break;
    await run([line]);
    rl.prompt();
  }
}

try { await main(); }
finally { await Promise.all([globalPostgresAdapter.close(), globalRedisAdapter.close()]); }
