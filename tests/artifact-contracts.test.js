import { describe, expect, it } from 'vitest';
import { contractsTools } from '../public/artifact-tools/contracts.js';
import { execute } from '../public/artifact-tools/model.js';

const tools = new Map(contractsTools.map(t => [t.id, t]));
function run(name, source, parameter = '') {
  const definition = tools.get(name);
  const result = execute(definition, JSON.stringify(source), parameter);
  return definition.format === 'json' ? JSON.parse(result) : result;
}

const lookup = '#/components/schemas/Widget';
const key = { name: 'id', in: 'path', required: false, schema: { type: 'integer' } };
const response = { description: 'Found', headers: { Version: { schema: { type: 'integer' } } }, content: {
  'application/json': { schema: { $ref: lookup }, example: false, examples: { missing: { value: null } } },
}, links: { repeat: { operationId: 'find', parameters: { id: '$request.path.id' } } } };
const root = {
  openapi: '3.1.0', info: { title: 'Widgets', version: '2' }, tags: [{ name: 'Old', description: 'Keep' }],
  servers: [{ url: 'global.example' }], security: [{ Session: [] }],
  paths: {
    '/w/{id}': { parameters: [key],
      get: { operationId: 'find', tags: ['Widgets'], summary: 'Find | inspect', deprecated: true,
        servers: [{ url: '/{v}', variables: { v: { default: 'v1' } } }], security: [],
        parameters: [{ $ref: '#/components/parameters/Id' }], responses: { 200: { $ref: '#/components/responses/Found' } } },
      post: { requestBody: { content: { 'text/plain': {} } }, responses: { 204: { description: 'Saved' } } },
    },
  },
  components: { schemas: { Widget: { properties: { next: { $ref: lookup } } }, Unused: { type: 'string' } },
    parameters: { Id: { ...key, required: true, deprecated: true } }, responses: { Found: response } },
};
const get = 'GET /w/{id}', post = 'POST /w/{id}';
const schema = { type: 'object', required: ['id', 'list'], properties: {
  id: { readOnly: true, type: 'integer' }, list: { type: 'array', items: {
    type: 'object', required: ['mark'], properties: { mark: { type: 'string', enum: ['A', 'B'], default: 'B' } },
  } }, hidden: { type: 'string', writeOnly: true },
} };

