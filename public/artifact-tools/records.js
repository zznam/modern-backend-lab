import { tool, fail, parseJson } from './model.js';
import {
  array, object, records, names, isObject, setOwn, equal, segments, escapeKey, resolve,
  applyPatch, csvRows, csvIssues, table, formatDelimited, checkCells, lines, lineValue, keyOf, uniqueIndex,
} from './record-formats.js';

const json = JSON.stringify;
const sourceObject = source => object(parseJson(source));
const sourceRecords = source => records(parseJson(source));
const option = (label, example) => ({ parameter: { label, example } });
const textOptions = (format, label, example) => ({ format, ...option(label, example) });

function merge(target, patch) {
  if (!isObject(patch)) return patch;
  const out = isObject(target) ? target : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else setOwn(out, key, merge(Object.hasOwn(out, key) ? out[key] : undefined, value));
  }
  return out;
}

// Bound path expansion when a long object key prefixes thousands of descendants.
function outputList() {
  const values = [];
  let size = 0;
  return {
    values, add(value) {
      size += json(value).length + 1;
      if (size > 262144) fail('Output exceeds the toolkit size limit.');
      values.push(value);
    },
  };
}

function changes(before, after, path, out) {
  if (isObject(before) && isObject(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const child = path + '/' + escapeKey(key);
      if (!Object.hasOwn(after, key)) out.add({ path: child, kind: 'removed', before: before[key] });
      else if (!Object.hasOwn(before, key)) out.add({ path: child, kind: 'added', after: after[key] });
      else changes(before[key], after[key], child, out);
    }
  } else if (!equal(before, after)) out.add({ path, kind: 'changed', before, after });
}

function visitLeaves(value, path, out) {
  if (value === null || typeof value !== 'object' || !Object.keys(value).length) { out.add({ path, value }); return; }
  for (const [key, v] of Object.entries(value)) visitLeaves(v, path + '/' + escapeKey(key), out);
}

function rewriteObjects(value, fn) {
  if (Array.isArray(value)) value.forEach(v => rewriteObjects(v, fn));
  else if (isObject(value)) {
    for (const key of Object.keys(value)) if (fn(value, key)) rewriteObjects(value[key], fn);
  }
  return value;
}

function defaults(value, fallback) {
  for (const [key, v] of Object.entries(fallback)) {
    if (!Object.hasOwn(value, key)) setOwn(value, key, v);
    else if (isObject(value[key]) && isObject(v)) defaults(value[key], v);
  }
  return value;
}

const config = '{"service":{"name":"mail","ports":[80,443]},"region":"east"}';
const csv = 'id,city\r\n1,Paris\r\n2,"Rome, Italy"';
const rows = '[{"id":1,"region":"east"},{"id":2,"region":"west"}]';
const stream = '{"id":1,"ok":true}\n{"id":2,"ok":false}\n{"id":3,"ok":true}';
const pair = '{"left":[{"id":1,"tier":"basic"},{"id":2,"tier":"pro"}],"right":[{"id":2,"tier":"basic"},{"id":3,"tier":"pro"}]}';

