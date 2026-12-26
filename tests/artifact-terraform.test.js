import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { execute } from '../public/artifact-tools/model.js';
import { terraformTools } from '../public/artifact-tools/terraform.js';
import { plan as example } from '../public/artifact-tools/terraform-example.js';

const tools = new Map(terraformTools.map(entry => [entry.id.slice(3), entry]));
const run = (id, document) => JSON.parse(execute(tools.get(id), typeof document === 'string' ? document : JSON.stringify(document)));
const plan = (changes = [], extra = {}) => ({ format_version: '1.2', resource_changes: changes, ...extra });
/** A resource change. `extra` goes beside the change, as Terraform puts it. */
const change = (address, actions, sides = {}, extra = {}) => {
  const [name, type] = address.replace(/\[.*?\]/g, '').split('.').reverse();
  return { address, mode: 'managed', type, name, provider_name: 'example', change: { actions, before: null, after: null, ...sides }, ...extra };
};
const twoPlans = document => ({ before: document, after: document });

it('has eighteen distinct tools, and each finds something in its example', () => {
  expect(tools.size).toBe(18);
  for (const definition of tools.values()) {
    const result = JSON.parse(execute(definition, definition.example));
    expect(Object.keys(result).length, definition.id).toBeGreaterThan(0);
  }
});

describe('sensitive values', () => {
  it('never show up in the output of any example', () => {
    expect(JSON.stringify(example)).toContain('example-password');
    for (const definition of tools.values()) expect(execute(definition, definition.example), definition.id).not.toContain('example-password');
  });
  it('are hidden wherever the plan marks them, and wherever they are repeated', async () => {
    const secret = fc.string({ minLength: 6, maxLength: 12 }).map(text => `S3"${text}`);
    const marks = value => ({ plain: 'visible', secret: value, list: [{ key: value }], map: { inner: value }, copy: `url://${value}@host`, encoded: JSON.stringify({ value }) });
    const sensitive = { secret: true, list: [{ key: true }], map: { inner: true } };
    await fc.assert(fc.property(secret, secret, fc.constantFrom(['update'], ['delete', 'create'], ['create', 'delete'], ['delete'], ['create'], ['no-op']), fc.boolean(), (one, two, actions, both) => {
      const sides = { before: marks(one), after: marks(two), before_sensitive: sensitive, after_sensitive: both ? sensitive : { ...sensitive, secret: false }, replace_paths: [['secret'], ['copy']], importing: { id: one } };
      const document = plan([change('aws_db_instance.a', actions, sides), change('aws_s3_bucket.b', actions, { ...sides, before_sensitive: true, after_sensitive: true })], {
        resource_drift: [change('aws_db_instance.a', ['update'], sides)],
        output_changes: { whole: { actions: ['update'], before: one, after: two, before_sensitive: true, after_sensitive: true }, declared: { actions: ['create'], before: null, after: one, after_sensitive: false } },
        variables: { password: { value: one }, nested: { value: { list: [two] } } },
        checks: [{ address: { kind: 'check', to_display: 'check.a' }, status: 'fail', instances: [{ status: 'fail', problems: [{ message: `cannot use ${one}` }] }] }],
        configuration: { root_module: { variables: { password: { sensitive: true }, nested: { sensitive: true } }, outputs: { declared: { sensitive: true } } } },
      });
      for (const [id, definition] of tools) {
        const output = execute(definition, JSON.stringify(id === 'compare' ? { before: document, after: plan([change('aws_db_instance.a', actions, { ...sides, after: marks(one) })]) } : document));
        for (const value of [one, two]) for (const form of [value, JSON.stringify(value).slice(1, -1), JSON.stringify(JSON.stringify(value).slice(1, -1)).slice(1, -1)]) {
          expect(output.includes(form), `${id}: ${form}`).toBe(false);
        }
      }
    }), { numRuns: 150 });
  });
  it('hide a whole list when one item is marked, because a set has no fixed order', () => {
    const document = plan([change('x.a', ['update'], { before: { set: ['ab', 'cd'], size: 1 }, after: { set: ['cd', 'ab'], size: 2 }, before_sensitive: { set: [true, false] }, after_sensitive: { set: [true, false] } })]);
    expect(run('attributes', document)[0].attributes).toEqual([{ path: 'set', before: '(sensitive)', after: '(sensitive)' }, { path: 'size', before: 1, after: 2 }]);
    const stores = plan([change('aws_s3_bucket.a', ['delete'], { before: { force_destroy: ['ab', 'cd'] }, before_sensitive: { force_destroy: [true, false] } })]);
    expect(run('data-stores', stores).dataStores[0].safeguards).toEqual({ force_destroy: '(sensitive)' });
  });
  it('are not quoted in an error about broken JSON', () => {
    for (const definition of tools.values()) expect(() => execute(definition, '{"password": "hunter22" oops')).toThrow(/^Invalid JSON\. Paste the whole output/);
  });
  it('hide all variables of a plan without its configuration, and locate what changes', () => {
    expect(run('variables', plan([], { variables: { a: { value: 'x' } } }))).toEqual([{ variable: 'a', sensitive: true, value: '(sensitive)' }]);
    const document = plan([change('x.a', ['update'], { before: { token: 'old-token', pin: 'same-pin' }, after: { token: 'new-token', pin: 'same-pin' }, before_sensitive: { token: true, pin: true }, after_sensitive: { token: true, pin: true } })]);
    expect(run('sensitive', document).resources).toEqual([{ address: 'x.a', paths: [{ path: 'pin', changes: false }, { path: 'token', changes: true }] }]);
    expect(run('attributes', document)[0].attributes).toEqual([{ path: 'token', before: '(sensitive)', after: '(sensitive)' }]);
  });
  it('leave other values readable when the secret is very short', () => {
    const document = plan([change('x.a', ['update'], { before: { pin: 'ab', name: 'cab' }, after: { pin: 'ab', name: 'cabin' }, before_sensitive: { pin: true }, after_sensitive: { pin: true } })]);
    expect(run('attributes', document)[0].attributes).toEqual([{ path: 'name', before: 'cab', after: 'cabin' }]);
  });
});