describe('OpenAPI contract publication and editing', () => {
  it('builds a route sheet and escapes table delimiters', () => {
    expect(run('api-endpoint-manual', root)).toContain('| GET /w/{id} | Find \\| inspect | find |');
  });
  it('extracts the selected operation and inherited parameters', () => {
    const result = run('api-extract-operation', root, post);
    expect(Object.keys(result.paths['/w/{id}'])).toEqual(['parameters', 'post']);
    expect(result.components).toEqual(root.components);
    expect(() => run('api-extract-operation', root, 'POST /unknown')).toThrow(/operation/);
  });
  it('avoids collisions while filling missing IDs', () => {
    const doc = structuredClone(root);
    doc.webhooks = { arrival: { put: { operationId: 'postWId' } } };
    expect(run('api-assign-operation-ids', doc).paths['/w/{id}'].post.operationId).toBe('postWId2');
  });
  it('adds undeclared tags once and retains root metadata', () => {
    expect(run('api-sync-tags', root).tags).toEqual([{ name: 'Old', description: 'Keep' }, { name: 'Widgets' }]);
  });
  it('detects missing and duplicated operation IDs', () => {
    const doc = structuredClone(root);
    doc.paths['/other'] = { get: { operationId: 'find' } };
    expect(run('api-operation-id-review', doc)).toEqual({ missing: [post], duplicates: { find: [get, 'GET /other'] } });
  });
  it('checks parameters after applying operation-level overrides', () => {
    expect(run('api-path-bindings', root)).toEqual([{ route: post, name: 'id', issue: 'must be required' }]);
    expect(run('api-effective-parameters', root)).toEqual([
      { route: get, name: 'id', in: 'path', required: true, type: 'integer' },
      { route: post, name: 'id', in: 'path', required: false, type: 'integer' },
    ]);
  });
  it('indexes resolved response codes and their descriptions', () => {
    expect(run('api-response-matrix', root)).toEqual({ 200: [{ route: get, description: 'Found' }], 204: [{ route: post, description: 'Saved' }] });
  });
  it('distinguishes bodyless operations from negotiated media', () => {
    expect(run('api-media-negotiation', root)).toEqual([
      { route: get, accepts: [], produces: { 200: ['application/json'] } }, { route: post, accepts: ['text/plain'], produces: { 204: [] } },
    ]);
  });
  it('reads headers and examples through local response references', () => {
    expect(run('api-response-headers', root)).toEqual([{ route: get, status: '200', header: 'Version', description: '', type: 'integer' }]);
    expect(run('api-examples', root)).toEqual([
      { route: get, side: '200', mediaType: 'application/json', value: false },
      { route: get, side: '200', mediaType: 'application/json', name: 'missing', value: null },
    ]);
  });
  it('documents response follow-up bindings without evaluating them', () => {
    expect(run('api-response-links', root)).toEqual([{ from: get, status: '200', link: 'repeat', target: 'find', parameters: { id: '$request.path.id' } }]);
  });
  it('respects server precedence and expands variable defaults', () => {
    expect(run('api-server-expansion', root)).toEqual([{ route: get, servers: ['/v1'] }, { route: post, servers: ['global.example'] }]);
  });
  it('records anonymous overrides and inherited authentication alternatives', () => {
    expect(run('api-auth-requirements', root)).toEqual([
      { route: get, anonymousAllowed: true, alternatives: [] }, { route: post, anonymousAllowed: false, alternatives: [[{ scheme: 'Session', scopes: [] }]] },
    ]);
  });
  it('maps callback and webhook contracts independently from path operations', () => {
    const doc = structuredClone(root);
    doc.paths['/w/{id}'].get.callbacks = { finished: { '{$request.body#/notice}': { put: { summary: 'Notify' } } } };
    doc.webhooks = { archive: { post: doc.paths['/w/{id}'].post } };
    expect(run('api-callbacks', doc)).toEqual([{ origin: get, name: 'finished', expression: '{$request.body#/notice}', method: 'PUT', summary: 'Notify' }]);
    expect(run('api-webhook-inbox', doc)).toEqual([{ event: 'archive', method: 'POST', media: ['text/plain'], acknowledgments: ['204'] }]);
  });
  it('collects deprecated operations and inherited parameters', () => {
    expect(run('api-deprecation-register', root)).toEqual([{ kind: 'operation', route: get }, { kind: 'parameter', route: get, name: 'id', in: 'path' }]);
  });
  it('reports removed and added routes, required fields and response removals separately', () => {
    const next = structuredClone(root);
    next.paths['/w/{id}'].get.responses = {};
    next.paths['/w/{id}'].get.parameters.push({ in: 'query', name: 'kind', required: true });
    delete next.paths['/w/{id}'].post;
    next.paths['/health'] = { get: {} };
    expect(run('api-route-diff', root, JSON.stringify(next))).toEqual([
      { route: get, change: 'new required parameter', name: 'kind', in: 'query' }, { route: get, change: 'removed response', code: '200' },
      { route: post, change: 'removed route' }, { route: 'GET /health', change: 'added route' },
    ]);
  });
  it('classifies local, external and unresolved literal refs, including escaped names', () => {
    const doc = { openapi: '3.0.4', components: { schemas: { 'a/b': {} } }, 'x-refs': [
      { $ref: '#/components/schemas/a~1b' }, { $ref: '#/components/schemas/toString' }, { $ref: 'shared.json#/$defs/Id' }, { $ref: '#/x-refs/length' },
    ] };
    expect(run('api-reference-audit', doc).map(r => r.status)).toEqual(['resolved', 'unresolved', 'external or anchor', 'unresolved']);
  });
  it('preserves recursion in the component graph and terminates reachability', () => {
    expect(run('api-component-dependencies', root)).toContainEqual({ component: lookup, dependencies: [lookup] });
    expect(run('api-reference-reachability', root)).toEqual({
      reachedByRef: ['#/components/parameters/Id', '#/components/responses/Found', lookup], outsideRefGraph: ['#/components/schemas/Unused'],
    });
    expect(run('api-extract-component', root, lookup)).toEqual(root.components.schemas.Widget);
  });
  it('lifts request bodies without overwriting an existing component', () => {
    const doc = structuredClone(root);
    doc.paths['/w/{id}'].post.operationId = 'save';
    doc.components.requestBodies = { saveBody: { description: 'old' } };
    const output = run('api-promote-body', doc, post);
    expect(output.components.requestBodies.saveBody2).toEqual(doc.paths['/w/{id}'].post.requestBody);
    expect(output.paths['/w/{id}'].post.requestBody).toEqual({ $ref: '#/components/requestBodies/saveBody2' });
  });
  it('separates duplicate template shapes from distinct literal paths', () => {
    const doc = { ...root, paths: { '/w/{slug}': {}, '/w/all': {}, ...root.paths } };
    expect(run('api-path-collisions', doc)).toEqual({ '/w/{}': ['/w/{slug}', '/w/{id}'] });
  });
  it('inserts a new response and refuses to replace an existing one', () => {
    const args = { operation: get, status: '4XX', description: 'Correction needed' };
    expect(run('api-add-response', root, JSON.stringify(args)).paths['/w/{id}'].get.responses['4XX']).toEqual({ description: 'Correction needed' });
    expect(() => run('api-add-response', root, JSON.stringify({ ...args, status: '200' }))).toThrow(/exists/);
  });
  it('materializes each effective override and clears path-level inheritance', () => {
    const item = run('api-localize-parameters', root).paths['/w/{id}'];
    expect(item.parameters).toBeUndefined();
    expect(item.get.parameters).toEqual([{ $ref: '#/components/parameters/Id' }]);
    expect(item.post.parameters).toEqual([key]);
  });
  it('rejects reference alias cycles and unsupported documents', () => {
    const cyclic = { ...root, paths: { '/a': { $ref: '#/paths/~1a' } } };
    expect(() => run('api-effective-parameters', cyclic)).toThrow(/cycle/);
    expect(() => run('api-operation-id-review', { swagger: '2.0' })).toThrow(/OpenAPI/);
  });
});

