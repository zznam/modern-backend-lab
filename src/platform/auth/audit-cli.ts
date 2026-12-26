/** Checks audit logs: `npm run audit:verify -- <file>…`. Pass the parts of a rotated log in order. */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { verifyAuditLog } from './audit-log.js';

export function runAuditCli(files: string[], print: (line: string) => void, printError: (line: string) => void): number {
  if (!files.length) { printError('Usage: npm run audit:verify -- <file>…'); return 2; }
  const parts: { file: string; lines: string[] }[] = [];
  for (const file of files) {
    try { parts.push({ file, lines: readFileSync(file, 'utf8').replace(/\n$/, '').split('\n') }); }
    catch (error) { printError(`${file} cannot be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`); return 2; }
  }
  // A file that starts with an audit entry holds nothing else, so any other line in it is damage.
  const ownFile = parts.every(({ lines }) => lines[0]!.includes('"log":"audit"'));
  const report = verifyAuditLog(parts.flatMap(({ lines }) => lines).join('\n'), { ownFile });
  if (report.ok) {
    print(`${report.entries} entries are intact`);
    for (const line of report.last) print(line);
    return 0;
  }
  let line = report.line;
  const part = parts.find(({ lines }) => line <= lines.length || (line -= lines.length, false))!;
  printError(`${part.file}:${line}: ${report.reason}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runAuditCli(process.argv.slice(2), line => console.log(line), line => console.error(line));
}