it('reads plans only', () => {
  expect(() => run('summary', { format_version: '1.0', values: { root_module: {} } })).toThrow(/state, not a plan/);
  expect(() => run('summary', { format_version: '2.0' })).toThrow(/newer JSON format/);
  expect(() => run('summary', [])).toThrow(/terraform show -json/);
  expect(() => run('summary', plan([change('x.a', ['explode'])]))).toThrow(/Unknown change actions \[explode\]/);
  expect(() => run('summary', plan([{ address: 'x.a' }]))).toThrow(/needs a change/);
  expect(() => run('compare', plan())).toThrow(/two plans/);
  expect(run('summary', { format_version: '1.2', applyable: false })).toMatchObject({ actions: {}, unchanged: 0, applyable: false });
});

it('explains replacements with both orders, the reason and the attributes that force them', () => {
  const rows = run('replacements', plan([
    change('x.a', ['delete', 'create'], { before: { zone: 'a', tags: { v: '1' } }, after: { zone: 'b', tags: { v: '2' } }, replace_paths: [['zone']] }, { action_reason: 'replace_because_cannot_update' }),
    change('x.b', ['create', 'delete'], { before: { disk: [{ size: 1 }] }, after: { disk: [{ size: 2 }] }, replace_paths: [['disk', 0, 'size']] }, { action_reason: 'a_future_reason' }),
    change('x.c', ['update']), change('x.d', ['delete']),
  ]));
  expect(rows).toEqual([
    { address: 'x.a', reason: 'the provider cannot change this attribute in place', order: 'destroy, then create', forcedBy: [{ path: 'zone', before: 'a', after: 'b' }], replacePaths: ['zone'] },
    { address: 'x.b', reason: 'a_future_reason', order: 'create, then destroy', forcedBy: [{ path: 'disk', before: [{ size: 1 }], after: [{ size: 2 }] }], replacePaths: ['disk[0].size'] },
  ]);
});

