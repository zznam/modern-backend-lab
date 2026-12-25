import { expect, it } from 'vitest';
import { maxAmountMinor, orderCurrencies, orderPrice } from '../src/02-api-security-db/rest-standards/order-money.js';
import { OrderDatabase } from '../src/02-api-security-db/rest-standards/rest-controller.js';

it('round trips every supported currency and sums exact integer units', () => {
  for (const currency of orderCurrencies) {
    for (const amountMinor of [1, 29, 101, 9999, maxAmountMinor]) {
      const price = orderPrice({ amountMinor, currency });
      expect(orderPrice({ amount: price.amount, currency })).toEqual(price);
    }
  }
  for (let cents = 1; cents <= 1000; cents++) {
    const left = orderPrice({ amount: cents / 100 });
    const right = orderPrice({ amount: (1001 - cents) / 100 });
    expect(left.amountMinor + right.amountMinor).toBe(1001);
  }
});

it('normalizes equivalent writes before idempotency checks', () => {
  const db = new OrderDatabase();
  const customerName = 'Jin';
  const original = db.createOrder({ customerName, amount: 0.29 }, 'pay');
  expect(original.order).toMatchObject({ amountMinor: 29, currency: 'USD' });
  expect(db.createOrder({ customerName, amountMinor: 29, currency: 'USD' }, 'pay'))
    .toMatchObject({ order: original.order, idempotentReplay: true });
  expect(() => db.createOrder({ customerName, amountMinor: 29, currency: 'EUR' }, 'pay')).toThrow('422');
  expect(db.getById('ord_000001')).toMatchObject({ amount: 11.5, amountMinor: 1150, currency: 'USD' });
});

it('rejects fractional minor units, invalid currencies and ambiguous representations', () => {
  for (const input of [{ amount: 0.001 }, { amount: 1.1, currency: 'JPY' }, { amountMinor: 1.2 },
    { amountMinor: maxAmountMinor + 1 }, { amount: 1, amountMinor: 100 }, { currency: 'other', amount: 1 }]) {
    expect(() => orderPrice(input)).toThrow('422');
  }
});
