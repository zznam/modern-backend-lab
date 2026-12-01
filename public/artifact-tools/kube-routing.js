import { fail } from './model.js';
import { compileSelector, containers, integer, is, list, lookup, name, ns, object, podSpecs, ref, stringMap } from './kube-reader.js';

export function serviceRoutes(resources) {
  const workloads = podSpecs(resources).map(w => {
    const ports = new Map();
    for (const { value, role } of containers(w.spec)) {
      if (role === 'init' && value.restartPolicy !== 'Always') continue;
      for (const port of list(value.ports, 'Container ports')) if (port.name !== undefined) {
        const key = `${name(port.name, 'Port name')}/${port.protocol ?? 'TCP'}`;
        if (!ports.has(key)) ports.set(key, integer(port.containerPort, 'Container port', 1, 65535));
      }
    }
    return { ...w, ports };
  });
  const rows = [];
  for (const service of resources.filter(r => is(r, '', 'Service'))) {
    const spec = object(service.spec, 'Service spec');
    const selector = stringMap(spec.selector, 'Service selector');
    const selects = Object.keys(selector).length > 0 && spec.type !== 'ExternalName';
    const matches = selects ? workloads.filter(w => w.namespace === ns(service) && Object.entries(selector).every(([k, v]) => Object.hasOwn(w.labels, k) && w.labels[k] === v)) : [];
    const row = { namespace: ns(service), service: service.metadata.name };
    if (!matches.length) rows.push({ ...row, status: selects ? 'no supplied workload matches' : 'no pod selector' });
    const servicePorts = list(spec.ports, 'Service ports');
    for (const workload of matches) {
      if (rows.length >= 2048) fail('Service route table exceeds 2048 rows. Use a smaller bundle.');
      if (!servicePorts.length) rows.push({ ...row, workload: workload.workload, status: 'no service ports' });
      for (const port of servicePorts) {
        if (rows.length >= 2048) fail('Service route table exceeds 2048 rows. Use a smaller bundle.');
        const servicePort = integer(port.port, 'Service port', 1, 65535);
        const target = port.targetPort ?? servicePort;
        const protocol = port.protocol ?? 'TCP';
        const targetPort = typeof target === 'number' ? integer(target, 'Target port', 1, 65535) : workload.ports.get(`${name(target, 'Target port')}/${protocol}`) ?? null;
        rows.push({ ...row, workload: workload.workload, servicePort, protocol, target, targetPort, status: targetPort === null ? 'named port missing' : 'resolved' });
      }
    }
  }
  return rows;
}

export function ingressBackends(resources) {
  return resources.filter(r => r.apiVersion === 'networking.k8s.io/v1' && r.kind === 'Ingress').flatMap(ingress => {
    const spec = object(ingress.spec, 'Ingress spec');
    function backend(raw, host, path, pathType) {
      const target = object(raw, 'Ingress backend');
      const row = { namespace: ns(ingress), ingress: ingress.metadata.name, host, path, pathType };
      if (target.resource) return { ...row, resource: name(target.resource.name, 'Resource backend name'), status: 'resource backend' };
      const svc = object(target.service, 'Service backend');
      const service = name(svc.name, 'Service name');
      const backendPort = object(svc.port, 'Backend port');
      if ((backendPort.name === undefined) === (backendPort.number === undefined)) fail('Specify exactly one backend port name or number.');
      const port = backendPort.name === undefined ? integer(backendPort.number, 'Backend port', 1, 65535) : name(backendPort.name, 'Backend port name');
      const resolved = lookup(resources, ns(ingress), '', 'Service', service);
      const match = resolved && list(resolved.spec?.ports, 'Service ports').find(p => typeof port === 'number' ? p.port === port : p.name === port);
      return { ...row, service, port, servicePort: match?.port ?? null, status: !resolved ? 'service absent from bundle' : match ? 'resolved' : 'service port missing' };
    }
    const rows = spec.defaultBackend ? [backend(spec.defaultBackend, null, null, 'default')] : [];
    for (const rule of list(spec.rules, 'Ingress rules')) for (const path of list(rule.http?.paths, 'HTTP paths')) {
      rows.push(backend(path.backend, rule.host ?? null, path.path ?? null, path.pathType ?? null));
    }
    return rows;
  });
}

