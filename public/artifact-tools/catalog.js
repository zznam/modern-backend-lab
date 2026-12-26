import { recordsTools } from './records.js';
import { contractsTools } from './contracts.js';
import { telemetryTools } from './telemetry.js';
import { packageLockTools } from './package-locks.js';
import { kubernetesTools } from './kubernetes.js';
import { buildGraphTools } from './build-graphs.js';
import { postgresPlanTools } from './postgres-plans.js';
import { harTools } from './har.js';
import { lcovTools } from './lcov.js';
import { terraformTools } from './terraform.js';
import { limits } from './model.js';

const manifestLimit = 512 * 1024;
const groups = [
  ['Structured records', recordsTools],
  ['API contracts', contractsTools],
  ['Observability', telemetryTools],
  ['npm lockfiles', packageLockTools, manifestLimit],
  ['Kubernetes manifests', kubernetesTools, manifestLimit],
  ['Build graphs', buildGraphTools],
  ['PostgreSQL query plans', postgresPlanTools, manifestLimit],
  ['HTTP archives', harTools, manifestLimit],
  ['LCOV coverage', lcovTools, manifestLimit],
  ['Terraform plans', terraformTools, manifestLimit],
];
export const tools = groups.flatMap(([group, entries, sourceLimit = limits.source]) =>
  entries.map(entry => ({ ...entry, group, sourceLimit })));
const byId = new Map(tools.map(entry => [entry.id, entry]));
export const findTool = id => byId.get(id);
export const catalog = tools.map(({ run, ...metadata }) => metadata);
