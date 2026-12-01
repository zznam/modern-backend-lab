import { describe, expect, it } from 'vitest';
import { kubernetesTools } from '../public/artifact-tools/kubernetes.js';
import { execute } from '../public/artifact-tools/model.js';

const tools = new Map(kubernetesTools.map(t => [t.id.slice(5), t]));
function run(id, doc) { return JSON.parse(execute(tools.get(id), JSON.stringify(doc))); }
function resource(apiVersion, kind, name, spec, namespace = 'blue') {
  return { apiVersion, kind, metadata: { namespace, name }, ...(spec && { spec }) };
}
function pod(override = {}, labels = { app: 'web' }) {
  const result = resource('v1', 'Pod', 'frontend', { containers: [{ name: 'web', image: 'repo/web:v2' }], ...override });
  result.metadata.labels = labels;
  return result;
}
function service(spec, ns = 'blue') { return resource('v1', 'Service', 'web', spec, ns); }
function deployment(spec) { return resource('apps/v1', 'Deployment', 'front', spec); }
function cron(template = pod().spec, extras = {}) {
  return resource('batch/v1', 'CronJob', 'nightly', { schedule: '0 1 * * *', jobTemplate: { spec: { template: { spec: template } } }, ...extras });
}

it('has eighteen distinct usable tools and runs every editable example', () => {
  expect(tools.size).toBe(18);
  for (const definition of tools.values()) expect(JSON.parse(execute(definition, definition.example)).length).toBeGreaterThan(0);
});

it('accepts resources, arrays and Lists, rejects malformed and duplicate resources, and bounds nested arrays', () => {
  const workload = pod();
  expect(run('images', workload)).toEqual(run('images', [workload]));
  expect(run('images', [workload])).toEqual(run('images', { apiVersion: 'v1', kind: 'List', items: [workload] }));
  expect(run('images', [])).toEqual([]);
  expect(() => run('images', [workload, workload])).toThrow(/Duplicate resource/);
  expect(() => run('images', { apiVersion: 'v1', kind: 'List' })).toThrow(/items must be an array/);
  expect(() => run('images', { apiVersion: 'v1', kind: 'Pod' })).toThrow(/metadata/);
  expect(() => run('images', Array(257).fill(null))).toThrow(/256 resources/);
  expect(() => run('images', pod({ containers: Array(257).fill({}) }))).toThrow(/256 entries/);
});

it('accepts typed resource lists with implicit or explicit TypeMeta and rejects conflicting items', () => {
  const item = pod();
  const { metadata, spec } = item;
  const typed = { apiVersion: 'v1', kind: 'PodList', items: [{ metadata, spec }] };
  expect(run('images', typed)).toEqual(run('images', item));
  expect(() => run('images', { ...typed, items: [item, { metadata, spec }] })).toThrow(/Duplicate resource/);
  const deployments = { apiVersion: 'apps/v1', kind: 'DeploymentList', items: [{ metadata: { name: 'api' }, spec: { replicas: 4 } }] };
  expect(run('rollout-budget', deployments)[0]).toMatchObject({ deployment: 'api', minimumAvailable: 3 });
  expect(() => run('images', { ...typed, items: [{ kind: 'Service', metadata }] })).toThrow(/must be v1 Pod/);
  expect(() => run('rollout-budget', { ...deployments, items: [{ apiVersion: 'other/v1', metadata }] })).toThrow(/must be apps\/v1 Deployment/);
  expect(() => run('images', { ...typed, items: Array(257).fill({}) })).toThrow(/256 resources/);
  const customList = { apiVersion: 'inventory.example/v1', kind: 'PodList', metadata: { name: 'weekly' }, items: [item] };
  expect(run('images', customList)).toEqual([]);
});

