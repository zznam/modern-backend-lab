import { tool, fail, parseJson } from './model.js';
import { boundedTransform, entries, list, object, record, token } from './openapi-reader.js';

const sample = JSON.stringify({
  type: 'object', required: ['id', 'status'], properties: {
    id: { type: 'integer', readOnly: true },
    status: { type: 'string', enum: ['draft', 'live'], default: 'draft', description: 'Publishing state' },
    comment: { type: 'string', nullable: true, writeOnly: true },
  },
}, null, 2);
const schemaMaps = ['$defs', 'definitions', 'properties', 'patternProperties', 'dependentSchemas'];
const schemaLists = ['allOf', 'anyOf', 'oneOf', 'prefixItems'];
const schemaSingles = ['items', 'additionalProperties', 'unevaluatedProperties', 'unevaluatedItems', 'contains',
  'propertyNames', 'if', 'then', 'else', 'not', 'additionalItems', 'contentSchema'];

function schemas(value, visit, path = '#') {
  if (typeof value === 'boolean') return;
  record(value, 'Schema');
  visit(value, path);
  for (const key of schemaMaps) for (const [name, child] of entries(value[key], key)) schemas(child, visit, path + '/' + key + '/' + token(name));
  for (const key of schemaLists) for (const [i, child] of list(value[key], key).entries()) schemas(child, visit, path + '/' + key + '/' + i);
  for (const key of schemaSingles) if (Object.hasOwn(value, key)) {
    if (key === 'items' && Array.isArray(value.items)) fail('Tuple schemas must use prefixItems.');
    schemas(value[key], visit, path + '/' + key);
  }
}
function withSchema(id, title, description, run, options = {}) {
  return tool('schema-' + id, title, description, sample, (source, p) => boundedTransform(() => run(record(parseJson(source), 'Root schema'), p)), options);
}

function infer(value) {
  if (value === null) return { type: 'null' };
  if (Array.isArray(value)) {
    const variants = new Map(value.map(v => {
      const shape = infer(v);
      return [JSON.stringify(shape), shape];
    }));
    return { type: 'array', items: variants.size > 1 ? { anyOf: [...variants.values()] } : [...variants.values()][0] ?? {} };
  }
  if (object(value)) {
    const keys = Object.keys(value).sort();
    const properties = Object.fromEntries(keys.map(key => [key, infer(value[key])]));
    return keys.length ? { type: 'object', properties, required: keys } : { type: 'object', properties };
  }
  return { type: Number.isInteger(value) ? 'integer' : typeof value };
}

function typeExpression(s, budget = { remaining: 10000 }) {
  if (--budget.remaining < 0) fail('Expanded type is too large.');
  if (s === true) return 'unknown';
  if (s === false) return 'never';
  record(s, 'Schema');
  if (['$ref', 'oneOf', 'allOf', 'anyOf', 'not', 'if', 'prefixItems', 'patternProperties', 'dependentSchemas'].some(k => Object.hasOwn(s, k))) {
    fail('Use an inline schema with primitive, literal, object, and homogeneous array types.');
  }
  if (Array.isArray(s.enum)) {
    if (!s.enum.length || s.enum.some(v => typeof v === 'object' && v !== null)) fail('Use a nonempty scalar enum.');
    return s.enum.map(v => JSON.stringify(v)).join(' | ');
  }
  if (Object.hasOwn(s, 'const')) {
    if (s.const !== null && typeof s.const === 'object') fail('Use a scalar const.');
    return JSON.stringify(s.const);
  }
  if (Array.isArray(s.type)) {
    if (!s.type.length || !s.type.every(t => typeof t === 'string')) fail('Use an array of type names.');
    return [...new Set(s.type)].map(type => typeExpression({ ...s, type }, budget)).join(' | ');
  }
  let result;
  switch (s.type) {
    case 'integer': case 'number': result = 'number'; break;
    case 'string': case 'boolean': case 'null': result = s.type; break;
    case 'array': result = 'Array<' + typeExpression(s.items ?? true, budget) + '>'; break;
    case 'object': {
      const required = list(s.required, 'Required properties');
      const fields = entries(s.properties).map(([name, child]) =>
        JSON.stringify(name) + (required.includes(name) ? '' : '?') + ': ' + typeExpression(child, budget) + ';');
      for (const key of required) if (!Object.hasOwn(s.properties ?? {}, key)) fields.push(JSON.stringify(key) + ': unknown;');
      if (s.additionalProperties === true || object(s.additionalProperties)) {
        // Additional properties can differ in type from declared properties.
        if (fields.length && object(s.additionalProperties)) fail('Typed additional properties with named fields are unsupported.');
        fields.push('[key: string]: ' + typeExpression(s.additionalProperties, budget) + ';');
      }
      result = '{ ' + fields.join(' ') + ' }'; break;
    }
    case undefined: result = 'unknown'; break;
    default: fail('Unsupported schema type: ' + s.type);
  }
  return s.nullable && s.type !== 'null' ? result + ' | null' : result;
}

