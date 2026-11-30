export interface CalculatorInput {
  key: string;
  label: string;
  unit: string;
  min: number;
  max: number;
  default: number;
  integer?: boolean;
}

export interface Calculator {
  id: string;
  name: string;
  group: string;
  description: string;
  inputs: CalculatorInput[];
  output: { label: string; unit: string };
  assumption: string;
  calculate: (values: Record<string, number>) => number;
}