describe('offline Kubernetes routing and availability', () => {
  it('discovers ReplicationController images and target ports while skipping legacy controllers without templates', () => {
    const rc = resource('v1', 'ReplicationController', 'front', { template: { metadata: { labels: { app: 'web' } }, spec: {
      containers: [{ name: 'web', image: 'catalog:2', ports: [{ name: 'http', containerPort: 8000 }] }],
    } } });
    const noTemplate = resource('v1', 'ReplicationController', 'legacy', { selector: { app: 'web' } });
    const bundle = [rc, noTemplate, service({ selector: { app: 'web' }, ports: [{ port: 80, targetPort: 'http' }] })];
    expect(run('images', bundle)).toEqual([{ image: 'catalog:2', digest: null, consumers: [{ namespace: 'blue', workload: 'ReplicationController/front', role: 'app', container: 'web' }] }]);
    expect(run('service-routes', bundle)).toEqual([{ namespace: 'blue', service: 'web', workload: 'ReplicationController/front', servicePort: 80, protocol: 'TCP', target: 'http', targetPort: 8000, status: 'resolved' }]);
  });
  it('joins Services by namespace and labels, resolves ports by protocol, and leaves numeric targets independent of declarations', () => {
    const workload = pod({ initContainers: [{ name: 'proxy', restartPolicy: 'Always', ports: [{ name: 'web', containerPort: 8080 }] },
      { name: 'setup', ports: [{ name: 'init', containerPort: 9000 }] }] });
    const ports = [{ port: 80, targetPort: 'web' }, { port: 53, targetPort: 'web', protocol: 'UDP' }, { port: 91, targetPort: 'init' }, { port: 443 }];
    const rows = run('service-routes', [workload, service({ selector: { app: 'web' }, ports }), service({ selector: { app: 'web' } }, 'red'), service({ selector: {} }, 'green')]);
    expect(rows.map(r => r.targetPort)).toEqual([8080, null, null, 443, undefined, undefined]);
    expect(rows.map(r => r.status)).toEqual(['resolved', 'named port missing', 'named port missing', 'resolved', 'no supplied workload matches', 'no pod selector']);
    expect(run('service-routes', [workload, service({ type: 'ExternalName', selector: { app: 'web' }, externalName: 'api.example' })])[0].status).toBe('no pod selector');
  });
  it('resolves named, numeric and default Ingress backends while identifying missing services and ports', () => {
    const backend = (name, port) => ({ service: { name, port } });
    const paths = [backend('web', { name: 'http' }), backend('web', { number: 443 }), backend('other', { number: 80 }), { resource: { kind: 'Bucket', name: 'assets' } }];
    const ingress = resource('networking.k8s.io/v1', 'Ingress', 'front', { defaultBackend: backend('web', { number: 80 }), rules: [{ host: 'web.example', http: { paths: paths.map((b, i) => ({ path: '/' + i, pathType: 'Exact', backend: b })) } }] });
    const rows = run('ingress-backends', [ingress, service({ ports: [{ name: 'http', port: 80 }] }), resource('v1', 'Service', 'other', { ports: [{ port: 80 }] }, 'red')]);
    expect(rows.map(r => [r.path, r.status, r.servicePort])).toEqual([[null, 'resolved', 80], ['/0', 'resolved', 80], ['/1', 'service port missing', null], ['/2', 'service absent from bundle', null], ['/3', 'resource backend', undefined]]);
    ingress.spec.defaultBackend = backend('web', { name: 'x', number: 80 });
    expect(() => run('ingress-backends', ingress)).toThrow(/exactly one/);
  });
  it('rounds rollout allowances, respects recreate, and handles low-replica fenceposts', () => {
    const surge = value => deployment({ replicas: 3, strategy: { rollingUpdate: { maxSurge: value } } });
    expect(run('rollout-budget', surge('150%'))[0]).toMatchObject({ surge: 5, maxNonTerminating: 8, minimumAvailable: 3 });
    expect(() => run('rollout-budget', surge('9007199254740992%'))).toThrow(/safe integer/);
    expect(() => run('rollout-budget', deployment({ strategy: { rollingUpdate: { maxUnavailable: '101%' } } }))).toThrow(/cannot exceed 100%/);
    expect(run('rollout-budget', deployment({ replicas: 5 }))[0]).toMatchObject({ surge: 2, unavailable: 1, minimumAvailable: 4, maxNonTerminating: 7 });
    expect(run('rollout-budget', deployment({ strategy: { rollingUpdate: { maxSurge: 0, maxUnavailable: '1%' } } }))[0]).toMatchObject({ replicas: 1, unavailable: 1 });
    expect(run('rollout-budget', deployment({ replicas: 0, strategy: { type: 'Recreate' } }))[0]).toMatchObject({ minimumAvailable: 0, maxNonTerminating: 0 });
    expect(() => run('rollout-budget', deployment({ strategy: { rollingUpdate: { maxSurge: '0%', maxUnavailable: 0 } } }))).toThrow(/cannot be zero/);
  });
  it('resolves HPA targets by API group, namespaced kind and name while preserving zero replicas', () => {
    const scale = resource('autoscaling/v2', 'HorizontalPodAutoscaler', 'scale', { scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'front' }, maxReplicas: 5 });
    expect(run('hpa-targets', [scale, deployment({ replicas: 0 })])[0]).toMatchObject({ target: 'Deployment/front', found: true, min: 1, max: 5, specifiedReplicas: 0 });
    expect(run('hpa-targets', [scale, resource('custom.io/v1', 'Deployment', 'front', {})])[0].found).toBe(false);
    scale.spec.minReplicas = 6;
    expect(() => run('hpa-targets', scale)).toThrow(/exceeds/);
  });
  it('applies policy/v1 selectors, missing label NotIn, and empty versus absent selectors', () => {
    const pdb = selector => resource('policy/v1', 'PodDisruptionBudget', 'budget', { selector, minAvailable: 1 });
    const report = selector => run('pdb-coverage', [pdb(selector), pod(), cron()])[0].matchingWorkloads;
    expect(report({ matchExpressions: [{ key: 'tier', operator: 'NotIn', values: ['batch'] }, { key: 'app', operator: 'Exists' }] })).toEqual(['Pod/frontend']);
    expect(report({})).toEqual(['Pod/frontend', 'CronJob/nightly']);
    expect(report(undefined)).toEqual([]);
    expect(() => report({ matchExpressions: [{ key: 'app', operator: 'In', values: [] }] })).toThrow(/at least one/);
  });
});

