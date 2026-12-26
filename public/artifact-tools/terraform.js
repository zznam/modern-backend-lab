import { fail, tool } from './model.js';
import { dependents, withoutKeys } from './terraform-graph.js';
import { attributes, differences, isObject, markedPaths, pathText, readPlan, readTwoPlans, visible } from './terraform-reader.js';
import { plan as example, secondPlan } from './terraform-example.js';

/** @typedef {import('./terraform-reader.js').Plan} Plan */
/** @typedef {import('./terraform-reader.js').Change} Change */

const hiding = ' Values that the plan marks as sensitive are hidden.';
/** @param {string} id @param {string} title @param {string} description @param {(plan: Plan) => unknown} report */
const terraform = (id, title, description, report) =>
  tool('tf-' + id, title, description, JSON.stringify(example, null, 2), source => report(readPlan(source)));

const root = module => module || '(root)';
const changes = ({ resources }) => resources.filter(item => item.action !== 'no change');
const destroys = item => item.action === 'replace' || item.action === 'destroy';
/** @param {Change[]} items */
function countActions(items) {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const { action } of items) counts[action] = (counts[action] ?? 0) + 1;
  return counts;
}
/** @template T @param {T[]} items @param {(item: T) => string} key @returns {[string, T[]][]} */
function groupBy(items, key) {
  const groups = new Map();
  for (const item of items) {
    const name = key(item);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(item);
  }
  return [...groups].sort(([a], [b]) => a < b ? -1 : 1);
}

// Resource types whose deletion loses data that the configuration cannot create again.
const dataStores = new RegExp(`^(?:${[
  'aws_(?:db_instance|rds_cluster|dynamodb_table|s3_bucket|s3_object|efs_file_system|ebs_volume|fsx_\\w+_file_system|elasticache_(?:cluster|replication_group)|memorydb_cluster'
    + '|redshift_cluster|opensearch_domain|elasticsearch_domain|docdb_cluster|neptune_cluster|kinesis_stream|msk_cluster|sqs_queue|secretsmanager_secret|kms_key|ecr_repository'
    + '|cloudwatch_log_group|timestreamwrite_table|backup_vault|cognito_user_pool)',
  'google_(?:sql_database(?:_instance)?|storage_bucket|compute_disk|bigquery_(?:dataset|table)|spanner_(?:instance|database)|bigtable_(?:instance|table)|redis_instance|filestore_instance'
    + '|firestore_database|pubsub_(?:topic|subscription)|kms_crypto_key|secret_manager_secret|alloydb_cluster|artifact_registry_repository)',
  'azurerm_(?:storage_(?:account|container|share)|mssql_(?:server|database)|(?:postgresql|mysql)_flexible_server|cosmosdb_\\w+|redis_cache|managed_disk|key_vault|key_vault_(?:key|secret)|container_registry|log_analytics_workspace)',
  'kubernetes_persistent_volume(?:_claim)?(?:_v1)?', 'digitalocean_(?:database_cluster|volume|spaces_bucket)',
].join('|')})$`);
const safeguards = ['deletion_protection', 'deletion_protection_enabled', 'skip_final_snapshot', 'final_snapshot_identifier', 'force_destroy', 'force_delete',
  'backup_retention_period', 'recovery_window_in_days', 'deletion_window_in_days', 'purge_protection_enabled', 'persistent_volume_reclaim_policy'];

function destroyedStores(plan) {
  const destroyed = changes(plan).filter(item => destroys(item) && item.mode === 'managed');
  return {
    dataStores: destroyed.filter(item => dataStores.test(item.type)).map(item => {
      const before = visible(plan, item, 'before');
      return { address: item.address, type: item.type, action: item.action, reason: item.reason,
        // Settings as they are now decide what happens, because the deletion uses them.
        safeguards: Object.fromEntries(safeguards.filter(key => isObject(before) && Object.hasOwn(before, key)).map(key => [key, before[key]])) };
    }),
    otherDestroyedTypes: [...new Set(destroyed.filter(item => !dataStores.test(item.type)).map(item => item.type))].sort(),
  };
}

