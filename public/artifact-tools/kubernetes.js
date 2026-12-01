import { fail, tool } from './model.js';
import { compileSelector, integer, is, list, lookup, name, ns, object, podSpecs, readManifest } from './kube-reader.js';
import { disruptionCoverage, hpaTargets, ingressBackends, rolloutBudgets, serviceRoutes } from './kube-routing.js';
import { accountBindings, configDependencies, healthChecks, imageConsumers, initPlan, nodeCandidates, pvcUsage, resourceSheet, topologyConstraints } from './kube-workloads.js';
import * as example from './kube-examples.js';

function kube(id, title, description, resources, report) {
  const input = resources.length === 1 ? resources[0] : { apiVersion: 'v1', kind: 'List', items: resources };
  return tool('kube-' + id, title, description, JSON.stringify(input, null, 2), source => report(readManifest(source)));
}
const app = example.deployment;

export const kubernetesTools = [
  kube('service-routes', 'Resolve Service routes to pod templates', 'Match selectors within each namespace and resolve numeric or named target ports by protocol, including native sidecars. Numeric targets need no container port declaration. Results describe the supplied manifests.', [example.service, app], serviceRoutes),
  kube('ingress-backends', 'Trace Ingress routes to Service ports', 'Map networking.k8s.io/v1 paths and default backends to their declared Services and ports. Resource backends are identified separately.', [example.ingress, example.service], ingressBackends),
  kube('rollout-budget', 'Calculate Deployment rollout budgets', 'Resolve RollingUpdate surge and availability allowances, including percentage rounding. The upper bound covers nonterminating pods. Recreate can take all old replicas offline.', [app], rolloutBudgets),
  kube('hpa-targets', 'Resolve autoscaling targets', 'Join scaleTargetRef to a supplied resource by API group, kind, name and namespace. Compare its declared replica count with the HPA range.', [example.hpa, app], hpaTargets),
  kube('pdb-coverage', 'Map disruption budget coverage', 'Match policy/v1 PodDisruptionBudget selectors to supplied pods and pod templates in the same namespace. Empty selectors match all and absent selectors match none. Reports declared coverage.', [example.budget, app], disruptionCoverage),
  kube('topology-spread', 'Inspect topology spread constraints', 'List scheduling domains, skew, hard or soft enforcement, and how each selector relates to its own pod labels. Domain occupancy requires cluster state.', [app], topologyConstraints),
  kube('node-candidates', 'Find nodes matching placement labels', 'Filter supplied Nodes using nodeName and exact nodeSelector labels. The worksheet covers these two placement fields only.', [app, example.node], nodeCandidates),
  kube('resources', 'Build a container sizing worksheet', 'Compare declared CPU and memory requests and limits across app and init containers. Missing values stay null before admission defaults.', [app], resourceSheet),
  kube('images', 'Find consumers of container images', 'Group app and init container consumers by exact image reference and show any declared digest. Registry tags stay unresolved.', [app], imageConsumers),
  kube('pvc-usage', 'Trace persistent volume claim usage', 'Join explicit persistentVolumeClaim volumes to same-namespace claims and the consuming container mounts or block devices. Generated StatefulSet claims are outside this report.', [app, example.claim], pvcUsage),
  kube('config-dependencies', 'Check ConfigMap dependencies', 'Resolve ConfigMaps from env, envFrom, ConfigMap volumes and projected volumes. Check requested keys using map metadata and key names. Values are omitted.', [app, example.config], configDependencies),
  kube('probe-plan', 'Review container health checks', 'Compare startup, readiness and liveness handlers, delays, periods, timeouts and thresholds. Probe commands, headers and bodies are omitted.', [app], healthChecks),
  kube('service-accounts', 'Resolve workload service accounts', 'Find each supplied account, including the default account fallback. Apply pod then account token-automount settings. Missing account settings stay unknown when the account is outside the bundle.', [app, example.account], accountBindings),
  kube('init-order', 'Build a container startup and shutdown plan', 'Sequence ordinary init containers and restartable init sidecars, show when app containers can start, and list the native sidecar shutdown order after app exit.', [app], initPlan),
  kube('cron-policy', 'Review CronJob execution policy', 'Collect cron schedules with their configured time zone, suspension, overlap policy, missed-start deadline and retained Job history.', [example.cron], resources => resources.filter(r => is(r, 'batch', 'CronJob')).map(cron => {
    const spec = object(cron.spec, 'CronJob spec');
    const concurrency = spec.concurrencyPolicy ?? 'Allow';
    if (!['Allow', 'Forbid', 'Replace'].includes(concurrency)) fail('Unknown concurrencyPolicy.');
    return { namespace: ns(cron), cronJob: cron.metadata.name, schedule: name(spec.schedule, 'Cron schedule'), timeZone: spec.timeZone ?? 'controller local time',
      suspended: spec.suspend ?? false, concurrency, startDeadlineSeconds: spec.startingDeadlineSeconds ?? null,
      successfulHistory: integer(spec.successfulJobsHistoryLimit ?? 3, 'Successful history'), failedHistory: integer(spec.failedJobsHistoryLimit ?? 1, 'Failed history') };
  })),
  kube('job-progress', 'Reconcile batch Job completions', 'Compare Job parallelism, target completions and reported successes. Worker-queue Jobs keep an open completion target. Terminal conditions come from the supplied status.', [example.job], resources => resources.filter(r => is(r, 'batch', 'Job')).map(job => {
    const spec = object(job.spec, 'Job spec');
    const status = job.status ?? {};
    const completions = spec.completions === undefined ? (spec.parallelism === undefined ? 1 : null) : integer(spec.completions, 'Job completions');
    const succeeded = integer(status.succeeded ?? 0, 'Succeeded pods');
    const terminal = list(status.conditions, 'Job conditions').find(c => c.status === 'True' && ['Complete', 'Failed'].includes(c.type));
    return { namespace: ns(job), job: job.metadata.name, parallelism: integer(spec.parallelism ?? 1, 'Parallelism'), completions, succeeded,
      remaining: completions === null ? null : Math.max(0, completions - succeeded), active: integer(status.active ?? 0, 'Active pods'), failed: integer(status.failed ?? 0, 'Failed pods'), terminal: terminal?.type ?? null };
  })),
  kube('stateful-identities', 'Plan StatefulSet ordinal identities', 'Generate pod names and namespace-qualified service DNS prefixes from the start ordinal. Check for a headless governing Service. Cluster DNS suffix and record availability depend on the cluster.', [example.stateful, example.headless], resources => {
    let total = 0;
    return resources.filter(r => is(r, 'apps', 'StatefulSet')).map(set => {
      const spec = object(set.spec, 'StatefulSet spec');
      const service = name(spec.serviceName, 'Governing service name');
      const start = integer(spec.ordinals?.start ?? 0, 'Starting ordinal');
      const size = integer(spec.replicas ?? 1, 'StatefulSet replicas');
      total += size;
      if (total > 256) fail('Use at most 256 StatefulSet pod identities per report.');
      const governing = lookup(resources, ns(set), '', 'Service', service);
      return { namespace: ns(set), statefulSet: set.metadata.name, service, serviceStatus: !governing ? 'absent from bundle' : governing.spec?.clusterIP === 'None' ? 'headless' : 'not headless',
        pods: Array.from({ length: size }, (_, i) => {
          const pod = `${set.metadata.name}-${start + i}`;
          return { pod, dnsPrefix: `${pod}.${service}.${ns(set)}.svc` };
        }) };
    });
  }),
  kube('controller-selectors', 'Check controller template ownership', 'Check whether each apps controller selector matches its own template labels. Flag absent selectors, empty selectors and mismatches with template labels.', [app], resources => podSpecs(resources).filter(w => is(w.resource, 'apps', w.resource.kind)).map(({ namespace, workload, labels, resource }) => {
    const selector = resource.spec.selector;
    let status = 'missing selector';
    if (selector != null) {
      const matches = compileSelector(selector)(labels);
      const empty = !Object.keys(selector.matchLabels ?? {}).length && !selector.matchExpressions?.length;
      status = empty ? 'invalid empty selector' : matches ? 'matches' : 'template mismatch';
    }
    return { namespace, workload, status };
  })),
];
