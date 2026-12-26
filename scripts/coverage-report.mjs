/**
 * Prints the coverage of each folder and the five least covered files, as Markdown.
 * Run `npm run test:coverage` first. CI shows the output on the page of the run.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const SUMMARY = 'coverage/coverage-summary.json';
if (!existsSync(SUMMARY)) {
  console.log('No coverage was measured. Run `npm run test:coverage`.');
  process.exit(0);
}

/** Why a file has low coverage. A file without a note needs a test, or a note here. */
const NOTES = [
  [/^public\/[^/]+\.js$/, 'Its tests run it in a real browser or evaluate its text, and neither is measured.'],
  [/^public\/artifact-tools\/(?:search|worker)\.js$/, 'It runs in a browser worker, which only the browser tests start.'],
  [/^src\/(?:server|cli)\.ts$|-cli\.ts$/, 'Tests start it as a separate process, which is not measured.'],
  [/lab-worker\.ts$/, 'It runs in a worker thread, which is not measured.'],
  [/worker-pool\.ts$/, 'Part of it runs in a worker thread, which is not measured.'],
];

const files = Object.entries(JSON.parse(readFileSync(SUMMARY, 'utf8'))).filter(([file]) => file !== 'total')
  .map(([file, { lines, branches }]) => ({ file: path.relative(process.cwd(), file).split(path.sep).join('/'), lines, branches }));

const folders = new Map();
for (const { file, lines, branches } of files) {
  const parts = file.split('/');
  const name = parts.length > 2 ? parts.slice(0, 2).join('/') : `${parts[0]}/ (top level)`;
  const sum = folders.get(name) ?? { lines: [0, 0], branches: [0, 0] };
  for (const [key, value] of Object.entries({ lines, branches })) { sum[key][0] += value.covered; sum[key][1] += value.total; }
  folders.set(name, sum);
}
const percent = ([covered, total]) => total ? `${(covered / total * 100).toFixed(1)}%` : '–';

console.log('## Test coverage\n\n| Folder | Lines | Branches |\n| --- | ---: | ---: |');
for (const [name, sum] of [...folders].sort(([a], [b]) => a.localeCompare(b))) console.log(`| ${name} | ${percent(sum.lines)} | ${percent(sum.branches)} |`);

const note = file => NOTES.find(([pattern]) => pattern.test(file))?.[1];
// Page scripts all read near zero for the same reason, so they would hide the files worth a look.
const measured = files.filter(({ file }) => !NOTES[0][0].test(file)).sort((a, b) => a.lines.pct - b.lines.pct || b.lines.total - a.lines.total);
console.log(`\n### Least covered files\n\nPage scripts directly in \`public/\` are left out: their tests run them in a real browser or evaluate their text, and neither is measured.\n`);
for (const { file, lines } of measured.slice(0, 5)) {
  console.log(`- \`${file}\`: ${lines.covered} of ${lines.total} lines. ${note(file) ?? 'No reason is recorded, so it probably needs a test.'}`);
}
