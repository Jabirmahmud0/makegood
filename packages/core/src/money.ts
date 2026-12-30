/**
 * 3-letter uppercase ISO 4217 currency code (e.g., "USD", "EUR", "JPY").
 */
export type CurrencyCode = string;

/**
 * Money represented as a whole number in the smallest currency unit
 * (for example, cents for USD or whole yen for JPY) plus its currency code.
 */
export interface Money {
  readonly amount: number;
  readonly currency: CurrencyCode;
}

const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/;

export class CurrencyMismatchError extends Error {
  readonly leftCurrency: CurrencyCode;
  readonly rightCurrency: CurrencyCode;

  constructor(leftCurrency: CurrencyCode, rightCurrency: CurrencyCode) {
    super(`Currency mismatch: cannot combine ${leftCurrency} and ${rightCurrency}`);
    this.name = "CurrencyMismatchError";
    this.leftCurrency = leftCurrency;
    this.rightCurrency = rightCurrency;
  }
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function assertValidCurrency(currency: CurrencyCode): void {
  if (!CURRENCY_CODE_PATTERN.test(currency)) {
    throw new RangeError(
      `Invalid currency code "${currency}": expected a 3-letter uppercase ISO 4217 code`,
    );
  }
}

function assertValidAmount(amount: number, label: string): void {
  if (!Number.isSafeInteger(amount)) {
    throw new RangeError(
      `${label} (${String(amount)}) must be a safe integer in the smallest currency unit`,
    );
  }
}

function assertValidMoney(money: Money): void {
  assertValidAmount(money.amount, "money.amount");
  assertValidCurrency(money.currency);
}

function assertSameCurrency(a: Money, b: Money): void {
  if (a.currency !== b.currency) {
    throw new CurrencyMismatchError(a.currency, b.currency);
  }
}

export function createMoney(amount: number, currency: CurrencyCode): Money {
  assertValidAmount(amount, "amount");
  assertValidCurrency(currency);
  return { amount: normalizeZero(amount), currency };
}

export function zeroMoney(currency: CurrencyCode): Money {
  return createMoney(0, currency);
}

export function addMoney(a: Money, b: Money): Money {
  assertValidMoney(a);
  assertValidMoney(b);
  assertSameCurrency(a, b);

  const sum = a.amount + b.amount;
  assertValidAmount(sum, "sum");
  return { amount: normalizeZero(sum), currency: a.currency };
}

export function subtractMoney(a: Money, b: Money): Money {
  assertValidMoney(a);
  assertValidMoney(b);
  assertSameCurrency(a, b);

  const difference = a.amount - b.amount;
  assertValidAmount(difference, "difference");
  return { amount: normalizeZero(difference), currency: a.currency };
}

/**
 * Multiplies a money value by a non-negative whole-number item quantity.
 * Fractional rates (discounts, tax) belong to basis-point percentage math, not quantity multiplication.
 */
export function multiplyMoney(money: Money, quantity: number): Money {
  assertValidMoney(money);
  if (!Number.isSafeInteger(quantity) || quantity < 0) {
    throw new RangeError(`quantity (${String(quantity)}) must be a non-negative safe integer`);
  }

  const product = money.amount * quantity;
  assertValidAmount(product, "product");
  return { amount: normalizeZero(product), currency: money.currency };
}

export function compareMoney(a: Money, b: Money): -1 | 0 | 1 {
  assertValidMoney(a);
  assertValidMoney(b);
  assertSameCurrency(a, b);

  if (a.amount < b.amount) {
    return -1;
  }
  if (a.amount > b.amount) {
    return 1;
  }
  return 0;
}

export function isEqualMoney(a: Money, b: Money): boolean {
  return compareMoney(a, b) === 0;
}

export function minMoney(a: Money, b: Money): Money {
  return compareMoney(a, b) <= 0
    ? createMoney(a.amount, a.currency)
    : createMoney(b.amount, b.currency);
}

export function maxMoney(a: Money, b: Money): Money {
  return compareMoney(a, b) >= 0
    ? createMoney(a.amount, a.currency)
    : createMoney(b.amount, b.currency);
}
