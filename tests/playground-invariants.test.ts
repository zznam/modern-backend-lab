import { describe, expect, it } from 'vitest';
import { labs } from '../src/playground/labs.js';
import { action, defineLab, intField, replay, rule } from '../src/playground/model.js';

const wallet = defineLab<{ balance: number; paid: number }>({
  id: 'wallet', title: 'Wallet', area: 'Test', description: 'A wallet with one broken operation.', example: [],
  initial: () => ({ balance: 10, paid: 0 }),
  invariants: [
    rule('Money is conserved', s => s.balance + s.paid === 10),
    rule('Paid money never returns', (s, before) => s.paid >= before.paid),
  ],
  actions: [
    action('pay', 'Pay', 'Move money.', [intField('amount', 'Amount', 1, 1, 10)], (s, a) => {
      s.balance -= Number(a.amount); s.paid += Number(a.amount); return 'Paid.';
    }),
    action('refund', 'Refund', 'Forget to credit the wallet.', [], s => { s.paid = 0; return 'Refunded.'; }),
  ],
});

describe('simulator invariants', () => {
  it('names each broken rule at the step that broke it', () => {
    const { steps } = replay(wallet, [{ action: 'pay' }, { action: 'refund' }, { action: 'pay' }]);
    expect(steps[0]).not.toHaveProperty('violations');
    expect(steps[1].violations).toEqual(['Money is conserved', 'Paid money never returns']);
    // A rule about state keeps failing. A rule about one transition does not.
    expect(steps[2].violations).toEqual(['Money is conserved']);
  });

  it.each(labs.map(lab => [lab.id, lab] as const))('%s publishes at least two rules and its example keeps them', (_id, lab) => {
    expect(new Set(lab.invariants).size).toBeGreaterThanOrEqual(2);
    expect(replay(lab, lab.example).steps.filter(step => step.violations)).toEqual([]);
  });
});