it('separates destroyed resources from forgotten and deposed ones', () => {
  const rows = run('destroys', plan([change('module.a["k"].x.a', ['delete'], {}, { module_address: 'module.a["k"]', action_reason: 'delete_because_no_module' }), change('x.b', ['forget']),
    change('x.c', ['delete'], {}, { deposed: '1a2b' }), change('x.d', ['delete', 'create'])]));
  expect(rows.map(row => [row.address, row.module, row.action, row.reason])).toEqual([
    ['module.a["k"].x.a', 'module.a["k"]', 'destroy', 'its module is gone from the configuration'], ['x.b', '(root)', 'forget', null], ['x.c (deposed 1a2b)', '(root)', 'destroy', null]]);
});

it('finds data stores that are lost, and names the types it does not judge', () => {
  const result = run('data-stores', plan([
    change('aws_dynamodb_table.a', ['delete'], { before: { deletion_protection_enabled: true } }), change('google_sql_database_instance.b', ['create', 'delete']), change('azurerm_key_vault.c', ['forget']),
    change('kubernetes_persistent_volume_claim_v1.d', ['update']), change('aws_db_instance_role_association.e', ['delete']), change('aws_s3_bucket.f', ['delete'], {}, { mode: 'data' }),
  ]));
  expect(result.dataStores.map(row => [row.address, row.action, row.safeguards])).toEqual([
    ['aws_dynamodb_table.a', 'destroy', { deletion_protection_enabled: true }], ['google_sql_database_instance.b', 'replace', {}]]);
  expect(result.otherDestroyedTypes).toEqual(['aws_db_instance_role_association']);
});

it('lists unknown values, also inside lists and maps', () => {
  expect(run('unknown-values', plan([change('x.a', ['create'], { after: { list: [{}, {}], 'odd key': {} }, after_unknown: { id: true, list: [{}, { ip: true }], 'odd key': { b: true }, tags: {}, gone: false } }), change('x.b', ['create'], { after_unknown: {} })],
    { output_changes: { ip: { actions: ['create'], after_unknown: true } } }))).toEqual([
    { address: 'x.a', action: 'create', unknown: ['id', 'list[1].ip', '["odd key"].b'] }, { address: 'output.ip', action: 'create', unknown: ['(whole value)'] }]);
});

it('counts changes by module instance, and by provider and type', () => {
  const document = plan([change('x.a', ['create']), change('module.m[0].x.a', ['delete'], {}, { module_address: 'module.m[0]' }), change('module.m[1].y.a', ['update'], {}, { module_address: 'module.m[1]', provider_name: 'other' }),
    change('x.same', ['no-op']), change('data.z.a', ['read'], {}, { mode: 'data' })]);
  expect(run('modules', document).map(row => [row.module, row.actions])).toEqual([['(root)', { create: 1, read: 1 }], ['module.m[0]', { destroy: 1 }], ['module.m[1]', { update: 1 }]]);
  expect(run('providers', document)).toEqual([
    { provider: 'example', types: [{ type: 'data.z', actions: { read: 1 } }, { type: 'x', actions: { create: 1, destroy: 1 } }] }, { provider: 'other', types: [{ type: 'y', actions: { update: 1 } }] }]);
  expect(run('summary', document)).toMatchObject({ actions: { create: 1, destroy: 1, update: 1, read: 1 }, unchanged: 1 });
});

it('shows drift with what the plan does next', () => {
  const rows = run('drift', plan([change('x.a[0]', ['update'])], { relevant_attributes: [{ resource: 'x.a', attribute: ['size'] }],
    resource_drift: [change('x.a[0]', ['update'], { before: { size: 1 }, after: { size: 5 } }), change('x.b', ['delete'], { before: { size: 1 } })] }));
  expect(rows).toEqual([
    { address: 'x.a[0]', happened: 'changed outside Terraform', planned: 'update', usedByThisPlan: true, attributes: [{ path: 'size', before: 1, after: 5 }] },
    { address: 'x.b', happened: 'deleted outside Terraform', planned: 'no change', usedByThisPlan: false, attributes: [{ path: 'size', before: 1, after: null }] }]);
});