const structural = [
  tool('json-pointer-read', 'Read a JSON Pointer', 'Extract the value addressed by an RFC 6901 pointer. An empty pointer selects the document.', config,
    (s, p) => resolve(parseJson(s), segments(p)), option('JSON Pointer', '/service/name')),
  tool('json-merge-patch', 'Apply a JSON Merge Patch', 'Merge object members, remove keys with null, and replace arrays or scalar values as a whole.', config,
    (s, p) => merge(parseJson(s), parseJson(p)), option('Merge patch (JSON)', '{"region":null,"service":{"timeout":5}}')),
  tool('json-change-report', 'Compare JSON documents', 'List additions, removals and changed values by pointer. Arrays are compared as complete values.', config,
    (s, p) => { const out = outputList(); changes(parseJson(s), parseJson(p), '', out); return out.values; },
    option('After document (JSON)', '{"service":{"name":"mail","ports":[443]},"region":"west"}')),
  tool('json-leaf-inventory', 'List JSON leaves', 'Flatten scalar values and empty containers into pointer/value pairs, preserving their original types.', config,
    s => { const out = outputList(); visitLeaves(parseJson(s), '', out); return out.values; }),
  tool('json-project-pointers', 'Project named fields', 'Build an object from named JSON Pointers into the input. Every pointer must resolve.', config,
    (s, p) => {
      const value = parseJson(s), out = {};
      const budget = outputList();
      for (const [key, path] of Object.entries(object(parseJson(p), 'Projection'))) {
        const selected = resolve(value, segments(path));
        budget.add([key, selected]);
        setOwn(out, key, selected);
      }
      return out;
    }, option('Output name to pointer (JSON)', '{"name":"/service/name","firstPort":"/service/ports/0"}')),
  tool('json-dependency-order', 'Order a dependency manifest', 'Return manifest IDs in dependency-first order. Each node supplies a unique string id and a dependsOn array.',
    '[{"id":"api","dependsOn":["db"]},{"id":"db","dependsOn":[]}]', s => {
      const nodes = sourceRecords(s), remaining = new Map(), dependents = new Map();
      for (const row of nodes) {
        if (typeof row.id !== 'string' || remaining.has(row.id)) fail('Manifest IDs must be unique strings.');
        if (!Array.isArray(row.dependsOn) || row.dependsOn.some(v => typeof v !== 'string') || new Set(row.dependsOn).size !== row.dependsOn.length) {
          fail('dependsOn must be an array of distinct string IDs.');
        }
        remaining.set(row.id, row.dependsOn.length);
        dependents.set(row.id, []);
      }
      for (const row of nodes) for (const id of row.dependsOn) {
        if (!dependents.has(id)) fail(`Unknown dependency "${id}".`);
        dependents.get(id).push(row.id);
      }
      const ordered = nodes.filter(row => !row.dependsOn.length).map(row => row.id);
      for (let i = 0; i < ordered.length; i++) for (const next of dependents.get(ordered[i])) {
        remaining.set(next, remaining.get(next) - 1);
        if (!remaining.get(next)) ordered.push(next);
      }
      if (ordered.length !== nodes.length) fail('The dependency manifest contains a cycle.');
      return ordered;
    }),
  tool('json-reverse-map', 'Reverse a string mapping', 'Index each distinct string value by the original keys that map to it, retaining many-to-one mappings.',
    '{"reader":"team-a","writer":"team-a","ops":"team-b"}', s => {
      const groups = new Map();
      for (const [key, value] of Object.entries(sourceObject(s))) {
        if (typeof value !== 'string') fail('Each mapping value must be a string.');
        if (!groups.has(value)) groups.set(value, []);
        groups.get(value).push(key);
      }
      return Object.fromEntries(groups);
    }),
  tool('json-apply-edits', 'Apply JSON Patch edits', 'Apply an ordered list of add, remove, replace, and test operations using JSON Pointer paths.', config,
    (s, p) => applyPatch(parseJson(s), parseJson(p)), option('Patch operations (JSON)', '[{"op":"add","path":"/service/ports/-","value":8080}]')),
  tool('json-omit-null-members', 'Omit null object members', 'Remove null-valued object properties recursively while keeping array positions and other falsy values.',
    '{"account":{"nickname":null,"active":false},"tags":[null,"vip"]}', s => rewriteObjects(parseJson(s), (obj, key) => {
      if (obj[key] !== null) return true;
      delete obj[key]; return false;
    })),
  tool('json-fill-defaults', 'Fill missing configuration', 'Apply nested object defaults while retaining explicit nulls, arrays, and all existing values.', config,
    (s, p) => defaults(sourceObject(s), object(parseJson(p), 'Defaults')), option('Default object (JSON)', '{"service":{"timeout":30},"region":"west"}')),
];

