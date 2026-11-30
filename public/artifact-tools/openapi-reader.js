import { fail, parseJson } from './model.js';

export const methods = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export function record(value, label) {
  if (!object(value)) fail(`${label} must be an object.`);
  return value;
}
// Scope a traversal budget to this synchronous transform, including repeated visits through references.
let workRemaining = Infinity;
export function boundedTransform(fn) {
  const outer = workRemaining;
  workRemaining = 24000;
  try { return fn(); } finally { workRemaining = outer; }
}
function reserve(amount) {
  workRemaining -= amount;
  if (workRemaining < 0) fail('The expanded contract is too large to inspect.');
}
export function entries(value, label = 'Map') {
  const pairs = Object.entries(value === undefined ? {} : record(value, label));
  reserve(pairs.length);
  return pairs;
}
export function list(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(`${label} must be an array.`);
  reserve(value.length);
  return value;
}
export function readSpec(source) {
  const doc = record(parseJson(source), 'OpenAPI document');
  if (typeof doc.openapi !== 'string' || !/^3\.[01]\.\d+$/.test(doc.openapi)) fail('Use an OpenAPI 3.0 or 3.1 JSON document.');
  return doc;
}
export const token = key => String(key).replaceAll('~', '~0').replaceAll('/', '~1');
export function atRef(doc, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#')) return undefined;
  let pointer;
  try { pointer = decodeURIComponent(ref.slice(1)); } catch { return undefined; }
  if (!pointer) return doc;
  if (!pointer.startsWith('/')) return undefined;
  let at = doc;
  for (const part of pointer.slice(1).split('/')) {
    if (/~(?:[^01]|$)/.test(part)) return undefined;
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(at) && !/^(0|[1-9][0-9]*)$/.test(key)) return undefined;
    if ((!object(at) && !Array.isArray(at)) || !Object.hasOwn(at, key)) return undefined;
    at = at[key];
  }
  return at;
}
export function resolve(doc, value) {
  const seen = new Set();
  while (object(value) && Object.hasOwn(value, '$ref')) {
    reserve(1);
    const ref = value.$ref;
    if (seen.has(ref)) fail(`Reference alias cycle at ${ref}.`);
    seen.add(ref);
    value = atRef(doc, ref);
    if (value === undefined) fail(`Cannot resolve local JSON Pointer reference: ${ref}`);
  }
  return record(value, 'Referenced object');
}
export function paths(doc, map = doc.paths, mutable = false) {
  const rows = [];
  let cloneSize = 0;
  for (const [path, raw] of entries(map, 'Paths')) {
    if (path.startsWith('x-')) continue;
    let item = resolve(doc, raw);
    if (raw.$ref && Object.keys(raw).some(key => key !== '$ref')) fail('Referenced path items with sibling fields are unsupported.');
    if (mutable && item !== raw) {
      cloneSize += JSON.stringify(item).length;
      if (cloneSize > 262144) fail('Expanded path items exceed the output budget.');
      item = map[path] = structuredClone(item);
    }
    for (const method of methods) if (Object.hasOwn(item, method)) {
      const op = record(item[method], 'Operation');
      rows.push({ path, item, op, method, route: method.toUpperCase() + ' ' + path });
      if (rows.length > 256) fail('Use at most 256 operations per document.');
    }
  }
  return rows;
}
export function parameters(doc, row) {
  const combined = new Map();
  for (const source of [row.item, row.op]) {
    for (const raw of list(source.parameters, 'Parameters')) {
      const value = resolve(doc, raw);
      if (typeof value.name !== 'string' || typeof value.in !== 'string') fail('Each parameter needs a name and location.');
      combined.set(JSON.stringify([value.in, value.name]), { raw, value });
    }
  }
  return [...combined.values()];
}
export function responses(doc, row) {
  return entries(row.op.responses, 'Responses').filter(([status]) => !status.startsWith('x-'))
    .map(([status, response]) => [status, resolve(doc, response)]);
}
export function walk(value, visit, pointer = '#') {
  visit(value, pointer);
  if (object(value) || Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) walk(child, visit, pointer + '/' + token(key));
  }
}
export function references(root) {
  const refs = [];
  walk(root, (value, pointer) => {
    if (object(value) && typeof value.$ref === 'string') refs.push({ pointer, ref: value.$ref });
  });
  return refs;
}
export function components(doc) {
  return entries(doc.components).filter(([group]) => !group.startsWith('x-'))
    .flatMap(([group, values]) => entries(values).map(([key, value]) =>
      ({ id: '#/components/' + token(group) + '/' + token(key), value })));
}
