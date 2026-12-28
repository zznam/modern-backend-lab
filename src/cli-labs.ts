import { randomUUID } from 'node:crypto';
import { EXPERIMENTS, experimentFields } from './experiments/registry.js';
import { EXPERIMENT_PARAM_BOUNDS, experimentInput, InputError } from './http-validation.js';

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
  let help = false;
  let check = false;
  let search: string | undefined;
  let track: number | undefined;
  let json = false;
  const raw = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') json = true;
    else if (arg === '--list') list = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--check') check = true;
    else if (arg === '--search') {
      const term = args[++i]?.trim();
      if (search || !term || term.startsWith('-')) throw new InputError('Expected one search term after --search');
      search = term.toLowerCase();
    } else if (arg === '--track') {
      const value = args[++i] ?? '';
      if (track || !/^[1-5]$/.test(value)) throw new InputError('Expected one track number from 1 to 5');
      track = Number(value);
    } else if (arg === '--param') {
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
    if (choice || raw.size || help || check) throw new InputError('--list cannot run a lab');
    const rows = menu.filter(row => (!track || EXPERIMENTS.get(row.id)!.track === track)
      && (!search || [row.id, row.title, ...row.fields].some(value => value.toLowerCase().includes(search))));
    return { list: true, json, rows } as const;
  }
  if (search || track) throw new InputError('Use --list with --search or --track');
  if (help && (check || raw.size)) throw new InputError('Help does not accept --check or --param');
  if (help && !choice) return { list: false, json, usage: [
    'npm run lab -- --list [--search term] [--track 1-5] [--json]',
    'npm run lab -- <id or number> --help [--json]',
    'npm run lab -- <id or number> [--param name=value]... [--check] [--json]',
    'Use --check to validate inputs without running the experiment.',
  ].join('\n') } as const;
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
  return { list: false, json, lab, params, help, check } as const;
}

export async function executeCommand(command: ReturnType<typeof parseCommand>) {
  if (command.list) return command.rows;
  if (command.usage !== undefined) return { usage: command.usage };
  const { lab } = command;
  if (command.help) {
    const inputs = experimentFields(lab).map(name => {
      const bounds = EXPERIMENT_PARAM_BOUNDS[name];
      if (bounds) return { name, type: 'integer', min: bounds[0], max: bounds[1] };
      return { name, type: ['subject', 'resource', 'env'].includes(name) ? 'JSON object' : 'string' };
    });
    return { id: lab.id, title: lab.title, track: lab.track, inputs, example: 'npm run lab -- ' + lab.id + ' --check' };
  }
  if (command.check) return { experimentId: lab.id, valid: true, params: command.params };
  const data = await command.lab.run(command.params, { correlationId: randomUUID() });
  return { experimentId: command.lab.id, data };
}
