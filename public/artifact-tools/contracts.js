import { tool, fail, parseJson } from './model.js';
import { atRef, boundedTransform, components, entries, list, object, parameters, paths, readSpec, record, references, resolve, responses, walk } from './openapi-reader.js';
import { schemaTools } from './schema-tools.js';

const schema = { type: 'object', properties: { id: { type: 'integer' } } };
const example = JSON.stringify({
  openapi: '3.1.0', info: { title: 'Catalog', version: '1.0' },
  servers: [{ url: 'https://{region}.example.org', variables: { region: { default: 'west' } } }],
  paths: {
    '/items/{id}': {
      parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'integer' } }],
      get: { summary: 'Read one item', operationId: 'readItem', tags: ['Items'], responses: {
        200: { description: 'Item', headers: { ETag: { schema: { type: 'string' } } }, content: {
          'application/json': { schema: { $ref: '#/components/schemas/Item' }, example: { id: 7 } },
        } },
      } },
    },
    '/items': { post: { summary: 'Create an item', tags: ['Items'], requestBody: { content: { 'application/json': { schema, example: { id: 8 } } } },
      responses: { 201: { description: 'Created', links: { item: { operationId: 'readItem' } } } } } },
  }, components: { schemas: { Item: schema, OldItem: { ...schema, deprecated: true } } },
}, null, 2);

const sampleDoc = JSON.parse(example);
const callbackSample = structuredClone(sampleDoc);
callbackSample.paths['/items'].post.callbacks = { delivered: { '{$request.body#/callback}': {
  post: { summary: 'Acknowledge delivery', responses: { 204: { description: 'Recorded' } } },
} } };
const webhookSample = { ...sampleDoc, webhooks: { published: { post: sampleDoc.paths['/items'].post } } };
const collisionSample = { ...sampleDoc, paths: { ...sampleDoc.paths, '/items/{code}': { get: { responses: { 204: { description: 'Found' } } } } } };
const examples = { callbacks: callbackSample, 'webhook-inbox': webhookSample, 'path-collisions': collisionSample, 'path-bindings': collisionSample };
function api(id, title, description, run, options = {}) {
  return tool('api-' + id, title, description, Object.hasOwn(examples, id) ? JSON.stringify(examples[id], null, 2) : example,
    (source, arg) => boundedTransform(() => run(readSpec(source), arg)), options);
}
function selected(rows, route) {
  return rows.find(row => row.route === route) ?? fail('Enter an operation as METHOD /path, using its exact template.');
}
function md(value) {
  return String(value).replaceAll('\\', '\\\\').replaceAll('|', '\\|').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/[\r\n]+/g, ' ');
}
function effectiveTags(op) {
  const tags = list(op.tags, 'Tags');
  if (!tags.every(t => typeof t === 'string')) fail('Operation tag names must be strings.');
  return tags;
}
function schemaType(s) {
  return s?.type ?? s?.$ref ?? (s?.oneOf ? 'oneOf' : s?.anyOf ? 'anyOf' : s?.allOf ? 'allOf' : null);
}
function referencedOwner(ref) {
  if (!ref.startsWith('#/components/')) return null;
  try { return decodeURIComponent(ref).split('/').slice(0, 4).join('/'); } catch { return null; }
}
function contentRows(doc, row) {
  const rows = [];
  if (row.op.requestBody) rows.push(['request', resolve(doc, row.op.requestBody).content]);
  for (const [status, response] of responses(doc, row)) rows.push([status, response.content]);
  return rows;
}