// Apply only object-property and homogeneous-array keywords along the instance's actual shape.
function inspectInstance(schema, instance, filling) {
  const missing = [];
  let remaining = 20000, addedBytes = 0;
  function inspect(s, value, path) {
    if (--remaining < 0) fail('Schema traversal is too large.');
    if (typeof s === 'boolean') return;
    record(s, 'Schema');
    if (['$ref', 'allOf', 'oneOf', 'anyOf', 'if', 'dependentSchemas', 'patternProperties', 'prefixItems'].some(k => Object.hasOwn(s, k))) {
      fail('Use inline properties and homogeneous items without references or composition.');
    }
    if (object(value)) {
      if (!filling) for (const key of list(s.required, 'Required properties')) {
        if (!Object.hasOwn(value, key)) missing.push(path + '/' + token(key));
      }
      for (const [key, child] of entries(s.properties)) {
        if (filling && !Object.hasOwn(value, key) && object(child) && Object.hasOwn(child, 'default')) {
          addedBytes += JSON.stringify(child.default).length + key.length;
          if (addedBytes > 131072) fail('Expanded defaults are too large.');
          Object.defineProperty(value, key, { value: structuredClone(child.default), enumerable: true, writable: true, configurable: true });
        }
        if (Object.hasOwn(value, key)) inspect(child, value[key], path + '/' + token(key));
      }
    }
    if (Array.isArray(value) && s.items !== undefined) value.forEach((v, i) => inspect(s.items, v, path + '/' + i));
  }
  inspect(schema, instance, '#');
  return filling ? instance : missing;
}

export const schemaTools = [
  withSchema('direction-view', 'Project request or response fields', 'Produce a schema view that removes read-only request properties or write-only response properties and updates required lists. Uses inline property annotations.',
    (schema, arg) => {
      if (!['request', 'response'].includes(arg)) fail('Choose request or response.');
      const annotation = arg === 'request' ? 'readOnly' : 'writeOnly';
      schemas(schema, s => {
        for (const [key, field] of entries(s.properties)) if (field?.[annotation] === true) {
          delete s.properties[key];
          if (Array.isArray(s.required)) s.required = s.required.filter(name => name !== key);
        }
      });
      return schema;
    }, { parameter: { label: 'Direction', example: 'request' } }),

  withSchema('field-manual', 'Build a schema field dictionary', 'Extract named fields at inline schema locations with declared types, required membership, and descriptions.', schema => {
    const fields = [];
    schemas(schema, (s, path) => {
      const required = list(s.required, 'Required properties');
      for (const [key, child] of entries(s.properties)) fields.push({ pointer: path + '/properties/' + token(key), name: key,
        type: child?.type ?? child?.$ref ?? null, required: required.includes(key), description: child?.description ?? '' });
    });
    return fields;
  }),

  withSchema('enum-catalog', 'Export enum vocabularies', 'Extract allowed literal values and their schema locations for documentation or selection menus.', schema => {
    const out = [];
    schemas(schema, (s, pointer) => { if (Array.isArray(s.enum)) out.push({ pointer, values: s.enum }); });
    return out;
  }),

  withSchema('fill-defaults', 'Apply missing property defaults', 'Fill absent keys in a JSON instance using explicit inline schema defaults. Existing values, including null, are preserved.',
    (schema, arg) => inspectInstance(schema, parseJson(arg), true), { parameter: { label: 'Instance (JSON)', example: '{"id":4}' } }),

  withSchema('close-objects', 'Close open object shapes', 'Set additionalProperties to false on explicitly object-typed schemas without an existing additionalProperties rule. Use self-contained object definitions.',
    schema => {
      schemas(schema, s => {
        if (s.type === 'object' && !Object.hasOwn(s, 'additionalProperties')) s.additionalProperties = false;
      });
      return schema;
    }),

  tool('schema-infer', 'Infer a schema from a payload', 'Draft a structural schema for one example payload. Present keys become required, and heterogeneous arrays retain distinct observed shapes.',
    '{"items":[{"id":1},{"id":2,"tag":"new"}]}', source => infer(parseJson(source))),

  withSchema('typescript', 'Generate a TypeScript shape', 'Emit a type alias for inline primitive types, named object fields, homogeneous arrays, and scalar enums. Validation constraints remain in the source schema.',
    schema => 'export type Payload = ' + typeExpression(schema) + ';', { format: 'text' }),

  withSchema('required-check', 'Check required fields in a payload', 'Report absent required keys as instance pointers throughout existing objects and arrays. Checks inline required declarations only.',
    (schema, arg) => inspectInstance(schema, parseJson(arg), false), { parameter: { label: 'Instance (JSON)', example: '{"status":"live"}' } }),

  withSchema('nullable-upgrade', 'Translate typed nullable fields', 'Convert OpenAPI 3.0 nullable annotations on explicitly typed inline schemas into JSON Schema type unions, preserving enum restrictions.',
    schema => {
      schemas(schema, s => {
        if (!Object.hasOwn(s, 'nullable')) return;
        if (s.nullable !== true && s.nullable !== false) fail('Nullable must be a boolean.');
        if (s.nullable === true && typeof s.type !== 'string') fail('A nullable schema needs a single explicit type.');
        if (s.nullable === true && s.type !== 'null') s.type = [s.type, 'null'];
        delete s.nullable;
      });
      return schema;
    }),
];
