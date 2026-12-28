import { InputError, integerInput, objectInput } from '../http-validation.js';

export const MAX_STEPS = 60;
const TEXT_LIMIT = 64;
type Args = Record<string, string | number>;
export interface Command { action: string; args?: Args }

type Field =
  | { key: string; label: string; type: 'text'; default: string; maxLength: number }
  | { key: string; label: string; type: 'integer'; default: number; min: number; max: number }
  | { key: string; label: string; type: 'choice'; default: string; choices: string[] };

export function textField(key: string, label: string, defaultValue: string): Field {
  return { key, label, type: 'text', default: defaultValue, maxLength: TEXT_LIMIT };
}
export function intField(key: string, label: string, defaultValue: number, min: number, max: number): Field {
  return { key, label, type: 'integer', default: defaultValue, min, max };
}
export function choiceField(key: string, label: string, defaultValue: string, choices: string[]): Field {
  return { key, label, type: 'choice', default: defaultValue, choices };
}
export function reject(message: string): never {
  throw new InputError(message);
}

interface Operation {
  id: string;
  title: string;
  description: string;
  fields: Field[];
}
interface Transition<S> extends Operation { apply: (state: S, args: Args) => string }
export function action<S>(id: string, title: string, description: string, fields: Field[], apply: Transition<S>['apply']): Transition<S> {
  return { id, title, description, fields, apply };
}

/** A property that must hold after every accepted operation. `before` is the state it started from. */
export interface Rule<S> { name: string; holds: (state: S, before: S) => boolean }
export function rule<S>(name: string, holds: Rule<S>['holds']): Rule<S> {
  return { name, holds };
}

interface LabInfo {
  id: string;
  title: string;
  area: string;
  description: string;
  example: Command[];
}
interface Step {
  action: string;
  args: Args;
  observation: string;
  state: unknown;
  /** Names of broken invariants. Absent when all of them hold. */
  violations?: string[];
}
// Only replay() owns every step until the session ends. Interactive callers can edit a returned step.
const privateReplay = Symbol('private replay');
export interface Lab extends LabInfo {
  actions: Operation[];
  invariants: string[];
  initial: () => unknown;
  start: (mode?: typeof privateReplay) => { apply: (command: unknown) => Step };
}

function readArgs(fields: Field[], supplied: unknown): Args {
  const args = objectInput(supplied, 'Operation inputs');
  if (Object.keys(args).some(key => !fields.some(field => field.key === key))) reject('Unknown operation input');
  return Object.fromEntries(fields.map(field => {
    const value = Object.hasOwn(args, field.key) ? args[field.key] : field.default;
    if (field.type === 'integer') return [field.key, integerInput(value, field.label, field.min, field.max)];
    if (typeof value !== 'string') reject(`${field.label} must be text`);
    if (field.type === 'choice' && !field.choices.includes(value)) reject(`Choose a listed option for ${field.label}`);
    if (field.type === 'text' && (!value.trim() || value.length > field.maxLength)) {
      reject(`${field.label} must contain 1–${field.maxLength} characters`);
    }
    return [field.key, value.trim()];
  }));
}

interface LabDefinition<S> extends LabInfo {
  initial: () => S;
  actions: Transition<S>[];
  invariants: Rule<S>[];
  /** Optional for large models. A snapshot must share no mutable data with its source. */
  copyState?: (state: S) => S;
}

export function defineLab<S>({ copyState = structuredClone, ...config }: LabDefinition<S>): Lab {
  const lookup = new Map(config.actions.map(operation => [operation.id, operation]));
  return {
    ...config,
    actions: config.actions.map(({ apply, ...metadata }) => metadata),
    invariants: config.invariants.map(invariant => invariant.name),
    start(mode) {
      let state = config.initial();
      return {
        apply(raw) {
          const command = objectInput(raw, 'Command');
          if (Object.keys(command).some(key => key !== 'action' && key !== 'args')) reject('Unknown command property');
          const operation = lookup.get(command.action);
          if (!operation) reject('Unknown operation');
          const args = readArgs(operation.fields, command.args === undefined ? {} : command.args);
          // A rejected command can throw after writing. Only publish a completed transition.
          const draft = copyState(state);
          const observation = operation.apply(draft, args);
          const violations = config.invariants.filter(invariant => !invariant.holds(draft, state)).map(invariant => invariant.name);
          // During replay the next command already copies its input, so one snapshot per step suffices.
          state = mode === privateReplay ? draft : copyState(draft);
          return { action: operation.id, args, observation, state: draft, ...(violations.length ? { violations } : {}) };
        },
      };
    },
  };
}

export function replay(lab: Lab, commands: unknown) {
  if (!Array.isArray(commands) || commands.length > MAX_STEPS) reject(`Provide an array of up to ${MAX_STEPS} commands`);
  const session = lab.start(privateReplay);
  const steps: Step[] = [];
  let bytes = 0;
  for (const command of commands) {
    try {
      const step = session.apply(command);
      bytes += Buffer.byteLength(JSON.stringify(step));
      if (bytes > 1_500_000) reject('This timeline is too large. Start a shorter run.');
      steps.push(step);
    } catch (error) {
      if (error instanceof InputError) reject(`Step ${steps.length + 1}: ${error.message}`);
      throw error;
    }
  }
  return { steps, state: steps.length ? steps[steps.length - 1].state : lab.initial() };
}
