import { EXPERIMENTS } from '../src/experiments/registry.js';
import { describe, expect, it } from 'vitest';
import { topicIds } from './support/curriculum.js';
import { CLI_LAB_IDS, resolveLabChoice, parseCommand, executeCommand, menu } from '../src/cli-labs.js';

describe('CLI lab names', () => {
  it('maps every name to a distinct menu entry and a real dashboard lab', () => {
    const dashboard = new Set(topicIds);
    const numbers = Object.values(CLI_LAB_IDS);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(numbers.map(Number).sort((a, b) => a - b)).toEqual(Array.from({ length: topicIds.length }, (_, i) => i + 1));
    for (const id of Object.keys(CLI_LAB_IDS)) expect(dashboard.has(id), id).toBe(true);
  });

  it('accepts numbers, names in any case, and rejects unknown input', () => {
    expect(resolveLabChoice('24')).toBe('24');
    expect(resolveLabChoice(' Merkle-Anti-Entropy ')).toBe('24');
    expect(resolveLabChoice('event-loop')).toBe('1');
    expect(resolveLabChoice('no-such-lab')).toBeNull();
    expect(resolveLabChoice('__proto__')).toBeNull();
    expect(resolveLabChoice('constructor')).toBeNull();
  });
});

it('lists the whole registry and preserves the original numbering', async () => {
  expect(await executeCommand(parseCommand(['--list', '--json']))).toEqual(menu);
  expect(menu.map(row => row.id).sort()).toEqual([...EXPERIMENTS.keys()].sort());
  expect(menu[28].id).toBe('wal-durability');
  expect(parseCommand(['20', '--param', 'readQuorum=2', '--json'])).toMatchObject({
    lab: { id: 'replication-quorums' }, params: { readQuorum: 2 }, json: true,
  });
});

for (const lab of EXPERIMENTS.values()) {
  if (lab.deterministic) it('runs ' + lab.id + ' through the CLI', async () => {
    const result = await executeCommand(parseCommand([lab.id, '--json']));
    expect(JSON.parse(JSON.stringify(result))).toMatchObject({ experimentId: lab.id, data: expect.anything() });
  });
}

it('rejects invalid choices, duplicate fields, cross-lab controls and invalid ranges', () => {
  for (const args of [
    ['999'], ['--json'], ['--list', '20'], ['20', '--param'], ['20', '--unknown'],
    ['20', '--param', 'readQuorum=2', '--param', 'readQuorum=1'],
    ['20', '--param', 'limit=10'], ['20', '--param', 'readQuorum=0'],
    ['consensus-quorum', '--param', 'clusterSize=4'],
  ]) expect(() => parseCommand(args), args.join(' ')).toThrow();
});
