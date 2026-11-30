import { recordsTools } from './records.js';
import { contractsTools } from './contracts.js';
import { telemetryTools } from './telemetry.js';

const groups = [
  ['Structured records', recordsTools],
  ['API contracts', contractsTools],
  ['Observability', telemetryTools],
];
export const tools = groups.flatMap(([group, entries]) => entries.map(entry => ({ ...entry, group })));
const byId = new Map(tools.map(entry => [entry.id, entry]));
export const findTool = id => byId.get(id);
export const catalog = tools.map(({ run, ...metadata }) => metadata);
