import { describe, expect, it } from 'vitest';
import { InputError } from '../src/http-validation.js';
import { searchCalculators } from '../src/workbench/search.js';

const calculators = new Map(searchCalculators.map(calculator => [calculator.id, calculator]));
type Example = [string, Record<string, number>, number];

const worked: Example[] = [
  ['search-bm25', { documents: 10, documentFrequency: 5, frequency: 3, length: 40, meanLength: 20, k1: 1, b: 0.5 }, 0.9241962407465937],
  ['search-dirichlet-term', { frequency: 4, length: 20, background: 0.05, mu: 80 }, 0.08],
  ['search-rrf', { lexicalRank: 1, vectorRank: 2, constant: 1 }, 5 / 6],
  ['search-heaps-vocabulary', { observedTokens: 1000, observedTypes: 400, targetTokens: 9000, exponent: 0.5 }, 1200],
  ['search-shingle-postings', { documents: 2, tokens: 6, minimum: 2, maximum: 4 }, 24],
  ['search-gamma-gap', { previous: 128, current: 143 }, 7],
  ['search-fbeta', { tp: 3, fp: 2, fn: 5, beta: 2 }, 15 / 37],
  ['search-ndcg-three', { first: 0, second: 2, third: 1, idealFirst: 2, idealSecond: 1, idealThird: 0 }, 0.6590018048024133],
  ['search-average-precision', { relevant: 4, rank1: 2, rank2: 5, rank3: 6 }, 0.35],
  ['search-mrr-three', { first: 2, second: 4, third: 3, missed: 1 }, 0.5],
  ['search-kendall-ranks', { items: 5, inversions: 3 }, 0.4],
  ['search-judge-kappa', { bothYes: 30, onlyA: 10, onlyB: 5, bothNo: 15 }, 0.47058823529411764],
  ['search-vector-cosine', { ax: 1, ay: 2, az: 2, bx: 2, by: 0, bz: 0 }, 1 / 3],
  ['search-pq-footprint', { vectors: 10, dimensions: 12, subspaces: 3, bits: 3 }, 404],
  ['search-ivf-scan-bound', { vectors: 23, lists: 5, probes: 4 }, 19],
  ['search-angular-lsh', { cosine: 0, bits: 2, tables: 2 }, 43.75],
  ['search-hnsw-links', { vectors: 300, neighbors: 4, idBytes: 4 }, 11_200],
  ['search-kmeans-work', { samples: 4000, centroids: 20, dimensions: 16, iterations: 5 }, 0.0188],
];

function calculate(id: string, overrides: Record<string, number>) {
  const calculator = calculators.get(id)!;
  const defaults = Object.fromEntries(calculator.inputs.map(input => [input.key, input.default]));
  return calculator.calculate({ ...defaults, ...overrides });
}