/** Every string in a value, with its path and the object it belongs to. */
function* strings(value, path = [], owner = null) {
  if (typeof value === 'string') yield { text: value, path, owner };
  else if (Array.isArray(value)) for (const [index, item] of value.entries()) yield* strings(item, [...path, index], owner);
  else if (isObject(value)) for (const [key, item] of Object.entries(value)) yield* strings(item, [...path, key], value);
}
const everyone = new Set(['0.0.0.0/0', '::/0']);
/** @param {string} type @param {(string | number)[]} path @param {any} owner */
function direction(type, path, owner) {
  const words = [type, ...path].join(' ').toLowerCase();
  const rule = String(owner?.type ?? owner?.direction ?? '').toLowerCase();
  if (/egress|destination/.test(words) || /^(?:egress|outbound)$/.test(rule)) return 'outbound';
  return /ingress|source|authorized|allowed/.test(words) || /^(?:ingress|inbound)$/.test(rule) ? 'inbound' : 'not stated';
}
function openNetworks(plan) {
  return changes(plan).filter(item => item.mode === 'managed' && item.action !== 'destroy' && item.action !== 'forget').flatMap(item => {
    const find = side => [...strings(visible(plan, item, side))].filter(({ text, path }) => everyone.has(text)
      // Azure rules write "any address" in their own way.
      || /^azurerm_network_security/.test(item.type) && /(?:source|destination)_address_prefix/.test(path.join()) && /^(?:\*|Internet|Any)$/i.test(text));
    const describe = ({ text, path, owner }) => {
      const from = owner?.from_port ?? null;
      const to = owner?.to_port ?? null;
      return { range: text, direction: direction(item.type, path, owner),
        ports: from === null && to === null ? owner?.destination_port_range ?? owner?.ports ?? null : from === to ? String(from) : `${from}-${to}`,
        protocol: owner?.protocol ?? owner?.ip_protocol ?? null };
    };
    // Without the path: adding one rule can move the others to a new position.
    const now = new Set(find('before').map(found => JSON.stringify(describe(found))));
    return find('after').map(found => {
      const rule = describe(found);
      return { address: item.address, path: pathText(found.path), ...rule, alreadyOpen: now.has(JSON.stringify(rule)) };
    });
  });
}

function affected(plan) {
  if (!Object.keys(plan.configuration).length) fail('This plan has no configuration, so uses between resources are not known.');
  const users = dependents(plan.configuration);
  const planned = new Map(groupBy(plan.resources, item => withoutKeys(item.address)));
  const sources = groupBy(changes(plan).filter(item => destroys(item) && !item.change.deposed), item => withoutKeys(item.address));
  return sources.map(([address, items]) => ({
    resource: address, action: [...new Set(items.map(item => item.action))].join(' and '),
    usedBy: [...users(address)].map(([user, direct]) => ({ resource: user, use: direct ? 'direct' : 'through another resource',
      planned: [...new Set((planned.get(user) ?? []).map(item => item.action))].join(' and ') || 'not in the plan' })),
  }));
}

/** @param {string} source */
function comparePlans(source) {
  const { before, after, conceal } = readTwoPlans(source);
  const index = plan => new Map(changes(plan).map(item => [item.address, item]));
  const [first, second] = [index(before), index(after)];
  const rows = [...new Set([...first.keys(), ...second.keys()])].sort().map(address => {
    const [one, two] = [first.get(address), second.get(address)];
    if (!one || !two) return { address, status: one ? 'only in the first plan' : 'only in the second plan', before: one?.action ?? null, after: two?.action ?? null };
    const open = new Set(markedPaths(one.change.after_unknown));
    const stillOpen = new Set(markedPaths(two.change.after_unknown));
    const paths = differences(conceal, { value: one.change.after, mark: one.change.after_sensitive },
      { value: two.change.after, mark: two.change.after_sensitive, unknown: two.change.after_unknown })
      .filter(({ path }) => !(open.has(path) && stillOpen.has(path)))
      .map(row => open.has(row.path) ? { ...row, before: '(known after apply)' } : row);
    return { address, status: one.action !== two.action ? 'different action' : paths.length ? 'different values' : 'same',
      before: one.action, after: two.action, ...paths.length && { attributes: paths } };
  });
  return { before: countActions(changes(before)), after: countActions(changes(after)), same: rows.filter(row => row.status === 'same').length,
    differences: rows.filter(row => row.status !== 'same') };
}