it('compares two plans by action and planned value, including sensitive and unknown ones', () => {
  const marks = { after_sensitive: { key: true } };
  const before = plan([change('x.a', ['create'], { after: { size: 1, key: 'one-secret' }, after_unknown: { id: true, ip: true }, ...marks }), change('x.b', ['delete']), change('x.c', ['update']), change('x.d', ['no-op'])]);
  const after = plan([change('x.a', ['create'], { after: { size: 2, key: 'two-secret', ip: '10.0.0.1' }, after_unknown: { id: true }, ...marks }), change('x.c', ['delete', 'create']), change('x.d', ['create'])]);
  expect(run('compare', { before, after }).differences).toEqual([
    { address: 'x.a', status: 'different values', before: 'create', after: 'create', attributes: [
      { path: 'ip', before: '(known after apply)', after: '10.0.0.1' }, { path: 'key', before: '(sensitive)', after: '(sensitive)' }, { path: 'size', before: 1, after: 2 }] },
    { address: 'x.b', status: 'only in the first plan', before: 'destroy', after: null },
    { address: 'x.c', status: 'different action', before: 'update', after: 'replace' },
    { address: 'x.d', status: 'only in the second plan', before: null, after: 'create' }]);
  expect(run('compare', twoPlans(before))).toMatchObject({ same: 3, differences: [] });
});

it('reports attribute changes, outputs, moves and imports', () => {
  const document = plan([
    change('x.a', ['update'], { before: { same: [1], size: 1, old: 'x' }, after: { same: [1], size: 2 }, after_unknown: { id: true } }),
    change('x.new', ['no-op'], {}, { previous_address: 'x.old' }), change('x.moved', ['update'], {}, { previous_address: 'module.m.x.moved' }),
    change('x.i', ['no-op'], { importing: { id: 'i-1' }, generated_config: 'resource {}' }), change('x.j', ['no-op'], { importing: { unknown: true } }),
  ], { output_changes: { a: { actions: ['no-op'], before: 1, after: 1 }, b: { actions: ['delete'], before: { x: 1 }, after: null } } });
  expect(run('attributes', document)[0].attributes).toEqual([{ path: 'id', before: null, after: '(known after apply)' }, { path: 'old', before: 'x', after: null }, { path: 'size', before: 1, after: 2 }]);
  expect(run('outputs', document)).toEqual([{ output: 'b', action: 'destroy', sensitive: false, before: { x: 1 }, after: null }]);
  expect(run('moves', document).map(row => [row.from, row.to, row.clean])).toEqual([['x.old', 'x.new', true], ['module.m.x.moved', 'x.moved', false]]);
  expect(run('imports', document).map(row => [row.id, row.generatedConfiguration])).toEqual([['i-1', true], ['(known after apply)', false]]);
});

it('finds rules open to every address, and tells new ones from old', () => {
  const rule = (port, ...cidr_blocks) => ({ from_port: port, to_port: port, protocol: 'tcp', cidr_blocks });
  const rows = run('open-networks', plan([
    change('aws_security_group.a', ['update'], { before: { ingress: [rule(443, '0.0.0.0/0')] }, after: { ingress: [rule(22, '0.0.0.0/0'), rule(443, '0.0.0.0/0'), rule(80, '10.0.0.0/8')], egress: [{ from_port: 0, to_port: 65535, cidr_blocks: ['::/0'] }] } }),
    change('aws_security_group_rule.b', ['create'], { after: { type: 'ingress', from_port: 80, to_port: 80, cidr_blocks: ['0.0.0.0/0'] } }),
    change('google_compute_firewall.c', ['create'], { after: { source_ranges: ['0.0.0.0/0'] } }),
    change('azurerm_network_security_rule.d', ['create'], { after: { direction: 'Inbound', source_address_prefix: '*', destination_port_range: '22' } }),
    change('aws_security_group.gone', ['delete'], { before: { ingress: [rule(1, '0.0.0.0/0')] } }),
  ]));
  expect(rows.map(row => [row.address, row.direction, row.ports, row.alreadyOpen])).toEqual([
    ['aws_security_group.a', 'inbound', '22', false], ['aws_security_group.a', 'inbound', '443', true], ['aws_security_group.a', 'outbound', '0-65535', false],
    ['aws_security_group_rule.b', 'inbound', '80', false], ['google_compute_firewall.c', 'inbound', null, false], ['azurerm_network_security_rule.d', 'inbound', '22', false]]);
});

