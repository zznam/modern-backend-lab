import { describe, expect, it } from 'vitest';
import { topicIds } from './support/curriculum.js';
import { CLI_LAB_IDS, resolveLabChoice } from '../src/cli-labs.js';

describe('CLI lab names', () => {
  it('maps every name to a distinct menu entry 1–29 and a real dashboard lab', () => {
    const dashboard = new Set(topicIds);
    const numbers = Object.values(CLI_LAB_IDS);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(numbers.map(Number).sort((a, b) => a - b)).toEqual(Array.from({ length: 29 }, (_, i) => i + 1));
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