function rolloutAllowance(value, replicas, label) {
  if (typeof value === 'number') return { amount: integer(value, label), isZero: value === 0 };
  if (typeof value !== 'string' || !/^\d+%$/.test(value)) fail(`${label} must be an integer or a nonnegative whole percentage.`);
  const digits = value.slice(0, -1).replace(/^0+/, '') || '0';
  if (digits.length > 16) fail(`${label} percentage exceeds the supported safe integer range.`);
  const percent = BigInt(digits);
  if (percent > BigInt(Number.MAX_SAFE_INTEGER)) fail(`${label} percentage exceeds the supported safe integer range.`);
  if (label === 'maxUnavailable' && percent > 100n) fail('maxUnavailable cannot exceed 100%.');
  const product = BigInt(replicas) * percent;
  const amount = label === 'maxSurge' ? (product + 99n) / 100n : product / 100n;
  if (amount + BigInt(replicas) > BigInt(Number.MAX_SAFE_INTEGER)) fail('Calculated replica count exceeds the supported safe integer range.');
  return { amount: Number(amount), isZero: percent === 0n };
}
export function rolloutBudgets(resources) {
  return resources.filter(r => is(r, 'apps', 'Deployment')).map(deploy => {
    const spec = object(deploy.spec, 'Deployment spec');
    const replicas = integer(spec.replicas ?? 1, 'Desired replicas');
    const strategy = spec.strategy?.type ?? 'RollingUpdate';
    const row = { namespace: ns(deploy), deployment: deploy.metadata.name, strategy, replicas };
    if (strategy === 'Recreate') return { ...row, minimumAvailable: 0, maxNonTerminating: replicas };
    if (strategy !== 'RollingUpdate') fail('Unknown Deployment strategy.');
    const config = spec.strategy?.rollingUpdate ?? {};
    const surgeBudget = rolloutAllowance(config.maxSurge ?? '25%', replicas, 'maxSurge');
    const outageBudget = rolloutAllowance(config.maxUnavailable ?? '25%', replicas, 'maxUnavailable');
    if (surgeBudget.isZero && outageBudget.isZero) fail('Both rollout allowances cannot be zero.');
    const surge = surgeBudget.amount;
    let unavailable = outageBudget.amount;
    if (replicas && !surge && !unavailable) unavailable = 1;
    return { ...row, surge, unavailable: Math.min(replicas, unavailable), minimumAvailable: Math.max(0, replicas - unavailable), maxNonTerminating: replicas + surge };
  });
}

export function hpaTargets(resources) {
  return resources.filter(r => is(r, 'autoscaling', 'HorizontalPodAutoscaler')).map(hpa => {
    const spec = object(hpa.spec, 'HPA spec');
    const target = object(spec.scaleTargetRef, 'scaleTargetRef');
    const kind = name(target.kind, 'Scale target kind'), targetName = name(target.name, 'Scale target name');
    const apiVersion = name(target.apiVersion, 'Scale target apiVersion');
    const group = apiVersion.includes('/') ? apiVersion.split('/')[0] : '';
    const match = lookup(resources, ns(hpa), group, kind, targetName);
    const min = integer(spec.minReplicas ?? 1, 'minReplicas'), max = integer(spec.maxReplicas, 'maxReplicas', 1);
    if (min > max) fail('minReplicas exceeds maxReplicas.');
    return { namespace: ns(hpa), hpa: hpa.metadata.name, target: `${kind}/${targetName}`, found: Boolean(match), min, max, specifiedReplicas: match?.spec?.replicas ?? null };
  });
}

export function disruptionCoverage(resources) {
  const pods = podSpecs(resources);
  return resources.filter(r => r.apiVersion === 'policy/v1' && r.kind === 'PodDisruptionBudget').map(pdb => {
    const spec = object(pdb.spec, 'PodDisruptionBudget spec');
    const matches = spec.selector == null ? () => false : compileSelector(spec.selector);
    return { namespace: ns(pdb), budget: pdb.metadata.name, minAvailable: spec.minAvailable ?? null, maxUnavailable: spec.maxUnavailable ?? null,
      matchingWorkloads: pods.filter(w => w.namespace === ns(pdb) && matches(w.labels)).map(w => w.workload) };
  });
}
