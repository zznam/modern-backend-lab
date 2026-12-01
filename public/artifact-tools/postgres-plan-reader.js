import { fail, parseJson } from './model.js';

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function number(record, key, integer = false) {
  if (!Object.hasOwn(record, key)) return null;
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (integer && !Number.isSafeInteger(value))) {
    fail(key + ' must be a nonnegative ' + (integer ? 'safe integer.' : 'finite number.'));
  }
  return value;
}

export function text(record, key) {
  if (!Object.hasOwn(record, key)) return null;
  if (typeof record[key] !== 'string') fail(key + ' must be text.');
  return record[key];
}

export function textList(record, key) {
  if (!Object.hasOwn(record, key)) return null;
  const value = record[key];
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) fail(key + ' must be an array of strings.');
  return value;
}

export function objectField(record, key) {
  if (!Object.hasOwn(record, key)) return null;
  if (!isObject(record[key])) fail(key + ' must be an object.');
  return record[key];
}

export function objectList(record, key) {
  if (!Object.hasOwn(record, key)) return null;
  const value = record[key];
  if (!Array.isArray(value) || value.some(item => !isObject(item))) fail(key + ' must be an array of objects.');
  return value;
}

export function derived(result, label) {
  if (!Number.isFinite(result) || Math.abs(result) > Number.MAX_SAFE_INTEGER) fail(label + ' exceeds the supported numeric range.');
  return result;
}

export function product(left, right, label) {
  return left === null || right === null ? null : derived(left * right, label);
}

export function readStatements(input) {
  if (!Array.isArray(input) || !input.length || input.length > 64) fail('Provide a PostgreSQL EXPLAIN JSON array with 1–64 statements.');
  let nodeCount = 0;
  return input.map((statement, i) => {
    if (!isObject(statement) || !isObject(statement.Plan)) fail('Statement ' + (i + 1) + ' needs a Plan object.');
    const nodes = [];
    function visit(node, path, parent, depth) {
      if (++nodeCount > 2048) fail('A report supports up to 2048 plan nodes.');
      const type = text(node, 'Node Type');
      if (!type?.trim()) fail('Node Type must be nonempty at statement ' + (i + 1) + ', path ' + path + '.');
      const children = objectList(node, 'Plans') ?? [];
      nodes.push({ node, type, path, parent, depth, children, statement: i + 1 });
      children.forEach((child, index) => visit(child, path + '.' + index, path, depth + 1));
    }
    visit(statement.Plan, '0', null, 0);
    return { statement: i + 1, raw: statement, nodes };
  });
}

export const parsePlans = source => readStatements(parseJson(source));
export const at = ({ statement, path, type }) => ({ statement, path, nodeType: type });
export const nodesOf = statements => statements.flatMap(statement => statement.nodes);
export const measuredLoops = node => number(node, 'Actual Loops', true);
export const bitmapSet = type => type === 'BitmapAnd' || type === 'BitmapOr';

export function workersOf(node) {
  const details = objectList(node, 'Workers');
  if (!details) return null;
  const ids = new Set();
  return details.map(worker => {
    const id = number(worker, 'Worker Number', true);
    if (id === null || ids.has(id)) fail('Each Workers entry needs a distinct Worker Number.');
    ids.add(id);
    return { id, record: worker };
  });
}

export const participants = node => [{ id: null, record: node }, ...(workersOf(node) ?? [])];

export function loopWork(record, type) {
  const actualLoops = measuredLoops(record);
  const rowsPerLoop = bitmapSet(type) ? null : number(record, 'Actual Rows');
  const msPerLoop = number(record, 'Actual Total Time');
  return { actualLoops, rowsPerLoop, approximateTuples: product(rowsPerLoop, actualLoops, 'Row visits'),
    msPerLoop, inclusiveMs: product(msPerLoop, actualLoops, 'Cumulative time') };
}