const tabular = [
  tool('csv-to-records', 'Read CSV as JSON records', 'Decode a rectangular headered CSV into string-valued objects, preserving quoted newlines and delimiters.', csv, s => {
    const [head, ...body] = table(s);
    const out = outputList();
    for (const row of body) out.add(Object.fromEntries(head.map((key, i) => [key, row[i]])));
    return out.values;
  }),
  tool('records-to-csv', 'Write records as CSV', 'Write a rectangular array of objects with the same scalar, non-null fields. Numbers and booleans become text.', rows, s => {
    const docs = sourceRecords(s);
    if (!docs.length) fail('Provide at least one record to define the CSV header.');
    const head = names(Object.keys(docs[0]), 'Header');
    if (head.some(h => !h)) fail('Empty CSV header names are unsupported.');
    const body = docs.map(doc => {
      if (Object.keys(doc).length !== head.length) fail('Record fields differ.');
      return head.map(key => {
        if (!Object.hasOwn(doc, key)) fail('Record fields differ.');
        const value = doc[key];
        if (value === null || typeof value === 'object') fail('CSV fields must be strings, numbers or booleans.');
        return value;
      });
    });
    return formatDelimited([head, ...body]);
  }, { format: 'csv' }),
  tool('csv-markdown-table', 'Render a Markdown table', 'Make a pipe table from headered CSV. Escape table delimiters and encode embedded line breaks.', csv, s => {
    const [head, ...body] = table(s);
    const cell = v => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r\n|\r|\n/g, '<br>');
    const row = r => '| ' + r.map(cell).join(' | ') + ' |';
    return [row(head), row(head.map(() => '---')), ...body.map(row)].join('\n');
  }, { format: 'markdown' }),
  tool('csv-check-layout', 'Check CSV layout', 'Report duplicate or blank header names and logical rows with the wrong number of cells.',
    'id,id,city\n1,2\n3,4,Oslo', s => csvIssues(csvRows(s))),
  tool('csv-transpose', 'Transpose a CSV matrix', 'Swap rows and columns of any rectangular CSV matrix, including its first row.', csv, s => {
    const matrix = csvRows(s);
    if (matrix.some(row => row.length !== matrix[0].length)) fail('Transpose requires a rectangular matrix.');
    return formatDelimited(matrix[0].map((_, i) => matrix.map(row => row[i])));
  }, { format: 'csv' }),
  tool('csv-to-tsv', 'Convert CSV to tab-separated text', 'Emit a tab-delimited table. Tabs, quotes, and line breaks inside a cell use CSV-style quoting.', csv,
    s => formatDelimited(table(s), '\t'), { format: 'tsv' }),
  tool('csv-select-columns', 'Select and reorder CSV columns', 'Retain the named CSV columns in the requested order. Missing names are reported.', csv, (s, p) => {
    const [head, ...body] = table(s);
    const headerIndex = new Map(head.map((key, i) => [key, i]));
    const wanted = names(parseJson(p));
    const positions = wanted.map(key => headerIndex.get(key) ?? fail(`Missing CSV column "${key}".`));
    return formatDelimited([wanted, ...body.map(row => positions.map(i => row[i]))]);
  }, textOptions('csv', 'Column order (JSON array)', '["city","id"]')),
  tool('csv-union-tables', 'Stack CSV tables by column name', 'Stack two headered CSV texts using their combined column names. Absent columns produce empty cells.',
    json({ left: 'id,city\n1,Paris', right: 'id,tier\n2,pro' }), s => {
      const { left, right } = sourceObject(s);
      const tables = [table(left), table(right)];
      const header = [...new Set(tables.flatMap(t => t[0]))];
      checkCells((tables[0].length + tables[1].length - 1) * header.length);
      const joined = [header];
      for (const [cols, ...body] of tables) {
        const index = new Map(cols.map((key, i) => [key, i]));
        for (const row of body) joined.push(header.map(key => index.has(key) ? row[index.get(key)] : ''));
      }
      return formatDelimited(joined);
    }, { format: 'csv' }),
];

const streaming = [
  tool('ndjson-collect', 'Collect NDJSON into an array', 'Parse one JSON value per nonblank line and preserve the original order.', stream,
    s => lines(s).map(lineValue)),
  tool('ndjson-emit', 'Write newline-delimited JSON', 'Emit each member of a JSON array on a separate line, including scalar or null members.', rows,
    s => array(parseJson(s)).map(v => json(v)).join('\n'), { format: 'ndjson' }),
  tool('ndjson-diagnose', 'Locate malformed NDJSON lines', 'Return physical line numbers and parse diagnostics for every invalid nonblank line.',
    '{"ok":true}\n{bad}\n\n42', s => {
      const out = outputList();
      for (const row of lines(s)) {
        try { parseJson(row.text); } catch (err) { out.add({ line: row.line, error: err.message }); }
      }
      return out.values;
    }),
  tool('ndjson-materialize-patches', 'Materialize a keyed change feed', 'Fold NDJSON events with id and patch fields into the latest document for each id, using JSON Merge Patch in input order.',
    '{"id":"cart-1","patch":{"items":2}}\n{"id":"cart-1","patch":{"paid":true}}', s => {
      const current = new Map();
      for (const line of lines(s)) {
        const event = object(lineValue(line), `Line ${line.line}`), id = keyOf(event, 'id');
        if (!Object.hasOwn(event, 'patch')) fail(`Missing patch on line ${line.line}.`);
        current.set(id, merge(current.get(id), event.patch));
      }
      return [...current].map(([id, document]) => ({ id, document }));
    }),
  tool('ndjson-bulk-batches', 'Prepare bulk request batches', 'Collect consecutive NDJSON values into bounded arrays, one batch per output line.', stream, (s, p) => {
    if (!/^[1-9][0-9]{0,3}$/.test(p) || Number(p) > 1000) fail('Batch size must be an integer between 1 and 1000.');
    const size = Number(p), values = lines(s).map(lineValue), batches = [];
    for (let i = 0; i < values.length; i += size) batches.push(json(values.slice(i, i + size)));
    return batches.join('\n');
  }, textOptions('ndjson', 'Maximum records per batch', '2')),
  tool('ndjson-field-profile', 'Inspect stream field consistency', 'Profile the observed top-level types and presence of fields across NDJSON objects.',
    '{"id":1,"tag":null}\n{"id":"2"}', s => {
      const docs = lines(s), fields = new Map();
      for (const row of docs) {
        const record = object(lineValue(row), `Line ${row.line}`);
        for (const [key, value] of Object.entries(record)) {
          if (!fields.has(key)) fields.set(key, { present: 0, types: new Set() });
          const field = fields.get(key);
          field.present++;
          field.types.add(value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);
        }
      }
      return [...fields].map(([field, info]) => ({ field, present: info.present, missing: docs.length - info.present, types: [...info.types].sort() }));
    }),
];

