export function resource(apiVersion, kind, name, spec) {
  return { apiVersion, kind, metadata: { name, namespace: 'shop' }, ...(spec && { spec }) };
}
export const deployment = resource('apps/v1', 'Deployment', 'catalog', {
  replicas: 5, selector: { matchLabels: { app: 'catalog' } }, template: {
    metadata: { labels: { app: 'catalog' } }, spec: {
      serviceAccountName: 'reader', nodeSelector: { pool: 'apps' },
      topologySpreadConstraints: [{ maxSkew: 1, topologyKey: 'zone', whenUnsatisfiable: 'DoNotSchedule', labelSelector: { matchLabels: { app: 'catalog' } } }],
      initContainers: [{ name: 'warm', image: 'registry.example/warm:1' }],
      containers: [{ name: 'api', image: 'registry.example/catalog:2', ports: [{ name: 'web', containerPort: 8080 }],
        resources: { requests: { cpu: '100m', memory: '128Mi' }, limits: { memory: '256Mi' } },
        readinessProbe: { httpGet: { path: '/ready', port: 'web' } }, envFrom: [{ configMapRef: { name: 'settings' } }],
        volumeMounts: [{ name: 'cache', mountPath: '/cache' }] }], volumes: [{ name: 'cache', persistentVolumeClaim: { claimName: 'catalog-cache' } }],
    },
  },
});
export const service = resource('v1', 'Service', 'catalog', { selector: { app: 'catalog' }, ports: [{ name: 'http', port: 80, targetPort: 'web' }] });
export const ingress = resource('networking.k8s.io/v1', 'Ingress', 'shop', { rules: [{ host: 'shop.example', http: { paths: [
  { path: '/items', pathType: 'Prefix', backend: { service: { name: 'catalog', port: { name: 'http' } } } },
] } }] });
export const hpa = resource('autoscaling/v2', 'HorizontalPodAutoscaler', 'catalog', { scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'catalog' }, minReplicas: 2, maxReplicas: 8 });
export const budget = resource('policy/v1', 'PodDisruptionBudget', 'catalog', { minAvailable: '60%', selector: { matchLabels: { app: 'catalog' } } });
export const node = { apiVersion: 'v1', kind: 'Node', metadata: { name: 'west-1', labels: { pool: 'apps' } } };
export const claim = resource('v1', 'PersistentVolumeClaim', 'catalog-cache', { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '1Gi' } } });
export const config = { ...resource('v1', 'ConfigMap', 'settings'), data: { LOG_LEVEL: 'info' } };
export const account = resource('v1', 'ServiceAccount', 'reader');
const task = { containers: [{ name: 'task', image: 'registry.example/batch:1' }], restartPolicy: 'Never' };
export const cron = resource('batch/v1', 'CronJob', 'nightly', { schedule: '0 2 * * *', timeZone: 'Etc/UTC', concurrencyPolicy: 'Forbid', jobTemplate: { spec: { template: { spec: task } } } });
export const job = { ...resource('batch/v1', 'Job', 'import', { completions: 5, parallelism: 2, template: { spec: task } }), status: { active: 1, succeeded: 2 } };
export const stateful = resource('apps/v1', 'StatefulSet', 'cart', { serviceName: 'cart-headless', replicas: 2, selector: { matchLabels: { app: 'cart' } }, template: { metadata: { labels: { app: 'cart' } }, spec: { containers: [{ name: 'cart', image: 'registry.example/cart:1' }] } } });
export const headless = resource('v1', 'Service', 'cart-headless', { clusterIP: 'None', selector: { app: 'cart' }, ports: [{ port: 9000 }] });