export const contractsTools = [
  api('endpoint-manual', 'Endpoint reference sheet', 'Publish a Markdown table of HTTP routes, summaries, and operation IDs.', doc => {
    const rows = paths(doc).map(({ route, op }) => '| ' + [route, op.summary ?? '', op.operationId ?? ''].map(md).join(' | ') + ' |');
    return ['| Route | Summary | Operation ID |', '| --- | --- | --- |', ...rows].join('\n');
  }, { format: 'markdown' }),

  api('extract-operation', 'Extract an operation contract', 'Create a one-operation path document retaining path metadata, root settings, and reusable components. Webhooks are omitted.', (doc, arg) => {
    const row = selected(paths(doc), arg);
    const { paths: ignoredPaths, webhooks: ignoredWebhooks, ...root } = doc;
    const keep = ['summary', 'description', 'servers', 'parameters', row.method];
    const item = Object.fromEntries(entries(row.item).filter(([key]) => keep.includes(key) || key.startsWith('x-')));
    return { ...root, paths: { [row.path]: item } };
  }, { parameter: { label: 'Operation', example: 'GET /items/{id}' } }),

  api('assign-operation-ids', 'Assign missing operation IDs', 'Fill unnamed path operations with unique method-and-path identifiers, reserving existing IDs throughout the document.', doc => {
    const rows = paths(doc, doc.paths, true);
    const used = new Set();
    walk(doc, value => { if (object(value) && typeof value.operationId === 'string') used.add(value.operationId); });
    for (const { op, method, path } of rows) if (!op.operationId) {
      const stem = method + (path.match(/[a-z0-9]+/gi) ?? []).map(word => word[0].toUpperCase() + word.slice(1)).join('');
      let id = stem;
      for (let i = 2; used.has(id); i++) id = stem + i;
      op.operationId = id; used.add(id);
    }
    return doc;
  }),

  api('sync-tags', 'Complete the tag catalog', 'Add missing root tag declarations from path operations while retaining existing tag metadata and order.', doc => {
    const tags = list(doc.tags, 'Root tags');
    const names = new Set(tags.map(tag => tag.name));
    for (const { op } of paths(doc)) for (const name of effectiveTags(op)) {
      if (!names.has(name)) { tags.push({ name }); names.add(name); }
    }
    doc.tags = tags;
    return doc;
  }),

  api('operation-id-review', 'Review operation identifiers', 'List unnamed path operations and group all routes sharing a duplicate operation ID.', doc => {
    const missing = [], ids = new Map();
    for (const { op, route } of paths(doc)) {
      if (!op.operationId) missing.push(route);
      else {
        if (!ids.has(op.operationId)) ids.set(op.operationId, []);
        ids.get(op.operationId).push(route);
      }
    }
    return { missing, duplicates: Object.fromEntries([...ids].filter(([, routes]) => routes.length > 1)) };
  }),

  api('path-bindings', 'Check path template bindings', 'Detect missing, extra, and optional path parameters after applying operation overrides.', doc => paths(doc).flatMap(row => {
    const placeholders = new Set([...row.path.matchAll(/\{([^{}]+)\}/g)].map(match => match[1]));
    const bound = parameters(doc, row).map(p => p.value).filter(p => p.in === 'path');
    const issues = [...placeholders].filter(name => !bound.some(p => p.name === name)).map(name => ({ name, issue: 'missing declaration' }));
    for (const p of bound) {
      if (!placeholders.has(p.name)) issues.push({ name: p.name, issue: 'absent from path' });
      if (p.required !== true) issues.push({ name: p.name, issue: 'must be required' });
    }
    return issues.map(issue => ({ route: row.route, ...issue }));
  })),

  api('effective-parameters', 'Build a parameter worksheet', 'List inherited and overridden parameters per operation with location, required status, and declared schema type.', doc =>
    paths(doc).flatMap(row => parameters(doc, row).map(({ value: p }) => ({
      route: row.route, name: p.name, in: p.in, required: p.required === true, type: schemaType(p.schema),
    })))),

  api('response-matrix', 'Response status matrix', 'Group the operations documenting each response code, range, or default case.', doc => {
    const codes = new Map();
    for (const row of paths(doc)) for (const [code, r] of responses(doc, row)) {
      if (!codes.has(code)) codes.set(code, []);
      codes.get(code).push({ route: row.route, description: r.description ?? '' });
    }
    return Object.fromEntries(codes);
  }),

  api('media-negotiation', 'Media negotiation map', 'List accepted request media and produced media by status for each path operation.', doc => paths(doc).map(row => {
    const content = contentRows(doc, row);
    return { route: row.route, accepts: entries(content.find(([side]) => side === 'request')?.[1]).map(([name]) => name),
      produces: Object.fromEntries(content.filter(([side]) => side !== 'request').map(([status, types]) => [status, entries(types).map(([name]) => name)])) };
  })),

  api('response-headers', 'Response header reference', 'Extract response header names, descriptions, and schema types from local declarations.', doc =>
    paths(doc).flatMap(row => responses(doc, row).flatMap(([status, r]) => entries(r.headers).map(([header, raw]) => {
      const spec = resolve(doc, raw);
      return { route: row.route, status, header, description: spec.description ?? '', type: schemaType(spec.schema) };
    })))),

  api('examples', 'Export documented payload examples', 'Extract inline and named examples from request and response media. External value URLs stay as references.', doc => {
    const found = [];
    for (const row of paths(doc)) for (const [side, media] of contentRows(doc, row)) for (const [type, item] of entries(media)) {
      const context = { route: row.route, side, mediaType: type };
      if (Object.hasOwn(item, 'example')) found.push({ ...context, value: item.example });
      for (const [name, raw] of entries(item.examples)) {
        const sample = resolve(doc, raw);
        if (Object.hasOwn(sample, 'value')) found.push({ ...context, name, value: sample.value });
        else if (sample.externalValue) found.push({ ...context, name, externalValue: sample.externalValue });
      }
    }
    return found;
  }),

  api('response-links', 'Response navigation graph', 'Map response links from source operations to operation IDs or reference targets, retaining parameter expressions.', doc =>
    paths(doc).flatMap(row => responses(doc, row).flatMap(([status, r]) => entries(r.links).map(([name, raw]) => {
      const link = resolve(doc, raw);
      return { from: row.route, status, link: name, target: link.operationId ?? link.operationRef ?? null, parameters: link.parameters ?? {} };
    })))),

  api('server-expansion', 'Expand server defaults', 'Resolve server variable defaults for each route using operation, path, then document precedence.', doc =>
    paths(doc).map(({ op, item, route }) => {
      const servers = list(op.servers ?? item.servers ?? doc.servers, 'Servers');
      return { route, servers: (servers.length ? servers : [{ url: '/' }]).map(server => {
        if (typeof server.url !== 'string') fail('Every server needs a URL template.');
        return server.url.replace(/\{([^{}]+)\}/g, (_, key) => {
          const v = Object.hasOwn(server.variables ?? {}, key) ? server.variables[key]?.default : undefined;
          if (typeof v !== 'string') fail('Missing server variable default for ' + key);
          return v;
        });
      }) };
    })),

  api('auth-requirements', 'Document authentication alternatives', 'Resolve each operation’s declared authentication alternatives and scopes, including anonymous alternatives.', doc =>
    paths(doc).map(({ route, op }) => {
      const alternatives = list(op.security ?? doc.security, 'Security requirements').map(alt =>
        entries(alt).map(([scheme, scopes]) => ({ scheme, scopes: list(scopes, 'Scopes') })));
      return { route, anonymousAllowed: !alternatives.length || alternatives.some(a => !a.length), alternatives };
    })),

  api('callbacks', 'Callback delivery catalog', 'Describe callback methods and delivery URL expressions declared by path operations.', doc =>
    paths(doc).flatMap(row => entries(row.op.callbacks).flatMap(([name, raw]) =>
      paths(doc, resolve(doc, raw)).map(callback => ({ origin: row.route, name, expression: callback.path,
        method: callback.method.toUpperCase(), summary: callback.op.summary ?? '' }))))),

  api('webhook-inbox', 'Webhook receiver checklist', 'Extract top-level webhook event names, methods, inbound media, and expected acknowledgments from OpenAPI 3.1.', doc =>
    paths(doc, doc.webhooks ?? {}).map(row => ({ event: row.path, method: row.method.toUpperCase(),
      media: row.op.requestBody ? entries(resolve(doc, row.op.requestBody).content).map(([name]) => name) : [],
      acknowledgments: responses(doc, row).map(([code]) => code) }))),

  api('deprecation-register', 'Build a deprecation register', 'Collect deprecated operations, effective parameters, and reusable top-level schemas for migration review.', doc => {
    const found = [];
    for (const row of paths(doc)) {
      if (row.op.deprecated === true) found.push({ kind: 'operation', route: row.route });
      for (const { value: p } of parameters(doc, row)) if (p.deprecated === true) found.push({ kind: 'parameter', route: row.route, name: p.name, in: p.in });
    }
    for (const [name, s] of entries(doc.components?.schemas)) if (s?.deprecated === true) found.push({ kind: 'schema', name });
    return found;
  }),

  api('route-diff', 'Compare API revisions', 'Compare two route surfaces for additions, removals, new required parameters on existing routes, and removed response cases.', (doc, arg) => {
    const next = readSpec(arg);
    const before = new Map(paths(doc).map(row => [row.route, row]));
    const after = new Map(paths(next).map(row => [row.route, row]));
    const changes = [];
    for (const [route, old] of before) {
      const current = after.get(route);
      if (!current) { changes.push({ route, change: 'removed route' }); continue; }
      const required = new Set(parameters(doc, old).map(x => x.value).filter(p => p.required).map(p => JSON.stringify([p.in, p.name])));
      for (const { value: p } of parameters(next, current)) {
        if (p.required && !required.has(JSON.stringify([p.in, p.name]))) changes.push({ route, change: 'new required parameter', name: p.name, in: p.in });
      }
      const codes = new Set(responses(next, current).map(([code]) => code));
      for (const [code] of responses(doc, old)) if (!codes.has(code)) changes.push({ route, change: 'removed response', code });
    }
    for (const route of after.keys()) if (!before.has(route)) changes.push({ route, change: 'added route' });
    return changes;
  }, { parameter: { label: 'New OpenAPI document (JSON)', example: '{"openapi":"3.1.0","info":{"title":"Catalog","version":"2"},"paths":{}}' } }),

  api('reference-audit', 'Audit JSON Pointer references', 'Classify literal $ref fields throughout the document as local pointers, unresolved pointers, or external/anchor references.', doc =>
    references(doc).map(({ pointer, ref }) => ({ pointer, ref, status: !ref.startsWith('#/') && ref !== '#' ? 'external or anchor' :
      atRef(doc, ref) === undefined ? 'unresolved' : 'resolved' }))),

  api('component-dependencies', 'Component dependency graph', 'Map direct literal $ref edges between reusable components, retaining self-references.', doc => components(doc).map(({ id, value }) =>
    ({ component: id, dependencies: [...new Set(references(value).map(({ ref }) => referencedOwner(ref)).filter(Boolean))] }))),

  api('extract-component', 'Extract a reusable definition', 'Copy a single reusable component by local JSON Pointer, preserving reference strings and nested schema details.', (doc, arg) => {
    const match = components(doc).find(c => c.id === arg);
    if (!match) fail('Choose a component pointer such as #/components/schemas/Item.');
    return match.value;
  }, { parameter: { label: 'Component pointer', example: '#/components/schemas/Item' } }),

  api('reference-reachability', 'Trace component reachability', 'Find components reachable through literal $ref chains starting outside components. Implicit names such as security scheme names are excluded.', doc => {
    const { components: ignored, ...roots } = doc;
    const nodes = new Map(components(doc).map(c => [c.id, c.value]));
    const seen = new Set();
    const todo = references(roots).map(r => referencedOwner(r.ref));
    while (todo.length) {
      const id = todo.pop();
      if (!nodes.has(id) || seen.has(id)) continue;
      seen.add(id);
      todo.push(...references(nodes.get(id)).map(r => referencedOwner(r.ref)));
    }
    return { reachedByRef: [...seen].sort(), outsideRefGraph: [...nodes.keys()].filter(id => !seen.has(id)).sort() };
  }),

  api('promote-body', 'Promote an inline request body', 'Lift an inline request body into components.requestBodies and replace the operation body with its local reference.', (doc, arg) => {
    const row = selected(paths(doc, doc.paths, true), arg);
    const body = row.op.requestBody;
    if (!object(body) || Object.hasOwn(body, '$ref')) fail('Select an operation with an inline request body.');
    const map = (doc.components ??= {}).requestBodies ??= {};
    record(map, 'Request body components');
    const stem = (row.op.operationId || row.route).replace(/[^A-Za-z0-9._-]/g, '_') + 'Body';
    let name = stem;
    for (let i = 2; Object.hasOwn(map, name); i++) name = stem + i;
    map[name] = body; row.op.requestBody = { $ref: '#/components/requestBodies/' + name };
    return doc;
  }, { parameter: { label: 'Operation', example: 'POST /items' } }),

  api('path-collisions', 'Find identical path templates', 'Group path keys differing only in template variable names so ambiguous declarations can be consolidated.', doc => {
    const groups = new Map();
    for (const [path] of entries(doc.paths)) if (path.startsWith('/')) {
      const shape = path.replace(/\{[^{}]+\}/g, '{}');
      if (!groups.has(shape)) groups.set(shape, []);
      groups.get(shape).push(path);
    }
    return Object.fromEntries([...groups].filter(([, values]) => values.length > 1));
  }),

  api('add-response', 'Add a documented response', 'Insert a new response status and description on one operation, protecting previously declared response cases.', (doc, arg) => {
    const config = record(parseJson(arg), 'Response settings');
    if (typeof config.status !== 'string' || !/^(?:[1-5](?:\d\d|XX)|default)$/.test(config.status)) fail('Choose a valid status string.');
    if (typeof config.description !== 'string' || !config.description.trim()) fail('Supply a response description.');
    const { op } = selected(paths(doc, doc.paths, true), config.operation);
    const map = record(op.responses ??= {}, 'Responses');
    if (Object.hasOwn(map, config.status)) fail('That response case already exists.');
    map[config.status] = { description: config.description };
    return doc;
  }, { parameter: { label: 'Response settings (JSON)', example: '{"operation":"GET /items/{id}","status":"404","description":"Item missing"}' } }),

  api('localize-parameters', 'Localize inherited parameters', 'Move path-level parameters onto each declared operation, preserving operation overrides and reusable parameter references.', doc => {
    const rows = paths(doc, doc.paths, true);
    for (const row of rows) if (Object.hasOwn(row.item, 'parameters')) row.op.parameters = parameters(doc, row).map(p => p.raw);
    for (const row of rows) delete row.item.parameters;
    return doc;
  }),

  ...schemaTools,
];