export const terraformTools = [
  terraform('summary', 'Summarize a Terraform plan', 'Count the planned actions and show whether the plan can be applied. Accepts the output of terraform show -json for a saved plan.', plan => ({
    terraformVersion: plan.raw.terraform_version ?? null, madeAt: plan.raw.timestamp ?? null, applyable: plan.raw.applyable ?? null, complete: plan.raw.complete ?? null, errored: plan.raw.errored ?? false,
    actions: countActions(changes(plan)), unchanged: plan.resources.length - changes(plan).length,
    changedOutside: plan.drift.length, outputs: plan.outputs.filter(item => item.action !== 'no change').length,
  })),
  terraform('replacements', 'Explain replaced resources', 'List each resource that is destroyed and created again, why, and the attributes that force it. Shows whether the new one exists before the old one goes.' + hiding,
    plan => changes(plan).filter(item => item.action === 'replace').map(item => {
      const paths = (item.change.replace_paths ?? []).map(path => pathText(path));
      // A list is reported as a whole, so the forcing path can also be deeper than the reported one.
      const inside = (path, parent) => path === parent || path.startsWith(parent + '.') || path.startsWith(parent + '[');
      return { address: item.address, reason: item.reason, order: item.createFirst ? 'create, then destroy' : 'destroy, then create',
        forcedBy: attributes(plan, item).filter(({ path }) => paths.some(forced => inside(path, forced) || inside(forced, path))), replacePaths: paths };
    })),
  terraform('destroys', 'List destroyed resources', 'List the resources that end with this plan, with the reason Terraform gives. Replaced resources are in their own report. A forgotten resource leaves the state and keeps running.',
    plan => changes(plan).filter(item => ['destroy', 'forget', 'create and forget'].includes(item.action)).map(item => ({ address: item.address, type: item.type, module: root(item.module), action: item.action, reason: item.reason }))),
  terraform('data-stores', 'Find destroyed data stores', 'Find databases, buckets, disks, queues, keys and log groups that the plan destroys or replaces, with their current protection settings. Knows common AWS, Google Cloud, Azure, Kubernetes and DigitalOcean types. Check the other destroyed types yourself.' + hiding, destroyedStores),
  terraform('unknown-values', 'Find values known only after apply', 'List the attributes and outputs that the plan cannot show yet, so a reviewer knows what is still open.', plan => [
    ...changes(plan).map(item => ({ address: item.address, action: item.action, unknown: markedPaths(item.change.after_unknown) })),
    ...plan.outputs.map(item => ({ address: 'output.' + item.name, action: item.action, unknown: markedPaths(item.change.after_unknown) })),
  ].filter(row => row.unknown.length)),
  terraform('modules', 'Count changes by module', 'Count planned actions in each module instance and list what changes there.',
    plan => groupBy(changes(plan), item => root(item.module)).map(([module, items]) => ({ module, changes: items.length, actions: countActions(items), addresses: items.map(item => item.address) }))),
  terraform('drift', 'Report changes made outside Terraform', 'Compare each drifted resource with the recorded state, and show what this plan does to it next.' + hiding,
    plan => plan.drift.map(item => ({ address: item.address, happened: item.action === 'destroy' ? 'deleted outside Terraform' : 'changed outside Terraform',
      planned: plan.resources.find(other => other.address === item.address)?.action ?? 'no change',
      usedByThisPlan: (plan.raw.relevant_attributes ?? []).some(use => use?.resource === item.address || use?.resource === withoutKeys(item.address)), attributes: attributes(plan, item) }))),
  tool('tf-compare', 'Compare two Terraform plans', 'Show how the planned changes differ between two plans, such as before and after a review. Use {"before": plan, "after": plan}. Values that either plan marks as sensitive are hidden.',
    JSON.stringify({ before: example, after: secondPlan }, null, 2), comparePlans),
  terraform('attributes', 'List planned attribute changes', 'Show each attribute that an update or replacement changes, before and after.' + hiding,
    plan => changes(plan).filter(item => item.action === 'update' || item.action === 'replace').map(item => ({ address: item.address, action: item.action, attributes: attributes(plan, item) }))),
  terraform('sensitive', 'Locate sensitive values', 'List where the plan holds sensitive values and whether they change. The saved plan file contains them in plain text, so keep it private.', plan => ({
    resources: plan.resources.map(item => {
      const paths = [...new Set([...markedPaths(item.change.before_sensitive), ...markedPaths(item.change.after_sensitive)])].sort();
      const touched = new Set(attributes(plan, item).map(({ path }) => path || '(whole value)'));
      return { address: item.address, paths: paths.map(path => ({ path, changes: [...touched].some(other => other === path || path.startsWith(other + '.') || path.startsWith(other + '[')) })) };
    }).filter(row => row.paths.length),
    outputs: plan.outputs.filter(item => item.sensitive).map(item => item.name),
    variables: plan.variables.filter(item => item.sensitive && item.described).map(item => item.name),
  })),
  terraform('outputs', 'Review output changes', 'Show how the root outputs change. Other configurations may read them.' + hiding,
    plan => plan.outputs.filter(item => item.action !== 'no change').map(item => ({ output: item.name, action: item.action, sensitive: item.sensitive,
      before: plan.conceal(item.change.before, item.change.before_sensitive), after: plan.conceal(item.change.after, item.change.after_sensitive, item.change.after_unknown) }))),
  terraform('moves', 'List moved resources', 'List resources that get a new address in the state, and whether the move also changes them.',
    plan => plan.resources.filter(item => item.previousAddress).map(item => ({ from: item.previousAddress, to: item.address, action: item.action, clean: item.action === 'no change' }))),
  terraform('imports', 'Review imported resources', 'List the existing resources that the plan brings into the state, and what it changes in them.' + hiding,
    plan => plan.resources.filter(item => item.change.importing).map(item => ({ address: item.address, id: plan.conceal(item.change.importing.id ?? null, false, item.change.importing.unknown === true), action: item.action,
      generatedConfiguration: typeof item.change.generated_config === 'string', attributes: item.action === 'no change' ? [] : attributes(plan, item) }))),
  terraform('providers', 'Count changes by provider and type', 'Group planned changes by provider and resource type, to see who should review them.',
    plan => groupBy(changes(plan), item => item.provider).map(([provider, items]) => ({ provider, types: groupBy(items, item => (item.mode === 'data' ? 'data.' : '') + item.type).map(([type, group]) => ({ type, actions: countActions(group) })) }))),
  terraform('open-networks', 'Find rules open to every address', 'Find planned values of 0.0.0.0/0, ::/0 and Azure equivalents, with the direction and ports. Shows which ones are open already. A value known only after apply is not checked.', openNetworks),
  terraform('checks', 'Read condition and check results', 'List preconditions, postconditions, checks and variable validations that failed or are still undecided, with their messages.' + hiding,
    plan => (plan.raw.checks ?? []).filter(isObject).flatMap(check => {
      const name = plan.conceal(check.address?.to_display ?? null);
      const instances = (check.instances ?? []).filter(isObject);
      const rows = instances.length ? instances : [{ status: check.status }];
      return rows.filter(item => item.status !== 'pass').map(item => ({ object: plan.conceal(item.address?.to_display ?? name), kind: check.address?.kind ?? null, status: item.status ?? 'unknown',
        messages: (item.problems ?? []).map(problem => plan.conceal(String(problem?.message ?? ''))) }));
    })),
  terraform('dependents', 'Trace what uses replaced resources', 'For each replaced or destroyed resource, list the resources that use it in the configuration, and what the plan does to them. Follows module inputs and outputs. A use through a local value is not visible in a plan.', affected),
  terraform('variables', 'Review input variables', 'List the values this plan was made with. Sensitive variables are hidden, and so are all values when the plan does not include its configuration.',
    plan => plan.variables.map(({ name, value, sensitive }) => ({ variable: name, sensitive, value: plan.conceal(value, sensitive) }))),
];
