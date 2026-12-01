import { fail } from './model.js';
import { compileSelector, containers, integer, is, list, lookup, name, ns, object, podSpecs, stringMap } from './kube-reader.js';

function eachContainer(resources, report) {
  return podSpecs(resources).flatMap(({ namespace, workload, spec }) => containers(spec).flatMap(({ role, value }) =>
    report({ namespace, workload, container: value.name, role }, value)));
}

export function resourceSheet(resources) {
  return eachContainer(resources, (row, container) => {
    const requests = object(container.resources?.requests ?? {}, 'Resource requests');
    const limits = object(container.resources?.limits ?? {}, 'Resource limits');
    return { ...row, cpuRequest: requests.cpu ?? null, cpuLimit: limits.cpu ?? null, memoryRequest: requests.memory ?? null, memoryLimit: limits.memory ?? null };
  });
}
export function imageConsumers(resources) {
  const images = new Map();
  eachContainer(resources, (row, container) => {
    const image = name(container.image, 'Container image');
    if (!images.has(image)) images.set(image, { image, digest: image.includes('@') ? image.split('@')[1] : null, consumers: [] });
    images.get(image).consumers.push(row);
    return [];
  });
  return [...images.values()];
}
export function healthChecks(resources) {
  return eachContainer(resources, (row, container) => {
    const probes = {};
    for (const key of ['startup', 'readiness', 'liveness']) {
      const raw = container[key + 'Probe'];
      if (!raw) continue;
      const probe = object(raw, 'Probe');
      const handlers = ['httpGet', 'exec', 'tcpSocket', 'grpc'].filter(kind => Object.hasOwn(probe, kind));
      if (handlers.length !== 1) fail('A probe requires exactly one handler.');
      probes[key] = { handler: handlers[0], initialDelaySeconds: integer(probe.initialDelaySeconds ?? 0, 'Initial delay'),
        periodSeconds: integer(probe.periodSeconds ?? 10, 'Probe period', 1), timeoutSeconds: integer(probe.timeoutSeconds ?? 1, 'Probe timeout', 1),
        failureThreshold: integer(probe.failureThreshold ?? 3, 'Failure threshold', 1), successThreshold: integer(probe.successThreshold ?? 1, 'Success threshold', 1, key === 'readiness' ? 2147483647 : 1) };
    }
    return { ...row, probes };
  });
}
export function configDependencies(resources) {
  return podSpecs(resources).flatMap(({ namespace, workload, spec }) => {
    const rows = [];
    function add(source, raw, key = null) {
      const configMap = name(raw.name, 'ConfigMap reference name');
      const map = lookup(resources, namespace, '', 'ConfigMap', configMap);
      const keyFound = key === null || (map && (Object.hasOwn(map.data ?? {}, key) || Object.hasOwn(map.binaryData ?? {}, key)));
      rows.push({ namespace, workload, source, configMap, key, optional: raw.optional ?? false,
        status: !map ? 'map absent from bundle' : keyFound ? 'found' : 'key absent from map' });
    }
    for (const { value } of containers(spec)) {
      for (const env of list(value.env, 'Environment variables')) if (env.valueFrom?.configMapKeyRef) {
        const raw = env.valueFrom.configMapKeyRef;
        const configMap = name(raw.name, 'ConfigMap reference name');
        const key = name(raw.key, 'ConfigMap key');
        add(`${value.name}.env.${name(env.name, 'Environment variable name')}`, raw, key);
        const map = lookup(resources, namespace, '', 'ConfigMap', configMap);
        // Environment sources use data. Volume sources can also project binaryData.
        if (map && !Object.hasOwn(map.data ?? {}, key)) rows.at(-1).status = 'key absent from map data';
      }
      for (const env of list(value.envFrom, 'Environment sources')) if (env.configMapRef) add(`${value.name}.envFrom`, env.configMapRef);
    }
    function projected(raw, source) {
      const items = list(raw.items, 'ConfigMap volume items');
      if (!items.length) add(source, raw);
      else for (const item of items) add(source, raw, name(item.key, 'Projected ConfigMap key'));
    }
    for (const volume of list(spec.volumes, 'Volumes')) {
      if (volume.configMap) projected(volume.configMap, volume.name);
      for (const source of list(volume.projected?.sources, 'Projected volume sources')) if (source.configMap) projected(source.configMap, volume.name);
    }
    return rows;
  });
}
export function pvcUsage(resources) {
  return podSpecs(resources).flatMap(({ namespace, workload, spec }) => {
    const mounts = new Map();
    for (const { value } of containers(spec)) {
      for (const [field, pathField] of [['volumeMounts', 'mountPath'], ['volumeDevices', 'devicePath']]) for (const entry of list(value[field], field)) {
        const volume = name(entry.name, 'Volume name');
        if (!mounts.has(volume)) mounts.set(volume, []);
        mounts.get(volume).push({ container: value.name, path: name(entry[pathField], pathField), mode: field === 'volumeDevices' ? 'block' : 'filesystem' });
      }
    }
    return list(spec.volumes, 'Volumes').filter(v => v.persistentVolumeClaim).map(volume => {
      const claim = name(volume.persistentVolumeClaim.claimName, 'PVC claim name');
      const target = lookup(resources, namespace, '', 'PersistentVolumeClaim', claim);
      return { namespace, workload, volume: volume.name, claim, found: Boolean(target), readOnly: volume.persistentVolumeClaim.readOnly ?? false,
        requestedStorage: target?.spec?.resources?.requests?.storage ?? null, mounts: mounts.get(volume.name) ?? [] };
    });
  });
}
export function topologyConstraints(resources) {
  return podSpecs(resources).flatMap(({ namespace, workload, spec, labels }) => list(spec.topologySpreadConstraints, 'Topology spread constraints').map(constraint => {
    const selector = constraint.labelSelector;
    const keys = constraint.matchLabelKeys ?? [];
    if (!Array.isArray(keys) || keys.some(k => typeof k !== 'string')) fail('matchLabelKeys must be an array of strings.');
    const action = constraint.whenUnsatisfiable;
    if (!['DoNotSchedule', 'ScheduleAnyway'].includes(action)) fail('Unsupported topology scheduling action.');
    return { namespace, workload, domain: name(constraint.topologyKey, 'Topology key'), maxSkew: integer(constraint.maxSkew, 'Maximum skew', 1),
      action, minimumDomains: integer(constraint.minDomains ?? 1, 'Minimum domains', 1), selector: selector ?? null,
      templateMatchesSelector: selector == null ? false : compileSelector(selector)(labels),
      templateMatchLabels: Object.fromEntries(keys.filter(key => Object.hasOwn(labels, key)).map(key => [key, labels[key]])) };
  }));
}
export function nodeCandidates(resources) {
  const nodes = resources.filter(r => is(r, '', 'Node')).map(node => ({ name: node.metadata.name, labels: stringMap(node.metadata.labels, 'Node labels') }));
  return podSpecs(resources).map(({ namespace, workload, spec }) => {
    const selector = Object.entries(stringMap(spec.nodeSelector, 'Node selector'));
    return { namespace, workload, nodeName: spec.nodeName ?? null, selector: Object.fromEntries(selector),
      matchingNodes: nodes.filter(n => (!spec.nodeName || spec.nodeName === n.name) && selector.every(([key, v]) => Object.hasOwn(n.labels, key) && n.labels[key] === v)).map(n => n.name) };
  });
}
export function accountBindings(resources) {
  return podSpecs(resources).map(({ namespace, workload, spec }) => {
    const serviceAccount = name(spec.serviceAccountName || spec.serviceAccount || 'default', 'Service account name');
    const account = lookup(resources, namespace, '', 'ServiceAccount', serviceAccount);
    return { namespace, workload, serviceAccount, supplied: Boolean(account), tokenAutomount: spec.automountServiceAccountToken ?? account?.automountServiceAccountToken ?? (account ? true : null) };
  });
}
export function initPlan(resources) {
  return podSpecs(resources).map(({ namespace, workload, spec }) => {
    const init = list(spec.initContainers, 'Init containers');
    const startup = init.map(c => ({ container: name(c.name, 'Init container name'), waitFor: c.restartPolicy !== 'Always' ? 'successful completion' : c.startupProbe ? 'startup probe success' : 'started' }));
    const appContainers = list(spec.containers, 'App containers').map(c => name(c.name, 'App container name'));
    const sidecarStopOrder = init.filter(c => c.restartPolicy === 'Always').map(c => c.name).reverse();
    return { namespace, workload, initSequence: startup, thenStartTogether: appContainers, afterAppsStop: sidecarStopOrder };
  });
}