describe('schema authoring tools', () => {
  it('projects request and response property visibility and required membership', () => {
    const input = run('schema-direction-view', schema, 'request');
    expect(input.properties.id).toBeUndefined();
    expect(input.required).toEqual(['list']);
    expect(run('schema-direction-view', schema, 'response').properties.hidden).toBeUndefined();
  });
  it('documents nested fields and locates enums', () => {
    expect(run('schema-field-manual', schema)).toContainEqual({ pointer: '#/properties/list/items/properties/mark', name: 'mark', type: 'string', required: true, description: '' });
    expect(run('schema-enum-catalog', schema)).toEqual([{ pointer: '#/properties/list/items/properties/mark', values: ['A', 'B'] }]);
  });
  it('applies defaults to nested array objects, preserving null and prototype-like keys', () => {
    expect(run('schema-fill-defaults', schema, '{"id":1,"list":[{},{"mark":null}]}')).toEqual({ id: 1, list: [{ mark: 'B' }, { mark: null }] });
    const s = JSON.parse('{"properties":{"__proto__":{"default":2}}}');
    const value = run('schema-fill-defaults', s, '{}');
    expect(Object.hasOwn(value, '__proto__')).toBe(true);
    expect(value.__proto__).toBe(2);
  });
  it('closes object schemas and preserves explicit additional-property policies', () => {
    const s = structuredClone(schema); s.properties.list.items.additionalProperties = true;
    const result = run('schema-close-objects', s);
    expect(result.additionalProperties).toBe(false);
    expect(result.properties.list.items.additionalProperties).toBe(true);
  });
  it('infers required fields and deduplicates repeated observed item shapes', () => {
    expect(run('schema-infer', [{ a: null }, { a: null }, 1])).toEqual({ type: 'array', items: {
      anyOf: [{ type: 'object', properties: { a: { type: 'null' } }, required: ['a'] }, { type: 'integer' }],
    } });
  });
  it('renders quoted keys, required array types, and a scalar literal union', () => {
    expect(run('schema-typescript', { type: 'object', required: ['k-a'], properties: {
      'k-a': { type: 'array', items: { enum: ['yes', false] } },
    } })).toBe('export type Payload = { "k-a": Array<"yes" | false>; };');
    expect(() => run('schema-typescript', { $ref: '#/$defs/X' })).toThrow(/inline/);
  });
  it('locates missing keys in instance coordinates', () => {
    expect(run('schema-required-check', schema, '{"list":[{},{"mark":"B"}]}')).toEqual(['#/id', '#/list/0/mark']);
  });
  it('migrates nested nullable schemas without modifying literal example data', () => {
    const s = { type: 'array', items: { nullable: true, type: 'integer' }, example: { nullable: true, type: 'integer' } };
    expect(run('schema-nullable-upgrade', s)).toEqual({ type: 'array', items: { type: ['integer', 'null'] }, example: s.example });
  });
});
