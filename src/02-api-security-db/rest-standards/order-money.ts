// The lab supports a small set of currencies with zero, two or three decimal places.
const units = { USD: 100, EUR: 100, GBP: 100, SGD: 100, JPY: 1, VND: 1, KWD: 1000 };
export const orderCurrencies = Object.keys(units);
export type Currency = keyof typeof units;

// Leave enough precision for the legacy numeric amount to round-trip for every scale.
export const maxAmountMinor = 999_999_999_999_999;

export interface PriceInput {
  amount?: number;
  amountMinor?: number;
  currency?: string;
}

export function orderPrice({ amount, amountMinor, currency = 'USD' }: PriceInput) {
  if (typeof currency !== 'string' || !Object.hasOwn(units, currency)) {
    throw new Error(`422 Unprocessable: currency must be one of ${orderCurrencies.join(', ')}`);
  }
  const code = currency as Currency;
  const scale = units[code];
  if ((amount === undefined) === (amountMinor === undefined)) {
    throw new Error('422 Unprocessable: provide exactly one of amount or amountMinor');
  }
  // Multiplication alone is inexact (e.g. 0.29 * 100). Require the reverse
  // conversion to reproduce the input exactly so extra decimals never round away.
  if (amount !== undefined) {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || Math.round(amount * scale) / scale !== amount) {
      throw new Error(`422 Unprocessable: amount must be a finite number in whole minor units of ${code}`);
    }
    amountMinor = Math.round(amount * scale);
  }
  if (typeof amountMinor !== 'number' || !Number.isSafeInteger(amountMinor) || amountMinor < 1 || amountMinor > maxAmountMinor) {
    throw new Error(`422 Unprocessable: amountMinor must be an integer between 1 and ${maxAmountMinor}`);
  }
  return { currency: code, amountMinor, amount: amountMinor / scale };
}
