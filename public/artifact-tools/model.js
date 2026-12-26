export const limits = Object.freeze({ source: 32768, parameter: 4096, output: 262144 });
const encoder = new TextEncoder();

/** @param {string} message @returns {never} */
export function fail(message) {
  throw new Error(message);
}

/**
 * @param {string} id
 * @param {string} title
 * @param {string} description
 * @param {string} example
 * @param {(source: string, parameter: string) => unknown} run
 * @param {{format?: string, parameter?: {label: string, example: string}, sourceLimit?: number}} options
 */
export function tool(id, title, description, example, run, options = {}) {
  return { id, title, description, example, format: 'json', ...options, run };
}

/** @param {string} source */
export function parseJson(source) {
  let value;
  try { value = JSON.parse(source.replace(/^\uFEFF/, '')); }
  catch (error) { fail('Invalid JSON. ' + error.message); }
  const visit = (item, depth) => {
    if (depth > 64) fail('JSON nesting exceeds 64 levels.');
    if (typeof item === 'number' && (!Number.isFinite(item) || (Number.isInteger(item) && !Number.isSafeInteger(item)))) {
      fail('JSON numbers must be finite. Represent large integer identifiers as strings.');
    }
    if (item && typeof item === 'object') {
      for (const child of Object.values(item)) visit(child, depth + 1);
    }
  };
  visit(value, 0);
  return value;
}

function checkSize(value, max, name) {
  if (typeof value !== 'string') fail(name + ' must be text.');
  if (value.length > max || encoder.encode(value).length > max) fail(name + ' exceeds ' + (max / 1024) + ' KiB.');
}

// Bound expansions such as a join that includes the same object in many rows.
// Check a lower bound during serialization, then measure the exact UTF-8 output.
function formatJson(result) {
  let size = 0;
  const parents = [];
  return JSON.stringify(result, function (key, value) {
    while (parents.length && parents.at(-1) !== this) parents.pop();
    if (value === undefined) return value;
    if (parents.length) {
      size += 1 + 2 * parents.length;
      if (!Array.isArray(this)) size += key.length + 4;
    }
    size += typeof value === 'string' ? value.length + 2 : 1;
    if (size > limits.output) fail('Output exceeds 256 KiB.');
    if (value && typeof value === 'object') parents.push(value);
    return value;
  }, 2);
}

/** @param {string} source @param {string} [parameter] @param {number} [sourceLimit] */
export function checkInputs(source, parameter = '', sourceLimit = limits.source) {
  checkSize(source, sourceLimit, 'Input');
  checkSize(parameter, limits.parameter, 'Parameter');
}

/** @param {ReturnType<typeof tool>} definition @param {string} source */
export function execute(definition, source, parameter = '') {
  checkInputs(source, parameter, definition.sourceLimit);
  if (!definition.parameter && parameter) fail('This tool does not take a parameter.');
  const result = definition.run(source, parameter);
  const output = definition.format === 'json' ? formatJson(result) : result;
  checkSize(output, limits.output, 'Output');
  return output;
}
