import type { Calculator, CalculatorInput } from './types.js';

export function field(
  key: string, label: string, unit: string, initial: number, min: number, max: number,
): CalculatorInput {
  return { key, label, unit, default: initial, min, max };
}

export function count(
  key: string, label: string, unit: string, initial: number, min = 0, max = 1_000_000,
): CalculatorInput {
  return { ...field(key, label, unit, initial, min, max), integer: true };
}

export function section(group: string) {
  return (
    id: string, name: string, description: string, inputs: CalculatorInput[],
    label: string, unit: string, calculate: Calculator['calculate'], assumption: string,
  ): Calculator => ({ id, name, group, description, inputs, output: { label, unit }, calculate, assumption });
}
