import { fail, parseJson } from './model.js';

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function object(value, name = 'Input') {
  if (!isObject(value)) fail(`${name} must be a JSON object.`);
  return value;
}

export function array(value, name = 'Input') {
  if (!Array.isArray(value)) fail(`${name} must be a JSON array.`);
  return value;
}

export function records(value, name = 'Input') {
  const rows = array(value, name);
  rows.forEach((row, i) => object(row, `${name} row ${i + 1}`));
  return rows;
}

export function names(value, name = 'Field names') {
  if (!Array.isArray(value) || !value.length || value.some(key => typeof key !== 'string') || new Set(value).size !== value.length) {
    fail(`${name} must be a nonempty JSON array of distinct strings.`);
  }
  return value;
}

export function setOwn(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

export function equal(left, right) {
  if (left === right) return true;
  if (Array.isArray(left)) return Array.isArray(right) && left.length === right.length && left.every((v, i) => equal(v, right[i]));
  if (!isObject(left) || !isObject(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(k => Object.hasOwn(right, k) && equal(left[k], right[k]));
}

export function segments(path) {
  if (path === '') return [];
  if (typeof path !== 'string' || !path.startsWith('/') || /~(?![01])/.test(path)) fail('Use a JSON Pointer with / separators and ~0 or ~1 escapes.');
  return path.slice(1).split('/').map(s => s.replace(/~1/g, '/').replace(/~0/g, '~'));
}

export const escapeKey = key => key.replace(/~/g, '~0').replace(/\//g, '~1');

function index(key, length, allowEnd) {
  if (!/^(0|[1-9][0-9]*)$/.test(key)) fail('Array indexes must be unsigned decimal integers without leading zeros.');
  const n = Number(key);
  if (!Number.isSafeInteger(n) || n >= length + Number(allowEnd)) fail('Array index is out of bounds.');
  return n;
}

export function resolve(root, parts) {
  let value = root;
  for (const key of parts) {
    if (Array.isArray(value)) value = value[index(key, value.length, false)];
    else if (isObject(value) && Object.hasOwn(value, key)) value = value[key];
    else fail(`JSON Pointer component "${key}" is missing.`);
  }
  return value;
}

export function applyPatch(document, raw) {
  for (const [i, op] of array(raw, 'Patch').entries()) {
    object(op, `Operation ${i + 1}`);
    const parts = segments(op.path);
    if (!['add', 'replace', 'remove', 'test'].includes(op.op)) fail(`Unsupported operation at index ${i}.`);
    if (op.op !== 'remove' && !Object.hasOwn(op, 'value')) fail(`Operation ${i + 1} requires a value.`);
    if (op.op === 'test') {
      if (!equal(resolve(document, parts), op.value)) fail(`Test failed at ${op.path}.`);
    } else if (!parts.length) {
      if (op.op === 'remove') fail('Removing the document root leaves no JSON value.');
      document = op.value;
    } else {
      const key = parts.pop();
      const parent = resolve(document, parts);
      if (Array.isArray(parent)) {
        const add = op.op === 'add';
        const pos = add && key === '-' ? parent.length : index(key, parent.length, add);
        if (op.op === 'replace') parent[pos] = op.value;
        else if (add) parent.splice(pos, 0, op.value);
        else parent.splice(pos, 1);
      } else {
        object(parent, 'Patch parent');
        if (op.op !== 'add' && !Object.hasOwn(parent, key)) fail(`Missing target at ${op.path}.`);
        if (op.op === 'remove') delete parent[key];
        else setOwn(parent, key, op.value);
      }
    }
  }
  return document;
}

// Quoted delimiters, escaped quotes, CRLF and embedded newlines are preserved.
export function csvRows(source) {
  if (typeof source !== 'string' || !source.length) fail('CSV input must contain a header row.');
  const text = source.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [], field = '', quoted = false, closed = false;
  function finishField() { row.push(field); field = ''; closed = false; }
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (c === ',') finishField();
    else if (c === '\r' || c === '\n') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      finishField(); rows.push(row); row = [];
    } else if (closed) fail('Unexpected character after a quoted CSV cell.');
    else if (c === '"') {
      if (field !== '') fail('A CSV quote must start a cell or be doubled inside a quoted cell.');
      quoted = true;
    } else field += c;
  }
  if (quoted) fail('Unclosed quoted CSV cell.');
  if (!rows.length || row.length || field || closed || !/[\r\n]$/.test(text)) { finishField(); rows.push(row); }
  return rows;
}

export function csvIssues(rows) {
  const issues = [];
  const seen = new Set();
  rows[0].forEach((key, i) => {
    if (!key) issues.push({ row: 1, column: i + 1, message: 'Empty header' });
    if (seen.has(key)) issues.push({ row: 1, column: i + 1, message: 'Duplicate header' });
    seen.add(key);
  });
  rows.forEach((row, i) => {
    if (row.length !== rows[0].length) issues.push({ row: i + 1, expected: rows[0].length, actual: row.length, message: 'Row width mismatch' });
  });
  return issues;
}

export function table(source) {
  const rows = csvRows(source);
  const issue = csvIssues(rows)[0];
  if (issue) fail(`CSV row ${issue.row}: ${issue.message}.`);
  return rows;
}

export function formatDelimited(rows, delimiter = ',') {
  return rows.map(row => row.map(value => {
    const s = String(value);
    if (s === '' && row.length === 1) return '""';
    return s.includes(delimiter) || /["\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }).join(delimiter)).join('\r\n');
}

export function checkCells(count) {
  if (count > 30000) fail('The reshaped table exceeds 30,000 cells.');
}

export function lines(source) {
  return source.split(/\r?\n/).map((text, i) => ({ text, line: i + 1 })).filter(row => row.text.trim());
}

export function lineValue({ text, line }) {
  try { return parseJson(text); }
  catch (err) { fail(`Line ${line}: ${err.message}`); }
}

export function keyOf(row, field) {
  if (!Object.hasOwn(row, field)) fail(`Missing key field "${field}".`);
  const key = row[field];
  if (key === null || typeof key === 'object') fail(`"${field}" requires a non-null scalar key.`);
  return key;
}

export function uniqueIndex(rows, field) {
  const map = new Map();
  for (const row of rows) {
    const key = keyOf(row, field);
    if (map.has(key)) fail(`Duplicate key ${JSON.stringify(key)} in "${field}".`);
    map.set(key, row);
  }
  return map;
}