function readPair(s) {
  const { left, right } = sourceObject(s);
  return [records(left, 'Left'), records(right, 'Right')];
}

function sortValue(row, key) {
  if (!Object.hasOwn(row, key)) fail(`Missing sort field "${key}".`);
  const value = row[key];
  if (value !== null && !['number', 'string', 'boolean'].includes(typeof value)) fail('Sort fields must contain scalar values.');
  return value;
}

const recordOps = [
  tool('records-deduplicate', 'Deduplicate by record key', 'Keep the first row for each distinct non-null scalar key, preserving input order and key type.', rows,
    (s, p) => {
      const seen = new Set();
      return sourceRecords(s).filter(row => {
        const key = keyOf(row, p);
        if (seen.has(key)) return false;
        seen.add(key); return true;
      });
    }, option('Identity field', 'id')),
  tool('records-group', 'Group records by field', 'Bucket records by a scalar field. Group order follows the first appearance of each typed key.', rows, (s, p) => {
    const groups = new Map();
    for (const row of sourceRecords(s)) {
      const key = keyOf(row, p);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    return [...groups].map(([key, records]) => ({ key, records }));
  }, option('Grouping field', 'region')),
  tool('records-sort-keys', 'Sort by ordered fields', 'Sort ascending by the listed fields in priority order. Nulls sort first. Each field must have a consistent scalar type.', rows,
    (s, p) => {
      const keys = names(parseJson(p)), docs = sourceRecords(s), types = new Map();
      checkCells(keys.length * docs.length);
      for (const row of docs) for (const key of keys) {
        const value = sortValue(row, key);
        if (value === null) continue;
        if (types.has(key) && types.get(key) !== typeof value) fail(`Mixed types in sort field "${key}".`);
        types.set(key, typeof value);
      }
      return docs.sort((a, b) => {
        for (const key of keys) {
          if (a[key] === b[key]) continue;
          if (a[key] === null) return -1;
          if (b[key] === null) return 1;
          return a[key] < b[key] ? -1 : 1;
        }
        return 0;
      });
    }, option('Sort fields (JSON array)', '["region","id"]')),
  tool('records-left-join', 'Join keyed datasets', 'Pair each left record with its matching right record or null. Each side must have unique keys.', pair, (s, p) => {
    const [left, right] = readPair(s);
    const lhs = uniqueIndex(left, p), rhs = uniqueIndex(right, p);
    return [...lhs].map(([key, value]) => ({ left: value, right: rhs.get(key) ?? null }));
  }, option('Identity field on both sides', 'id')),
  tool('records-reconcile', 'Reconcile dataset revisions', 'Compare two snapshots by unique identity and return added, removed, and changed records.', pair, (s, p) => {
    const [left, right] = readPair(s), before = uniqueIndex(left, p), after = uniqueIndex(right, p);
    const result = { added: [], removed: [], changed: [] };
    for (const [key, row] of before) {
      if (!after.has(key)) result.removed.push(row);
      else if (!equal(row, after.get(key))) result.changed.push({ before: row, after: after.get(key) });
    }
    for (const [key, row] of after) if (!before.has(key)) result.added.push(row);
    return result;
  }, option('Identity field on both sides', 'id')),
  tool('records-duplicate-keys', 'Locate composite key collisions', 'List repeated key tuples with the one-based positions of all rows sharing each tuple.',
    '[{"day":"Mon","job":1},{"day":"Mon","job":1}]', (s, p) => {
      const fields = names(parseJson(p)), buckets = new Map(), docs = sourceRecords(s);
      checkCells(fields.length * docs.length);
      docs.forEach((row, i) => {
        const tuple = fields.map(key => keyOf(row, key)), id = json(tuple);
        if (!buckets.has(id)) buckets.set(id, { key: tuple, rows: [] });
        buckets.get(id).rows.push(i + 1);
      });
      return [...buckets.values()].filter(bucket => bucket.rows.length > 1);
    }, option('Composite key fields (JSON array)', '["day","job"]')),
  tool('records-foreign-key-check', 'Check referenced records', 'Find child rows whose non-null reference has no matching unique parent key. Missing fields are errors.',
    '{"parents":[{"id":1}],"children":[{"parent":1},{"parent":3}]}', (s, p) => {
      const { parents, children } = sourceObject(s), { parentKey, foreignKey } = object(parseJson(p), 'Field mapping');
      if (typeof parentKey !== 'string' || typeof foreignKey !== 'string') fail('Specify parentKey and foreignKey as field names.');
      const known = uniqueIndex(records(parents, 'Parents'), parentKey), missing = [];
      records(children, 'Children').forEach((row, i) => {
        if (!Object.hasOwn(row, foreignKey)) fail(`Missing reference field "${foreignKey}" at child row ${i + 1}.`);
        if (row[foreignKey] !== null && !known.has(keyOf(row, foreignKey))) missing.push({ row: i + 1, key: row[foreignKey] });
      });
      return missing;
    }, option('Field mapping (JSON)', '{"parentKey":"id","foreignKey":"parent"}')),
  tool('records-unpivot', 'Unpivot records to long form', 'Turn each field other than the identity into an {id, field, value} measurement.', '[{"id":"eu","read":4,"write":7}]',
    (s, p) => {
      const out = outputList();
      for (const row of sourceRecords(s)) {
        const id = keyOf(row, p);
        for (const [field, value] of Object.entries(row)) if (field !== p) out.add({ id, field, value });
      }
      return out.values;
    }, option('Identity field', 'id')),
  tool('records-pivot', 'Pivot measurements to records', 'Build a wide record per id from long-form {id, field, value} entries. Duplicate coordinates are rejected.',
    '[{"id":"eu","field":"read","value":4},{"id":"eu","field":"write","value":7}]', s => {
      const groups = new Map();
      for (const row of sourceRecords(s)) {
        const id = keyOf(row, 'id');
        if (typeof row.field !== 'string' || row.field === 'id' || !Object.hasOwn(row, 'value')) fail('Each measurement requires field and value; field must differ from id.');
        if (!groups.has(id)) groups.set(id, { id });
        const wide = groups.get(id);
        if (Object.hasOwn(wide, row.field)) fail(`Duplicate measurement field "${row.field}" for the same id.`);
        setOwn(wide, row.field, row.value);
      }
      return [...groups.values()];
    }),
  tool('records-rename-fields', 'Rename record fields', 'Apply a simultaneous top-level rename mapping to every record. Swaps are allowed; conflicting output names are rejected.', rows,
    (s, p) => {
      const mapping = object(parseJson(p), 'Rename mapping');
      if (Object.values(mapping).some(name => typeof name !== 'string')) fail('New field names must be strings.');
      const out = outputList();
      for (const row of sourceRecords(s)) {
        const renamed = {};
        for (const [key, value] of Object.entries(row)) {
          const name = Object.hasOwn(mapping, key) ? mapping[key] : key;
          if (Object.hasOwn(renamed, name)) fail(`Rename would overwrite "${name}".`);
          setOwn(renamed, name, value);
        }
        out.add(renamed);
      }
      return out.values;
    }, option('Old-to-new names (JSON)', '{"region":"zone"}')),
  tool('records-required-fields', 'Audit required fields', 'List missing top-level keys by one-based row number. Explicit null, zero, and false count as present.',
    '[{"id":1,"region":null},{"id":2}]', (s, p) => {
      const fields = names(parseJson(p)), docs = sourceRecords(s), out = outputList();
      checkCells(fields.length * docs.length);
      docs.forEach((row, i) => {
        const missing = fields.filter(key => !Object.hasOwn(row, key));
        if (missing.length) out.add({ row: i + 1, missing });
      });
      return out.values;
    }, option('Required names (JSON array)', '["id","region"]')),
];

export const recordsTools = [...structural, ...tabular, ...streaming, ...recordOps];
