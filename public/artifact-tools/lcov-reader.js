import { fail } from './model.js';

export const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
export const sorted = map => [...map.entries()].sort(([a], [b]) => compare(a, b));
const totals = ['LF', 'LH', 'BRF', 'BRH', 'FNF', 'FNH'];

function uint(raw, label, min = 0) {
  if (!/^\d+$/.test(raw)) fail(`Invalid ${label}.`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) fail(`Invalid ${label}.`);
  return value;
}

function plus(a, b) {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) fail('Merged LCOV execution count exceeds safe integer precision.');
  return sum;
}

function agree(a, b, label) {
  if (a !== null && b !== null && a !== b) fail(`Conflicting ${label}.`);
  return a ?? b;
}

function sourceFile(path) {
  return { path, version: null, mode: null, lines: new Map(), branches: new Map(), functions: new Map() };
}

function entryFields(value, pattern, label) {
  const match = pattern.exec(value);
  if (!match) fail(`Malformed ${label}.`);
  return match.slice(1);
}

function lineEntry(file, line, hits, checksum) {
  const prior = file.lines.get(line);
  file.lines.set(line, { hits: plus(prior?.hits ?? 0, hits), checksum: agree(prior?.checksum ?? null, checksum, 'line checksums') });
}

function branchEntry(file, branch) {
  const key = JSON.stringify([branch.line, branch.block, branch.name]);
  const prior = file.branches.get(key);
  const hits = prior?.hits == null ? branch.hits : plus(prior.hits, branch.hits ?? 0);
  file.branches.set(key, { ...branch, hits });
}

function functionEntry(file, key, fn) {
  const prior = file.functions.get(key);
  if (!prior) {
    file.functions.set(key, { ...fn, aliases: new Map(fn.aliases) });
    return;
  }
  if (prior.start !== fn.start) fail('A function name has conflicting start lines.');
  prior.end = agree(prior.end, fn.end, 'function end lines');
  for (const [name, hits] of fn.aliases) prior.aliases.set(name, plus(prior.aliases.get(name) ?? 0, hits));
}

export function mergeFile(target, source) {
  target.version = agree(target.version, source.version, 'source versions for ' + source.path);
  target.mode = agree(target.mode, source.mode, 'function formats for ' + source.path);
  for (const [line, entry] of source.lines) lineEntry(target, line, entry.hits, entry.checksum);
  for (const branch of source.branches.values()) branchEntry(target, branch);
  for (const [key, fn] of source.functions) functionEntry(target, key, fn);
}

export function addToFiles(files, source) {
  if (!files.has(source.path)) files.set(source.path, sourceFile(source.path));
  mergeFile(files.get(source.path), source);
}

export function allFiles(trace) {
  const files = new Map();
  for (const test of trace.tests.values()) for (const file of test.values()) addToFiles(files, file);
  return files;
}

export const functionHit = fn => [...fn.aliases.values()].some(hits => hits > 0);
export const fraction = (hit, found) => ({ found, hit, percent: found ? 100 * hit / found : null });

export function stats(files) {
  let lf = 0, lh = 0, bf = 0, bh = 0, ff = 0, fh = 0;
  for (const file of files) {
    lf += file.lines.size; ff += file.functions.size;
    for (const line of file.lines.values()) if (line.hits > 0) lh++;
    for (const branch of file.branches.values()) {
      if (branch.excluded) continue;
      bf++;
      if (branch.hits > 0) bh++;
    }
    for (const fn of file.functions.values()) if (functionHit(fn)) fh++;
  }
  return { lines: fraction(lh, lf), functions: fraction(fh, ff), branches: fraction(bh, bf) };
}

function summaryValues(file) {
  const { lines, functions, branches } = stats([file]);
  return { LF: lines.found, LH: lines.hit, FNF: functions.found, FNH: functions.hit, BRF: branches.found, BRH: branches.hit };
}

function begin(path) {
  if (!path.trim() || path.length > 1024) fail('SF needs a path of at most 1024 characters.');
  return { file: sourceFile(path), declared: new Map(), starts: new Map(), counts: new Map(), groups: new Map() };
}

function startFunction(start, end) {
  const first = uint(start, 'function start', 1);
  const last = end === undefined ? null : uint(end, 'function end', first);
  return { start: first, end: last, aliases: new Map() };
}