describe('search engineering workbench', () => {
  it('has a worked result per distinct calculator, with valid example values and every input represented', () => {
    expect(calculators.size).toBe(18);
    expect(new Set(worked.map(([id]) => id))).toEqual(new Set(calculators.keys()));
    expect(new Set(searchCalculators.map(item => item.group)).size).toBe(3);
    for (const [id, values] of worked) {
      const calc = calculators.get(id)!;
      expect(Object.keys(values).sort()).toEqual(calc.inputs.map(input => input.key).sort());
      for (const input of calc.inputs) {
        expect(values[input.key]).toBeGreaterThanOrEqual(input.min);
        expect(values[input.key]).toBeLessThanOrEqual(input.max);
      }
      expect(Number.isFinite(calculate(id, {}))).toBe(true);
    }
  });

  it.each(worked)('%s calculates a worked example', (id, values, expected) => {
    expect(calculate(id, values)).toBeCloseTo(expected, 10);
  });

  it('retains representable subnormal probabilities', () => {
    expect(calculate('search-dirichlet-term', { frequency: 0, length: 0, background: 1e-321, mu: 0.001 })).toBe(1e-321);
    // The unrounded combined percentage is about 5.958277e-321, or 1206 minimum doubles after rounding.
    expect(calculate('search-angular-lsh', { cosine: -0.99996, bits: 128, tables: 4096 })).toBe(1206 * Number.MIN_VALUE);
  });

  const edges: Example[] = [
    ['search-bm25', { length: 0, frequency: 0, k1: 0, b: 1 }, 0],
    ['search-bm25', { documents: 10, documentFrequency: 5, k1: 0 }, Math.LN2],
    ['search-dirichlet-term', { length: 0, frequency: 0, background: 0.01 }, 0.01],
    ['search-dirichlet-term', { frequency: 0, background: 0 }, 0],
    ['search-rrf', { lexicalRank: 0, vectorRank: 0, constant: 0 }, 0],
    ['search-rrf', { lexicalRank: 0, vectorRank: 4, constant: 0 }, 0.25],
    ['search-heaps-vocabulary', { observedTypes: 20, exponent: 0 }, 20],
    ['search-shingle-postings', { tokens: 1 }, 0],
    ['search-shingle-postings', { tokens: 2, documents: 3, minimum: 1, maximum: 10 }, 9],
    ['search-gamma-gap', { previous: 3, current: 4 }, 1],
    ['search-gamma-gap', { previous: 128, current: 144 }, 9],
    ['search-fbeta', { tp: 0, fp: 10, fn: 0 }, 0],
    ['search-ndcg-three', { first: 2, second: 2, third: 2, idealFirst: 2, idealSecond: 2, idealThird: 2 }, 1],
    ['search-ndcg-three', { first: 0, second: 0, third: 0 }, 0],
    ['search-average-precision', { rank1: 0, rank2: 0, rank3: 0 }, 0],
    ['search-average-precision', { relevant: 1, rank1: 5, rank2: 0, rank3: 0 }, 0.2],
    ['search-mrr-three', { first: 0, second: 0, third: 0, missed: 2 }, 0],
    ['search-kendall-ranks', { items: 2, inversions: 1 }, -1],
    ['search-judge-kappa', { bothYes: 0, bothNo: 0, onlyA: 3, onlyB: 3 }, -1],
    ['search-judge-kappa', { bothYes: 4, bothNo: 8, onlyA: 0, onlyB: 0 }, 1],
    ['search-vector-cosine', { ax: 1, ay: 0, az: 0, bx: -5, by: 0, bz: 0 }, -1],
    ['search-vector-cosine', { ax: Number.MIN_VALUE, ay: Number.MIN_VALUE, az: 0, bx: 1, by: 0, bz: 0 }, Math.SQRT1_2],
    ['search-pq-footprint', { vectors: 0, dimensions: 8, subspaces: 2, bits: 2 }, 128],
    ['search-ivf-scan-bound', { vectors: 13, lists: 4, probes: 4 }, 13],
    ['search-angular-lsh', { cosine: -1 }, 0], ['search-angular-lsh', { cosine: 1 }, 100],
    ['search-hnsw-links', { vectors: 0 }, 0],
    ['search-kmeans-work', { samples: 1, centroids: 1, dimensions: 1, iterations: 1 }, 2e-9],
  ];
  it.each(edges)('%s handles boundary inputs %j', (id, values, expected) => {
    expect(calculate(id, values)).toBeCloseTo(expected, 12);
  });

  const invalid: [string, Record<string, number>][] = [
    ['search-bm25', { documents: 20, documentFrequency: 21 }], ['search-bm25', { length: 2, frequency: 3 }],
    ['search-dirichlet-term', { length: 0, frequency: 1 }], ['search-heaps-vocabulary', { observedTokens: 100, observedTypes: 103 }],
    ['search-heaps-vocabulary', { targetTokens: 999 }], ['search-shingle-postings', { minimum: 5, maximum: 3 }],
    ['search-gamma-gap', { previous: 9, current: 9 }], ['search-fbeta', { tp: 0, fp: 0, fn: 0 }],
    ['search-ndcg-three', { first: 0, second: 0, third: 0, idealFirst: 0, idealSecond: 0, idealThird: 0 }],
    ['search-ndcg-three', { idealFirst: 1, idealSecond: 2, idealThird: 0 }],
    ['search-ndcg-three', { first: 2, second: 2, third: 0, idealFirst: 3, idealSecond: 2, idealThird: 1 }],
    ['search-average-precision', { rank1: 0, rank2: 3, rank3: 0 }],
    ['search-average-precision', { rank1: 2, rank2: 2, rank3: 0 }], ['search-average-precision', { relevant: 2 }],
    ['search-mrr-three', { first: 0, second: 0, third: 0, missed: 0 }], ['search-kendall-ranks', { items: 2, inversions: 2 }],
    ['search-judge-kappa', { bothYes: 3, bothNo: 0, onlyA: 0, onlyB: 0 }],
    ['search-judge-kappa', { bothYes: 0, bothNo: 0, onlyA: 0, onlyB: 0 }],
    ['search-vector-cosine', { ax: 0, ay: 0, az: 0 }], ['search-vector-cosine', { bx: 0, by: 0, bz: 0 }],
    ['search-pq-footprint', { dimensions: 9, subspaces: 4 }], ['search-ivf-scan-bound', { lists: 5, probes: 6 }],
    ['search-ivf-scan-bound', { vectors: 4, lists: 5 }], ['search-kmeans-work', { samples: 40, centroids: 41 }],
  ];
  it.each(invalid)('%s rejects inconsistent or undefined inputs %j', (id, values) => {
    expect(() => calculate(id, values)).toThrow(InputError);
  });
});
