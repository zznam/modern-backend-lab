import { describe, expect, it } from 'vitest';
import { InputError } from '../src/http-validation.js';
import { labs } from '../src/playground/labs.js';
import type { Command, Lab } from '../src/playground/model.js';
import { prng } from '../src/shared/random.js';

const SEQUENCES = 500;
const LENGTH = 40;

function randomCommand(lab: Lab, random: () => number): Command {
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)];
  const operation = pick(lab.actions);
  return { action: operation.id, args: Object.fromEntries(operation.fields.map(field => {
    if (field.type === 'choice') return [field.key, pick(field.choices)];
    // A few repeated names make operations meet the same key, node or transaction.
    if (field.type === 'text') return [field.key, pick([field.default, field.default, 'a', 'b', '__proto__', 'x'.repeat(field.maxLength)])];
    const near = [field.min, field.max, field.default, field.min + 1, field.min + 2].filter(value => value <= field.max);
    return [field.key, random() < 0.7 ? pick(near) : field.min + Math.floor(random() * (field.max - field.min + 1))];
  })) };
}

function nonFinite(value: unknown): boolean {
  if (typeof value === 'number') return !Number.isFinite(value);
  return typeof value === 'object' && value !== null && Object.values(value).some(nonFinite);
}

/** Applies commands in one session, skipping rejected ones as a learner would. */
function run(lab: Lab, commands: Command[]) {
  const session = lab.start();
  const accepted: Command[] = [];
  let state = lab.initial();
  try {
    for (const command of commands) {
      try {
        const step = session.apply(command);
        state = step.state;
        accepted.push(command);
        if (step.violations) throw new Error(`Broken invariant: ${step.violations.join('; ')}`);
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
      }
      if (nonFinite(state)) throw new Error('The state contains a number that is not finite');
    }
    // Replaying only the accepted commands must agree, or a rejected one changed something.
    const clean = lab.start();
    let expected = lab.initial();
    for (const command of accepted) expected = clean.apply(command).state;
    if (JSON.stringify(expected) !== JSON.stringify(state)) throw new Error('A rejected operation changed the state');
    return { accepted, state };
  } catch (error) {
    return { accepted, state, failure: error as Error };
  }
}

/** Removes commands one at a time for as long as the sequence still fails. */
function shrink(lab: Lab, commands: Command[]) {
  let shortest = commands;
  for (let index = commands.length - 1; index >= 0; index--) {
    const candidate = shortest.filter((_, position) => position !== index);
    if (run(lab, candidate).failure) shortest = candidate;
  }
  return shortest;
}

describe('random simulator timelines', () => {
  it.each(labs.map(lab => [lab.id, lab] as const))('%s survives any order of operations', (_id, lab) => {
    const reached = new Set<string>();
    for (let seed = 1; seed <= SEQUENCES; seed++) {
      const random = prng(seed);
      // Half the runs continue from part of the guided example, which reaches states random orders rarely do.
      const start = seed % 2 ? lab.example.slice(0, 1 + Math.floor(random() * lab.example.length)) : [];
      const commands = [...start, ...Array.from({ length: LENGTH }, () => randomCommand(lab, random))];
      const result = run(lab, commands);
      if (result.failure) {
        const shortest = shrink(lab, commands);
        throw new Error(`Seed ${seed}: ${run(lab, shortest).failure?.message}\n${JSON.stringify(shortest)}`, { cause: result.failure });
      }
      for (const command of result.accepted) reached.add(command.action);
    }
    // Without this, a generator that only produces rejected commands would pass.
    expect([...reached].sort()).toEqual(lab.actions.map(operation => operation.id).sort());
  }, 20_000);
});