it('lists failed and undecided checks only', () => {
  const instance = (status, ...messages) => ({ address: { to_display: `x.a[${status}]` }, status, problems: messages.map(message => ({ message })) });
  expect(run('checks', plan([], { checks: [{ address: { kind: 'resource', to_display: 'x.a' }, status: 'fail', instances: [instance('pass'), instance('fail', 'one', 'two'), instance('unknown')] }, { address: { kind: 'var', to_display: 'var.b' }, status: 'error' }] }))).toEqual([
    { object: 'x.a[fail]', kind: 'resource', status: 'fail', messages: ['one', 'two'] }, { object: 'x.a[unknown]', kind: 'resource', status: 'unknown', messages: [] }, { object: 'var.b', kind: 'var', status: 'error', messages: [] }]);
});

describe('what uses a replaced resource', () => {
  const uses = (...references) => ({ value: { references } });
  const block = (address, expressions = {}, extra = {}) => ({ address, expressions, ...extra });
  const replaced = address => change(address, ['delete', 'create'], {}, address.includes('module.') ? { module_address: address.slice(0, address.lastIndexOf('.x.')) } : {});
  const report = (changes, root_module) => run('dependents', plan(changes, { configuration: { root_module } })).map(row => [row.resource, row.usedBy.map(user => `${user.resource} ${user.use} ${user.planned}`)]);

  it('follows expressions, nested blocks, depends_on and data sources, but not a module with a similar name', () => {
    expect(report([replaced('x.a[0]'), replaced('x.a[1]'), change('y.b', ['update'])], { resources: [block('x.a'), block('y.b', { block: [uses('x.a[0].id', 'x.a[0]', 'x.a')] }),
      block('data.z.c', uses('y.b.id', 'y.b')), block('y.d', {}, { depends_on: ['x.a'] }), block('y.e', uses('data.z.c.id', 'data.z.c', 'local.a', 'each.value')), block('x.other', uses('x.aa.id'))] })).toEqual([
      ['x.a', ['y.b direct update', 'y.d direct not in the plan', 'data.z.c through another resource not in the plan', 'y.e through another resource not in the plan']]]);
  });
  it('follows module inputs, outputs, nested modules and depends_on of a module', () => {
    const inner = { resources: [block('x.a'), block('y.in', uses('var.id'))], outputs: { id: { expression: { references: ['x.a.id', 'x.a'] } } },
      module_calls: { deep: { module: { resources: [block('y.deep')] } } } };
    const root = { resources: [block('x.root'), block('y.out', uses('module.m.id', 'module.m')), block('y.whole', {}, { depends_on: ['module.m'] }), block('y.no', uses('module.mm.id', 'module.mm'))],
      module_calls: { m: { expressions: { id: { references: ['x.root.id', 'x.root'] } }, module: inner }, later: { depends_on: ['x.root'], module: { resources: [block('y.late')], module_calls: { sub: { module: { resources: [block('y.sub')] } } } } } } };
    const rows = Object.fromEntries(report([replaced('x.root'), replaced('module.m["k.x.k"].x.a')], root));
    expect(rows['module.m.x.a'].map(row => row.split(' ')[0]).sort()).toEqual(['y.out', 'y.whole']);
    expect(rows['x.root'].filter(row => row.includes('direct')).map(row => row.split(' ')[0]).sort()).toEqual(['module.later.module.sub.y.sub', 'module.later.y.late', 'module.m.y.in']);
  });
  it('says so when the plan has no configuration, and survives a cycle', () => {
    expect(() => run('dependents', plan([replaced('x.a')]))).toThrow(/no configuration/);
    expect(report([replaced('x.a')], { resources: [block('x.a', uses('y.b')), block('y.b', uses('x.a'))] })).toEqual([['x.a', ['y.b direct not in the plan']]]);
  });
});