describe('Kubernetes pod and controller worksheets', () => {
  it('inspects topology constraints and projects only matchLabelKeys that the incoming pod owns', () => {
    const constraint = { maxSkew: 2, topologyKey: 'zone', whenUnsatisfiable: 'ScheduleAnyway', labelSelector: { matchLabels: { app: 'web' } }, matchLabelKeys: ['app', 'zone'] };
    expect(run('topology-spread', pod({ topologySpreadConstraints: [constraint] }))[0]).toMatchObject({ domain: 'zone', minimumDomains: 1, templateMatchesSelector: true, templateMatchLabels: { app: 'web' } });
    expect(() => run('topology-spread', pod({ topologySpreadConstraints: [{ ...constraint, maxSkew: 0 }] }))).toThrow(/skew/);
  });
  it('intersects the nodeName and equality selector across supplied Nodes', () => {
    const nodes = ['west', 'east'].map(zone => ({ apiVersion: 'v1', kind: 'Node', metadata: { name: 'node-' + zone, labels: { zone } } }));
    expect(run('node-candidates', [...nodes, pod({ nodeSelector: { zone: 'east' } })])[0].matchingNodes).toEqual(['node-east']);
    expect(run('node-candidates', [...nodes, pod({ nodeName: 'node-west', nodeSelector: { zone: 'east' } })])[0].matchingNodes).toEqual([]);
  });
  it('preserves declared quantities and absent limits for init and app containers inside CronJobs', () => {
    const spec = { initContainers: [{ name: 'unpack', resources: { requests: { cpu: '10m' } } }], containers: [{ name: 'worker', resources: { limits: { memory: '1Gi' } } }] };
    expect(run('resources', cron(spec))).toEqual([{ namespace: 'blue', workload: 'CronJob/nightly', role: 'init', container: 'unpack', cpuRequest: '10m', cpuLimit: null, memoryRequest: null, memoryLimit: null },
      { namespace: 'blue', workload: 'CronJob/nightly', role: 'app', container: 'worker', cpuRequest: null, cpuLimit: null, memoryRequest: null, memoryLimit: '1Gi' }]);
  });
  it('deduplicates exact image references across containers and retains digests', () => {
    const image = 'registry:5000/web:v1@sha256:' + 'a'.repeat(64);
    const rows = run('images', pod({ initContainers: [{ name: 'tools', image }], containers: [{ name: 'web', image }] }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ image, digest: 'sha256:' + 'a'.repeat(64), consumers: [{ role: 'init' }, { role: 'app' }] });
    expect(run('images', pod())[0].digest).toBeNull();
  });
  it('resolves explicit PVC volumes and their filesystem and block paths within the namespace', () => {
    const workload = pod({ volumes: [{ name: 'storage', persistentVolumeClaim: { claimName: 'disk', readOnly: true } }],
      containers: [{ name: 'app', volumeMounts: [{ name: 'storage', mountPath: '/db' }], volumeDevices: [{ name: 'storage', devicePath: '/dev/data' }] }] });
    const claim = resource('v1', 'PersistentVolumeClaim', 'disk', { resources: { requests: { storage: '8Gi' } } });
    expect(run('pvc-usage', [workload, claim])[0]).toMatchObject({ requestedStorage: '8Gi', readOnly: true, mounts: [{ path: '/db', mode: 'filesystem' }, { path: '/dev/data', mode: 'block' }] });
    claim.metadata.namespace = 'red';
    expect(run('pvc-usage', [workload, claim])[0]).toMatchObject({ found: false, requestedStorage: null });
  });
  it('checks ConfigMap env and projected-volume key availability without emitting configuration values', () => {
    const config = { ...resource('v1', 'ConfigMap', 'settings'), data: { env: 'DO_NOT_INCLUDE' }, binaryData: { file: 'YQ==' } };
    const keyRef = key => ({ name: 'settings', key });
    const workload = pod({ containers: [{ name: 'app', env: [ { name: 'FOO', valueFrom: { configMapKeyRef: keyRef('env') } },
      { name: 'FILE', valueFrom: { configMapKeyRef: keyRef('file') } } ], envFrom: [{ configMapRef: { name: 'other', optional: true } }] }],
      volumes: [{ name: 'cfg', projected: { sources: [{ configMap: { name: 'settings', items: [{ key: 'file', path: 'f' }] } }] } }] });
    const rows = run('config-dependencies', [config, workload]);
    expect(rows.map(r => r.status)).toEqual(['found', 'key absent from map data', 'map absent from bundle', 'found']);
    expect(rows[2].optional).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('DO_NOT_INCLUDE');
  });
  it('computes probe timing defaults and rejects conflicting handlers', () => {
    const probe = { httpGet: { port: 80 }, failureThreshold: 5 };
    const workload = () => pod({ containers: [{ name: 'app', startupProbe: probe }] });
    expect(run('probe-plan', workload())[0].probes).toEqual({ startup: { handler: 'httpGet', initialDelaySeconds: 0, periodSeconds: 10, timeoutSeconds: 1, failureThreshold: 5, successThreshold: 1 } });
    probe.exec = { command: ['echo'] };
    expect(() => run('probe-plan', workload())).toThrow(/exactly one handler/);
  });
  it('applies pod service-account automount overrides and reports external defaults as unknown', () => {
    const account = { ...resource('v1', 'ServiceAccount', 'default'), automountServiceAccountToken: false };
    expect(run('service-accounts', [account, pod()])[0]).toMatchObject({ serviceAccount: 'default', supplied: true, tokenAutomount: false });
    expect(run('service-accounts', [account, pod({ automountServiceAccountToken: true })])[0].tokenAutomount).toBe(true);
    expect(run('service-accounts', pod())[0].tokenAutomount).toBeNull();
  });
  it('sequences started sidecars and completed init containers and reverses only sidecars on shutdown', () => {
    const spec = { initContainers: [{ name: 'logs', restartPolicy: 'Always' }, { name: 'setup' }, { name: 'proxy', restartPolicy: 'Always', startupProbe: { tcpSocket: { port: 80 } } }] };
    expect(run('init-order', pod(spec))[0]).toMatchObject({ initSequence: [{ container: 'logs', waitFor: 'started' }, { container: 'setup', waitFor: 'successful completion' }, { container: 'proxy', waitFor: 'startup probe success' }], thenStartTogether: ['web'], afterAppsStop: ['proxy', 'logs'] });
  });
  it('keeps CronJob defaults and explicit zero history values', () => {
    expect(run('cron-policy', cron(undefined, { suspend: true, failedJobsHistoryLimit: 0 }))[0]).toMatchObject({ schedule: '0 1 * * *', timeZone: 'controller local time', concurrency: 'Allow', suspended: true, successfulHistory: 3, failedHistory: 0 });
    expect(() => run('cron-policy', cron(undefined, { concurrencyPolicy: 'Skip' }))).toThrow(/concurrencyPolicy/);
  });
  it('distinguishes fixed and worker-queue Jobs and reads terminal state only from reported conditions', () => {
    const job = resource('batch/v1', 'Job', 'process', {});
    expect(run('job-progress', job)[0]).toMatchObject({ completions: 1, remaining: 1, terminal: null });
    job.spec.parallelism = 2;
    job.status = { succeeded: 4, conditions: [{ type: 'Complete', status: 'True' }] };
    expect(run('job-progress', job)[0]).toMatchObject({ completions: null, remaining: null, terminal: 'Complete' });
    job.spec.completions = 6;
    expect(run('job-progress', job)[0].remaining).toBe(2);
  });
  it('starts StatefulSet names at the declared ordinal and bounds expansion', () => {
    const set = resource('apps/v1', 'StatefulSet', 'shard', { serviceName: 'web', replicas: 2, ordinals: { start: 9 } });
    expect(run('stateful-identities', [set, service({ clusterIP: 'None' })])[0]).toMatchObject({ serviceStatus: 'headless', pods: [{ pod: 'shard-9', dnsPrefix: 'shard-9.web.blue.svc' }, { pod: 'shard-10', dnsPrefix: 'shard-10.web.blue.svc' }] });
    expect(run('stateful-identities', [set, service({})])[0].serviceStatus).toBe('not headless');
    set.spec.replicas = 999999;
    expect(() => run('stateful-identities', set)).toThrow(/256 StatefulSet/);
  });
  it('checks controller-template labels with set expressions, including prototype-like keys', () => {
    const spec = { template: { metadata: { labels: { app: 'web' } }, spec: pod().spec }, selector: { matchExpressions: [{ key: 'app', operator: 'In', values: ['web'] }] } };
    expect(run('controller-selectors', deployment(spec))[0].status).toBe('matches');
    spec.selector.matchExpressions = [{ key: 'constructor', operator: 'Exists' }];
    expect(run('controller-selectors', deployment(spec))[0].status).toBe('template mismatch');
    spec.selector = { matchLabels: {}, matchExpressions: [] };
    expect(run('controller-selectors', deployment(spec))[0].status).toBe('invalid empty selector');
    delete spec.selector;
    expect(run('controller-selectors', deployment(spec))[0].status).toBe('missing selector');
  });
});