function recordField(record, tag, value) {
  const { file, declared, starts, counts, groups } = record;
  if (totals.includes(tag)) {
    if (declared.has(tag)) fail('Duplicate ' + tag + ' summary.');
    declared.set(tag, uint(value, tag));
  } else if (tag === 'VER') {
    if (!value || file.version !== null) fail('Expected a single nonempty source version.');
    file.version = value;
  } else if (tag === 'DA') {
    const [line, count, checksum] = entryFields(value, /^(\d+),(\d+)(?:,([^,]+))?$/, tag);
    lineEntry(file, uint(line, 'DA line', 1), uint(count, 'DA count'), checksum ?? null);
  } else if (tag === 'BRDA') {
    const [line, type, unreachable, number, location, name, taken] = entryFields(value, /^(\d+),([ef]?)(U?)(\d+)(?:\^(\d+))?,(.+),(-|\d+)$/, tag);
    const block = type + unreachable + uint(number, 'branch block') + (location === undefined ? '' : '^' + uint(location, 'branch location', 1));
    branchEntry(file, { line: uint(line, 'branch line', 1), block, name, excluded: unreachable === 'U',
      hits: taken === '-' ? null : uint(taken, 'branch count') });
  } else if (tag === 'FN' || tag === 'FNDA') {
    file.mode = agree(file.mode, 'legacy', 'function formats');
    if (tag === 'FN') {
      const [start, end, name] = entryFields(value, /^(\d+),(?:(\d+),)?(.+)$/, tag);
      if (starts.has(name)) fail('Duplicate legacy function declaration for ' + name + '.');
      starts.set(name, startFunction(start, end));
    } else {
      const [count, name] = entryFields(value, /^(\d+),(.+)$/, tag);
      counts.set(name, plus(counts.get(name) ?? 0, uint(count, tag)));
    }
  } else if (tag === 'FNL' || tag === 'FNA') {
    file.mode = agree(file.mode, 'groups', 'function formats');
    if (tag === 'FNL') {
      const [index, start, end] = entryFields(value, /^(\d+),(\d+)(?:,(\d+))?$/, tag);
      const id = uint(index, 'function group index');
      if (groups.has(id)) fail('Duplicate function group index.');
      groups.set(id, startFunction(start, end));
    } else {
      const [index, count, name] = entryFields(value, /^(\d+),(\d+),(.+)$/, tag);
      const group = groups.get(uint(index, 'function alias index'));
      if (!group) fail('Define FNL before its FNA aliases.');
      group.aliases.set(name, plus(group.aliases.get(name) ?? 0, uint(count, 'alias count')));
    }
  } else fail(`Unsupported LCOV tag ${tag}.`);
}

function finish(record) {
  const { file, starts, counts, groups } = record;
  for (const name of counts.keys()) if (!starts.has(name)) fail('Missing FN declaration for ' + name + '.');
  for (const [name, fn] of starts) {
    if (!counts.has(name)) fail('Missing FNDA count for ' + name + '.');
    fn.aliases.set(name, counts.get(name));
    file.functions.set(name, fn);
  }
  for (const fn of groups.values()) {
    if (!fn.aliases.size) fail('Every FNL needs at least one FNA alias.');
    if (file.functions.has(fn.start)) fail('Multiple FNL groups on the same source line are unsupported.');
    file.functions.set(fn.start, fn);
  }
}

export function readTrace(source, allowStale = false) {
  const rows = source.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (rows.length > 25000) fail('Use a trace with up to 25,000 rows.');
  const tests = new Map(), issues = [];
  let test = '', record, number = 0;
  for (const [index, raw] of rows.entries()) {
    if (!raw.trim() || raw.startsWith('#')) continue;
    try {
      if (raw === 'end_of_record') {
        if (!record) fail('Unexpected end_of_record.');
        finish(record);
        const actual = summaryValues(record.file);
        for (const [metric, declared] of record.declared) if (actual[metric] !== declared) {
          issues.push({ record: number, test, file: record.file.path, metric, declared, actual: actual[metric] });
          if (!allowStale) fail(`${metric} summary disagrees with coverage details. Inspect the summary audit.`);
        }
        if (!tests.has(test)) tests.set(test, new Map());
        if (tests.size > 128) fail('Use up to 128 test names.');
        addToFiles(tests.get(test), record.file);
        record = undefined;
        continue;
      }
      const sep = raw.indexOf(':');
      if (sep < 1) fail('Expected an LCOV tag and colon.');
      const tag = raw.slice(0, sep), value = raw.slice(sep + 1);
      if (tag === 'TN') {
        if (record || value.length > 256) fail('TN must precede SF and contain at most 256 characters.');
        test = value;
      } else if (tag === 'SF') {
        if (record) fail('Expected end_of_record before another SF.');
        if (++number > 2048) fail('Use up to 2,048 source records.');
        record = begin(value);
      } else {
        if (!record) fail(`${tag} requires an open SF record.`);
        recordField(record, tag, value);
      }
    } catch (error) { fail(`LCOV row ${index + 1}: ${error.message}`); }
  }
  if (record) fail('Missing end_of_record.');
  if (!number) fail('No SF source records found.');
  return { tests, issues };
}

export function serializeTest(test, files) {
  const output = [];
  for (const [path, file] of sorted(files)) {
    output.push('TN:' + test, 'SF:' + path);
    if (file.version !== null) output.push('VER:' + file.version);
    const funcs = [...file.functions.values()].sort((a, b) => a.start - b.start || compare([...a.aliases.keys()].sort()[0], [...b.aliases.keys()].sort()[0]));
    for (const [index, fn] of funcs.entries()) {
      const span = fn.start + (fn.end === null ? '' : ',' + fn.end);
      if (file.mode === 'groups') {
        output.push(`FNL:${index},${span}`);
        for (const [name, hits] of sorted(fn.aliases)) output.push(`FNA:${index},${hits},${name}`);
      } else {
        const [[name, hits]] = fn.aliases;
        output.push(`FN:${span},${name}`, `FNDA:${hits},${name}`);
      }
    }
    const s = summaryValues(file);
    output.push('FNF:' + s.FNF, 'FNH:' + s.FNH);
    const branches = [...file.branches.values()].sort((a, b) => a.line - b.line || compare(a.block, b.block) || compare(a.name, b.name));
    for (const b of branches) output.push(`BRDA:${b.line},${b.block},${b.name},${b.hits ?? '-'}`);
    output.push('BRF:' + s.BRF, 'BRH:' + s.BRH);
    for (const [line, entry] of sorted(file.lines)) {
      output.push(`DA:${line},${entry.hits}` + (entry.checksum === null ? '' : ',' + entry.checksum));
    }
    output.push('LF:' + s.LF, 'LH:' + s.LH, 'end_of_record');
  }
  return output.join('\n') + '\n';
}
