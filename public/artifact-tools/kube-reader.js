import { fail, parseJson } from './model.js';

export function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be a JSON object.`);
  return value;
}
export function list(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(`${label} must be an array.`);
  if (value.length > 256) fail(`${label} exceeds 256 entries. Use a smaller bundle.`);
  return value.map(item => object(item, label + ' entry'));
}
export function name(value, label) {
  if (typeof value !== 'string' || !value.trim()) fail(`${label} must be a nonempty string.`);
  return value;
}
export function integer(value, label, min = 0, max = 2147483647) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(`${label} must be an integer between ${min} and ${max}.`);
  return value;
}
export function stringMap(value, label) {
  const map = object(value === undefined ? {} : value, label);
  if (Object.values(map).some(v => typeof v !== 'string')) fail(`${label} values must be strings.`);
  return map;
}
const group = api => api.includes('/') ? api.split('/')[0] : '';
export const ns = resource => resource.metadata.namespace ?? 'default';
export const ref = resource => `${resource.kind}/${resource.metadata.name}`;
export const is = (resource, apiGroup, kind) => resource.kind === kind && group(resource.apiVersion) === apiGroup;

// Built-in list kinds identify their element type. A custom resource may have a
// kind ending in List and its own items field, so its suffix alone is insufficient.
const listKinds = new Map([
  ['', ['Pod', 'Service', 'ConfigMap', 'PersistentVolumeClaim', 'PersistentVolume', 'Node', 'Namespace', 'ServiceAccount', 'Secret', 'ReplicationController']],
  ['apps', ['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet']],
  ['batch', ['CronJob', 'Job']],
  ['autoscaling', ['HorizontalPodAutoscaler']],
  ['policy', ['PodDisruptionBudget']],
  ['networking.k8s.io', ['Ingress', 'IngressClass', 'NetworkPolicy']],
  ['discovery.k8s.io', ['EndpointSlice']],
  ['storage.k8s.io', ['StorageClass']],
]);

function unpack(document) {
  if (Array.isArray(document)) return document;
  if (!document || typeof document.apiVersion !== 'string' || typeof document.kind !== 'string') return [document];
  const { kind, apiVersion } = document;
  const generic = apiVersion === 'v1' && kind === 'List';
  const itemKind = kind.endsWith('List') ? kind.slice(0, -4) : null;
  if (!generic && !listKinds.get(group(apiVersion))?.includes(itemKind)) return [document];
  if (!Array.isArray(document.items)) fail(`${kind}.items must be an array.`);
  if (document.items.length > 256) fail('Use up to 256 resources per input.');
  if (generic) return document.items;
  return document.items.map(item => {
    object(item, `${kind} item`);
    if (item.kind !== undefined && item.kind !== itemKind || item.apiVersion !== undefined && item.apiVersion !== apiVersion) {
      fail(`${kind} items must be ${apiVersion} ${itemKind} resources.`);
    }
    return { ...item, apiVersion, kind: itemKind };
  });
}

export function readManifest(source) {
  const resources = unpack(parseJson(source));
  if (resources.length > 256) fail('Use up to 256 resources per input.');
  const identities = new Set();
  for (const resource of resources) {
    object(resource, 'Resource');
    name(resource.apiVersion, 'apiVersion'); name(resource.kind, 'kind');
    object(resource.metadata, 'metadata'); name(resource.metadata.name, 'metadata.name');
    if (resource.metadata.namespace !== undefined) name(resource.metadata.namespace, 'metadata.namespace');
    if (resource.spec !== undefined) object(resource.spec, 'spec');
    const id = JSON.stringify([group(resource.apiVersion), resource.kind, ns(resource), resource.metadata.name]);
    if (identities.has(id)) fail(`Duplicate resource identity ${ref(resource)} in ${ns(resource)}.`);
    identities.add(id);
  }
  return resources;
}

export function lookup(resources, namespace, apiGroup, kind, target) {
  return resources.find(resource => ns(resource) === namespace && is(resource, apiGroup, kind) && resource.metadata.name === target);
}
const apps = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet']);
export function podSpecs(resources) {
  return resources.flatMap(resource => {
    let template;
    if (is(resource, '', 'Pod')) template = resource;
    else if (is(resource, '', 'ReplicationController')) {
      template = resource.spec?.template;
      if (template == null) return [];
    } else if ((group(resource.apiVersion) === 'apps' && apps.has(resource.kind)) || is(resource, 'batch', 'Job')) template = resource.spec?.template;
    else if (is(resource, 'batch', 'CronJob')) template = resource.spec?.jobTemplate?.spec?.template;
    else return [];
    const spec = object(template?.spec, `${ref(resource)} pod spec`);
    return [{ resource, spec, labels: stringMap(template.metadata?.labels, 'Pod labels'), namespace: ns(resource), workload: ref(resource) }];
  });
}
export function containers(spec) {
  return [['init', spec.initContainers], ['app', spec.containers]].flatMap(([role, items]) => list(items, `${role} containers`).map(value => {
    name(value.name, 'Container name');
    return { role, value };
  }));
}
export function compileSelector(raw) {
  const sel = object(raw, 'Label selector');
  if (Object.keys(sel).some(k => !['matchLabels', 'matchExpressions'].includes(k))) fail('Unknown label selector field.');
  const labels = Object.entries(stringMap(sel.matchLabels, 'matchLabels'));
  const requirements = list(sel.matchExpressions, 'matchExpressions').map(expr => {
    const key = name(expr.key, 'Selector key');
    const operator = expr.operator;
    const values = expr.values === undefined ? [] : expr.values;
    if (!Array.isArray(values) || values.some(v => typeof v !== 'string')) fail('Selector values must be strings in an array.');
    if (['In', 'NotIn'].includes(operator)) {
      if (!values.length) fail(`${operator} requires at least one value.`);
    } else if (['Exists', 'DoesNotExist'].includes(operator)) {
      if (values.length) fail(`${operator} cannot have values.`);
    } else fail('Unsupported label selector operator.');
    return { key, operator, values };
  });
  return target => labels.every(([k, v]) => Object.hasOwn(target, k) && target[k] === v) && requirements.every(({ key, operator, values }) => {
    const present = Object.hasOwn(target, key);
    if (operator === 'Exists') return present;
    if (operator === 'DoesNotExist') return !present;
    const included = present && values.includes(target[key]);
    return operator === 'In' ? included : !included;
  });
}
