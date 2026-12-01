import { fail, parseJson, tool } from './model.js';
import { object } from './record-formats.js';
import { allFiles, compare, fraction, functionHit, readTrace, serializeTest, sorted, stats } from './lcov-reader.js';

const sample = `TN:unit
SF:src/auth.js
FN:3,6,allow
FNDA:2,allow
DA:3,2
DA:4,0
DA:5,0
DA:6,1
BRDA:3,0,0,2
BRDA:3,0,1,0
BRDA:5,0,0,-
end_of_record
TN:unit
SF:src/queue.js
DA:2,1
DA:3,0
end_of_record
TN:smoke
SF:src/auth.js
FN:3,6,allow
FNDA:1,allow
DA:3,1
DA:4,1
DA:5,0
DA:6,0
BRDA:3,0,0,-
BRDA:3,0,1,1
end_of_record
TN:smoke
SF:src/queue.js
DA:2,0
DA:3,0
end_of_record`;

const syntax = ' Accepts SF/DA/BRDA, legacy FN with FNDA and grouped FNL/FNA. Matching test/source records add counts. MC/DC and mixed function formats within a source are unsupported.';
const param = (label, example) => ({ parameter: { label, example: JSON.stringify(example) } });
function report(id, title, description, run, options = {}) {
  const { allowStale = false, example = sample, ...metadata } = options;
  return tool('lcov-' + id, title, description + syntax, example, (s, p) => run(readTrace(s, allowStale), p ? parseJson(p) : undefined), metadata);
}

function integer(value, label, min, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(`${label} must be an integer from ${min} to ${max}.`);
  return value;
}
function threshold(value) {
  if (typeof value !== 'number' || value < 0 || value > 100 || !/^\d+(?:\.\d{1,2})?$/.test(String(value))) {
    fail('Use a percentage from 0 to 100 with up to two decimal places.');
  }
  return Math.round(value * 100);
}
function testFiles(trace, test) {
  return trace.tests.get(test) ?? fail('Choose a test name present in TN. Use "" for unnamed tests.');
}
function pair(trace, option) {
  const { before, after } = object(option, 'Test pair');
  if (before === after) fail('Choose two different tests.');
  return [testFiles(trace, before), testFiles(trace, after)];
}

function coveredLines(files) {
  const covered = new Set();
  for (const [path, file] of sorted(files)) {
    for (const [line, { hits }] of sorted(file.lines)) if (hits > 0) covered.add(JSON.stringify([path, line]));
  }
  return covered;
}

function suiteSets(trace) {
  // Reach comparisons require compatible source versions and line checksums.
  allFiles(trace);
  return new Map(sorted(trace.tests).map(([test, files]) => [test, coveredLines(files)]));
}

function directory(path) {
  const sep = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  if (sep < 0) return '.';
  if (sep === 0 || (sep === 2 && path[1] === ':')) return path.slice(0, sep + 1);
  return path.slice(0, sep);
}

function uncoveredRanges(trace) {
  const gaps = [];
  for (const [file, source] of sorted(allFiles(trace))) {
    let current;
    for (const [line, { hits }] of sorted(source.lines)) {
      if (hits > 0) continue;
      if (current && line - current.end === 1) current.end = line;
      else {
        current = { file, start: line, end: line };
        gaps.push(current);
      }
    }
  }
  return gaps;
}

function branchGaps(trace) {
  const rows = [];
  for (const [file, source] of sorted(allFiles(trace))) {
    const groups = new Map();
    const ordered = [...source.branches.values()].sort((a, b) => a.line - b.line || compare(a.block, b.block) || compare(a.name, b.name));
    for (const b of ordered) {
      if (b.excluded) continue;
      const id = JSON.stringify([b.line, b.block]);
      if (!groups.has(id)) groups.set(id, { file, line: b.line, block: b.block, hit: 0, untaken: [], unevaluated: [] });
      const row = groups.get(id);
      if (b.hits === null) row.unevaluated.push(b.name);
      else if (b.hits === 0) row.untaken.push(b.name);
      else row.hit++;
    }
    for (const row of groups.values()) if (row.untaken.length || row.unevaluated.length) rows.push(row);
  }
  return rows;
}

