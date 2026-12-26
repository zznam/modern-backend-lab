// CI checks the merge commit against its first parent. Local checks also
// reject stale exclusions, directories and globs.
const { execFileSync, spawnSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { exclude, include, compilerOptions } = require('../tsconfig.browser.json');
if (!include.includes('public/**/*.js') || !compilerOptions.checkJs) {
  throw new Error('Browser checks must cover public/**/*.js');
}
let previous;
if (process.env.GITHUB_EVENT_NAME === 'pull_request') {
  const base = 'HEAD^1:tsconfig.browser.json';
  execFileSync('git', ['rev-parse', '--verify', 'HEAD^1']);
  if (spawnSync('git', ['cat-file', '-e', base]).status === 0) {
    previous = JSON.parse(execFileSync('git', ['show', base], { encoding: 'utf8' })).exclude;
  }
}
for (const file of exclude) {
  if (!/^public\/[\w/-]+\.js$/.test(file) || !existsSync(file) || (previous && !previous.includes(file))) {
    throw new Error('Remove invalid or new checkJs exclusion: ' + file);
  }
}
