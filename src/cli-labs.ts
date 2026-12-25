import { randomUUID } from 'node:crypto';
import { EXPERIMENTS, experimentFields } from './experiments/registry.js';
import { experimentInput, InputError } from './http-validation.js';

// The original menu numbers are public aliases. New entries come straight from the registry.
const legacy = [
  'event-loop', 'worker-threads', 'memory-leak', 'raw-tcp-udp',
  'dns-resolution', 'locking-benchmark', 'graphql-dataloader', 'grpc-protobuf',
  'cache-stampede', 'saga-pattern', 'consistent-hashing', 'load-stress-benchmark',
  'observability', 'consensus-quorum', 'fencing-tokens', 'event-sourcing',
  'snapshot-isolation', 'backpressure', 'slo-burn-rate', 'replication-quorums',
  'lsm-compaction', 'two-phase-commit', 'stream-watermarks', 'merkle-anti-entropy',
  'tcp-congestion', 'hedged-requests', 'pool-queueing', 'cache-eviction',
  'wal-durability',
];
const ids = [...legacy, ...Array.from(EXPERIMENTS.keys()).filter(id => !legacy.includes(id))];
export const CLI_LAB_IDS: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(ids.map((id, i) => [id, String(i + 1)]))
);

export function resolveLabChoice(argument: string): string | null {
  const value = argument.trim().toLowerCase();
  if (/^[1-9]\d*$/.test(value) && Number(value) <= ids.length) return value;
  return Object.hasOwn(CLI_LAB_IDS, value) ? CLI_LAB_IDS[value] : null;
}

export const menu = ids.map((id, index) => {
  const lab = EXPERIMENTS.get(id)!;
  return { number: index + 1, id, title: lab.title, fields: experimentFields(lab) };
});

export function parseCommand(args: string[]) {
  let choice: string | undefined;
  let list = false;
  let json = false;
  const raw = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') json = true;
    else if (arg === '--list') list = true;
    else if (arg === '--param') {
      const pair = args[++i] ?? '';
      const split = pair.indexOf('=');
      if (split < 1 || split === pair.length - 1) throw new InputError('Expected --param name=value');
      const name = pair.slice(0, split);
      if (raw.has(name)) throw new InputError('Duplicate parameter: ' + name);
      raw.set(name, pair.slice(split + 1));
    } else if (!choice && !arg.startsWith('-')) choice = arg;
    else throw new InputError('Unexpected argument: ' + arg);
  }
  if (list) {
    if (choice || raw.size) throw new InputError('--list cannot run a lab');
    return { list: true, json } as const;
  }
  const number = resolveLabChoice(choice ?? '');
  if (!number) throw new InputError('Unknown lab. Use --list to see available experiments.');
  const lab = EXPERIMENTS.get(ids[Number(number) - 1])!;
  const params = Object.fromEntries(Array.from(raw, ([key, value]) => {
    if (lab.controls.includes(key) && /^-?\d+$/.test(value)) return [key, Number(value)];
    if (['subject', 'resource', 'env'].includes(key)) {
      try { return [key, JSON.parse(value)]; }
      catch { throw new InputError('Expected JSON for ' + key); }
    }
    return [key, value];
  }));
  experimentInput({ experimentId: lab.id, params }, () => experimentFields(lab));
  return { list: false, json, lab, params } as const;
}

export async function executeCommand(command: ReturnType<typeof parseCommand>) {
  if (command.list) return menu;
  const data = await command.lab.run(command.params, { correlationId: randomUUID() });
  return { experimentId: command.lab.id, data };
}