function lowerBound(values, key) {
  let lo = 0, hi = values.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (values[mid] < key) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
function functionBodies(trace) {
  const rows = [];
  for (const [file, source] of sorted(allFiles(trace))) {
    const lineNumbers = [], prefix = [0];
    for (const [line, entry] of sorted(source.lines)) {
      lineNumbers.push(line);
      prefix.push(prefix.at(-1) + Number(entry.hits > 0));
    }
    const funcs = [...source.functions.values()].sort((a, b) => a.start - b.start || compare([...a.aliases.keys()][0], [...b.aliases.keys()][0]));
    for (const fn of funcs) {
      let bodyLines = null;
      if (fn.end !== null) {
        const first = lowerBound(lineNumbers, fn.start), past = lowerBound(lineNumbers, fn.end + 1);
        bodyLines = fraction(prefix[past] - prefix[first], past - first);
      }
      rows.push({ file, start: fn.start, end: fn.end, called: functionHit(fn),
        aliases: sorted(fn.aliases).map(([name, hits]) => ({ name, hits })), bodyLines });
    }
  }
  return rows;
}

function fileGates(trace, raw) {
  const limits = Object.entries(object(raw, 'Coverage thresholds'));
  if (!limits.length || limits.some(([metric]) => !['lines', 'functions', 'branches'].includes(metric))) {
    fail('Set at least one of lines, functions or branches.');
  }
  for (const [, value] of limits) threshold(value);
  return sorted(allFiles(trace)).map(([file, source]) => {
    const totals = stats([source]);
    const checks = limits.map(([metric, minimum]) => {
      const { found, hit, percent } = totals[metric];
      const status = !found ? 'unmeasured' : hit * 10000 >= found * threshold(minimum) ? 'pass' : 'fail';
      return { metric, minimum, actual: percent, status };
    });
    return { file, passed: checks.every(check => check.status === 'pass'), checks };
  });
}

function changedLines(trace, raw) {
  const entries = Object.entries(object(raw, 'Changed lines by file'));
  if (!entries.length) fail('Supply at least one file and changed line number.');
  const files = allFiles(trace);
  let found = 0, hit = 0;
  const changes = [];
  for (const [path, numbers] of entries) {
    if (!Array.isArray(numbers) || !numbers.length || new Set(numbers).size !== numbers.length) fail('Provide distinct changed line numbers per file.');
    const file = files.get(path);
    for (const value of numbers) {
      const line = integer(value, 'Changed line', 1), entry = file?.lines.get(line);
      if (entry) { found++; if (entry.hits) hit++; }
      changes.push({ file: path, line, status: !entry ? 'untracked' : entry.hits > 0 ? 'hit' : 'missed' });
    }
  }
  return { coverage: fraction(hit, found), changes };
}

function baselineDiff(trace, raw) {
  const [baseline, candidate] = pair(trace, raw);
  const changes = [];
  for (const file of [...new Set([...baseline.keys(), ...candidate.keys()])].sort(compare)) {
    const before = baseline.get(file), after = candidate.get(file);
    if (before?.version != null && after?.version != null && before.version !== after.version) fail('Compare records from the same source version.');
    const lines = new Set([...(before?.lines.keys() ?? []), ...(after?.lines.keys() ?? [])]);
    for (const line of [...lines].sort((a, b) => a - b)) {
      const a = before?.lines.get(line), b = after?.lines.get(line);
      if (a?.checksum != null && b?.checksum != null && a.checksum !== b.checksum) fail('Shared line has a different checksum.');
      if (a && b && Boolean(a.hits) === Boolean(b.hits)) continue;
      changes.push({ file, line, change: !a ? 'added instrumentation' : !b ? 'removed instrumentation' : b.hits ? 'gained coverage' : 'lost coverage',
        beforeHits: a?.hits ?? null, afterHits: b?.hits ?? null });
    }
  }
  return changes;
}

function suiteCover(trace) {
  const remaining = suiteSets(trace);
  const covered = new Set();
  const selection = [];
  while (remaining.size) {
    let best = null, gain = 0;
    for (const [test, lines] of remaining) {
      let fresh = 0;
      for (const line of lines) if (!covered.has(line)) fresh++;
      if (fresh > gain) { best = test; gain = fresh; }
    }
    if (!gain) break;
    selection.push({ test: best, addedLines: gain });
    for (const line of remaining.get(best)) covered.add(line);
    remaining.delete(best);
  }
  return { coveredLines: covered.size, selection, remaining: [...remaining.keys()] };
}

export const lcovTools = [
  report('summary', 'Measure LCOV suite coverage', 'Combine source records across tests and compute hit and found counts from distinct instrumented sites. Empty denominators yield null percentages.',
    trace => stats(allFiles(trace).values())),
  report('directories', 'Roll up coverage by source directory', 'Aggregate instrumented sites under each exact parent directory. Weight percentages by sites across files.',
    trace => {
      const groups = new Map();
      for (const [path, file] of allFiles(trace)) {
        const parent = directory(path);
        if (!groups.has(parent)) groups.set(parent, []);
        groups.get(parent).push(file);
      }
      return sorted(groups).map(([directory, files]) => ({ directory, files: files.length, ...stats(files) }));
    }),
  report('test-reach', 'Measure coverage by test name', 'For each TN, combine repeated source records and report coverage over its instrumented files. A test name carries forward across SF sections until the next TN. An empty TN resets to the unnamed test.',
    trace => sorted(trace.tests).map(([test, files]) => ({ test, files: files.size, ...stats(files.values()) }))),
  report('uncovered-ranges', 'Locate consecutive uncovered source lines', 'Group adjacent physical line numbers whose merged execution counts are zero. Uninstrumented lines break a range.',
    uncoveredRanges),
  report('hot-lines', 'Rank frequently executed source lines', 'List the top N positive line counts across all tests. Break ties by source path and then line number.',
    (trace, n) => {
      integer(n, 'Top count', 1, 1000);
      const rows = [];
      for (const [file, source] of allFiles(trace)) for (const [line, entry] of source.lines) if (entry.hits > 0) rows.push({ file, line, hits: entry.hits });
      return rows.sort((a, b) => b.hits - a.hits || compare(a.file, b.file) || a.line - b.line).slice(0, n);
    }, param('Number of lines', 5)),
  report('branch-gaps', 'Diagnose incomplete branch decisions', 'Group branch outcomes by file, line and block. Separate evaluated but untaken outcomes from those with only "-" observations. U-marked unreachable outcomes are excluded from coverage and gaps.',
    branchGaps),
  report('function-bodies', 'Compare function calls with body coverage', 'List alias call counts and DA coverage within inclusive function spans. Overlapping bodies each include their measured lines. A missing end yields a null body report.',
    functionBodies),
  report('file-gates', 'Check per-file coverage gates', 'Evaluate requested thresholds against every instrumented file. A required metric with zero sites is unmeasured and fails the gate.',
    fileGates, param('Minimum percentages by metric (JSON)', { lines: 75, branches: 60 })),
  report('normalize', 'Normalize and merge LCOV counters', 'Merge repeated records within each test/source and rewrite sorted details and recomputed summaries. Keeps test names, version IDs, branch unknowns and line checksums. Comments are omitted.',
    trace => sorted(trace.tests).map(([test, files]) => serializeTest(test, files)).join(''), { format: 'info', allowStale: true }),
  report('test-extract', 'Extract a named test tracefile', 'Emit a standalone LCOV trace containing the chosen test’s sources and merged counters.',
    (trace, test) => serializeTest(test, testFiles(trace, test)), { ...param('Test name (JSON string)', 'unit'), format: 'info' }),
  report('exclusive-lines', 'Identify lines unique to one test', 'List source lines reached by exactly one distinct test and attribute each to that test.',
    trace => {
      const owners = new Map();
      for (const [test, lines] of suiteSets(trace)) for (const location of lines) {
        owners.set(location, owners.has(location) ? null : test);
      }
      const rows = [];
      for (const [location, test] of owners) if (test !== null) {
        const [file, line] = JSON.parse(location);
        rows.push({ test, file, line });
      }
      return rows.sort((a, b) => compare(a.test, b.test) || compare(a.file, b.file) || a.line - b.line);
    }),
  report('test-overlap', 'Compare two tests’ line reach', 'Count shared and exclusive covered locations and compute Jaccard similarity over the union. Two empty sets yield null similarity.',
    (trace, option) => {
      const [before, after] = pair(trace, option);
      const sets = suiteSets({ tests: new Map([[option.before, before], [option.after, after]]) });
      const left = sets.get(option.before), right = sets.get(option.after);
      let shared = 0;
      for (const line of left) if (right.has(line)) shared++;
      const union = left.size + right.size - shared;
      return { shared, onlyBefore: left.size - shared, onlyAfter: right.size - shared, union, jaccard: union ? shared / union : null };
    }, param('Test names (JSON)', { before: 'unit', after: 'smoke' })),
  report('changed-lines', 'Check coverage of a changed-line list', 'Match supplied file and line numbers to DA records. Report untracked positions separately and compute coverage over instrumented changed lines.',
    changedLines, param('Changed lines by exact SF path (JSON)', { 'src/auth.js': [3, 4, 5, 8] })),
  report('baseline-diff', 'Find coverage gained or lost since a baseline', 'Compare two named runs using exact source paths and line numbers. Distinguish hit changes from added or removed instrumentation. Shared version IDs and line checksums must agree.',
    baselineDiff, param('Baseline and candidate TN names (JSON)', { before: 'unit', after: 'smoke' })),
  report('target-gap', 'Calculate the remaining line coverage target', 'Find the minimum number of currently missed lines that must become covered to reach a suite-wide target with fixed instrumentation.',
    (trace, value) => {
      const target = threshold(value), counts = stats(allFiles(trace).values()).lines;
      if (!counts.found) fail('The trace has no instrumented lines.');
      const requiredHit = Math.ceil(target * counts.found / 10000);
      return { targetPercent: value, ...counts, requiredHit, additionalLines: Math.max(0, requiredHit - counts.hit) };
    }, param('Target line coverage (%)', 85)),
  report('suite-cover', 'Choose tests that retain observed line reach', 'Greedily choose the test covering the most remaining observed lines, breaking ties by test name. Report each incremental gain and the tests left over. The subset can exceed the minimum.',
    suiteCover),
  report('hit-histogram', 'Bucket instrumented line execution counts', 'Count merged DA sites in custom buckets with inclusive lower and exclusive upper bounds. The final bucket is open-ended.',
    (trace, bounds) => {
      if (!Array.isArray(bounds) || !bounds.length || bounds.length > 32 || bounds[0] !== 0) fail('Provide 1–32 lower bounds beginning at zero.');
      bounds.forEach((v, i) => integer(v, 'Bucket boundary', i ? bounds[i - 1] + 1 : 0));
      const rows = bounds.map((min, i) => ({ min, below: bounds[i + 1] ?? null, lines: 0 }));
      for (const file of allFiles(trace).values()) for (const { hits } of file.lines.values()) {
        const index = lowerBound(bounds, hits);
        rows[bounds[index] === hits ? index : index - 1].lines++;
      }
      return rows;
    }, param('Lower bounds (JSON array)', [0, 1, 3, 10])),
  report('summary-audit', 'Audit declared LCOV summary totals', 'Compare each supplied LF/LH, FNF/FNH and BRF/BRH value with that individual record’s detailed sites, before merging. Return only mismatches.',
    trace => trace.issues, { allowStale: true, example: sample.replace('end_of_record', 'LF:99\nend_of_record') }),
];
