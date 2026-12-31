import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  addMoney,
  compareMoney,
  createMoney,
  CurrencyMismatchError,
  isEqualMoney,
  maxMoney,
  minMoney,
  multiplyMoney,
  subtractMoney,
  zeroMoney,
} from "./money.js";

const CURRENCIES = ["USD", "EUR", "GBP", "JPY", "CAD", "AUD"] as const;
const currencyArb = fc.constantFrom(...CURRENCIES);
// Keep generated amounts well within safe-integer bounds so sums and products stay safe.
const amountArb = fc.integer({ min: -1_000_000_000, max: 1_000_000_000 });

describe("Money", () => {
  describe("creation and validation", () => {
    it("creates money with integer minor units and currency code", () => {
      expect(createMoney(10000, "USD")).toEqual({ amount: 10000, currency: "USD" });
      expect(createMoney(1100, "JPY")).toEqual({ amount: 1100, currency: "JPY" });
      expect(createMoney(-9000, "USD")).toEqual({ amount: -9000, currency: "USD" });
      expect(zeroMoney("EUR")).toEqual({ amount: 0, currency: "EUR" });
    });

    it("normalizes negative zero to zero", () => {
      const zero = createMoney(-0, "USD");
      expect(Object.is(zero.amount, 0)).toBe(true);
    });

    it("rejects non-integer, non-finite, and unsafe amounts", () => {
      expect(() => createMoney(10.5, "USD")).toThrow(RangeError);
      expect(() => createMoney(0.1 + 0.2, "USD")).toThrow(RangeError);
      expect(() => createMoney(Number.NaN, "USD")).toThrow(RangeError);
      expect(() => createMoney(Number.POSITIVE_INFINITY, "USD")).toThrow(RangeError);
      expect(() => createMoney(Number.MAX_SAFE_INTEGER + 1, "USD")).toThrow(RangeError);
    });

    it("rejects invalid currency codes", () => {
      expect(() => createMoney(100, "")).toThrow(RangeError);
      expect(() => createMoney(100, "US")).toThrow(RangeError);
      expect(() => createMoney(100, "USDD")).toThrow(RangeError);
      expect(() => createMoney(100, "usd")).toThrow(RangeError);
      expect(() => createMoney(100, "123")).toThrow(RangeError);
    });

    it("rejects plain objects that bypass createMoney with invalid amounts", () => {
      const invalid = { amount: 12.34, currency: "USD" };
      const valid = createMoney(1000, "USD");

      expect(() => addMoney(invalid, valid)).toThrow(RangeError);
      expect(() => subtractMoney(valid, invalid)).toThrow(RangeError);
      expect(() => multiplyMoney(invalid, 2)).toThrow(RangeError);
      expect(() => compareMoney(invalid, valid)).toThrow(RangeError);
    });
  });

  describe("arithmetic", () => {
    it("adds same-currency money values", () => {
      expect(addMoney(createMoney(11000, "USD"), createMoney(500, "USD"))).toEqual(
        createMoney(11500, "USD"),
      );
      expect(addMoney(createMoney(1000, "USD"), createMoney(-1000, "USD"))).toEqual(
        zeroMoney("USD"),
      );
    });

    it("subtracts same-currency money values, including zero-decimal currencies and undercharges", () => {
      // USD overcharge: $110.00 - $100.00 = $10.00
      expect(subtractMoney(createMoney(11000, "USD"), createMoney(10000, "USD"))).toEqual(
        createMoney(1000, "USD"),
      );
      // JPY overcharge (no decimal places): 1100 - 1000 = 100
      expect(subtractMoney(createMoney(1100, "JPY"), createMoney(1000, "JPY"))).toEqual(
        createMoney(100, "JPY"),
      );
      // Undercharge: $10.00 - $100.00 = -$90.00
      expect(subtractMoney(createMoney(1000, "USD"), createMoney(10000, "USD"))).toEqual(
        createMoney(-9000, "USD"),
      );
    });

    it("multiplies by non-negative integer quantities", () => {
      expect(multiplyMoney(createMoney(1000, "USD"), 2)).toEqual(createMoney(2000, "USD"));
      expect(multiplyMoney(createMoney(1000, "USD"), 0)).toEqual(zeroMoney("USD"));
      expect(multiplyMoney(createMoney(-500, "USD"), 3)).toEqual(createMoney(-1500, "USD"));

      const negativeTimesZero = multiplyMoney(createMoney(-500, "USD"), 0);
      expect(Object.is(negativeTimesZero.amount, 0)).toBe(true);
    });

    it("rejects invalid quantities in multiplyMoney", () => {
      const tenDollars = createMoney(1000, "USD");

      expect(() => multiplyMoney(tenDollars, -1)).toThrow(RangeError);
      expect(() => multiplyMoney(tenDollars, 1.5)).toThrow(RangeError);
      expect(() => multiplyMoney(tenDollars, Number.NaN)).toThrow(RangeError);
      expect(() => multiplyMoney(tenDollars, Number.POSITIVE_INFINITY)).toThrow(RangeError);
    });

    it("rejects arithmetic results that overflow safe integers", () => {
      const max = createMoney(Number.MAX_SAFE_INTEGER, "USD");
      const one = createMoney(1, "USD");
      const min = createMoney(Number.MIN_SAFE_INTEGER, "USD");

      expect(() => addMoney(max, one)).toThrow(RangeError);
      expect(() => subtractMoney(min, one)).toThrow(RangeError);
      expect(() => multiplyMoney(max, 2)).toThrow(RangeError);
    });
  });

  describe("comparison and currency mismatch", () => {
    it("compares same-currency money values", () => {
      const a = createMoney(1000, "USD");
      const b = createMoney(2000, "USD");
      const aCopy = createMoney(1000, "USD");

      expect(compareMoney(a, b)).toBe(-1);
      expect(compareMoney(b, a)).toBe(1);
      expect(compareMoney(a, aCopy)).toBe(0);

      expect(isEqualMoney(a, aCopy)).toBe(true);
      expect(isEqualMoney(a, b)).toBe(false);
      expect(minMoney(a, b)).toEqual(a);
      expect(maxMoney(a, b)).toEqual(b);
    });

    it("throws CurrencyMismatchError whenever currencies are mixed", () => {
      const usd = createMoney(1000, "USD");
      const eur = createMoney(1000, "EUR");

      expect(() => addMoney(usd, eur)).toThrow(CurrencyMismatchError);
      expect(() => subtractMoney(usd, eur)).toThrow(CurrencyMismatchError);
      expect(() => compareMoney(usd, eur)).toThrow(CurrencyMismatchError);
      expect(() => isEqualMoney(usd, eur)).toThrow(CurrencyMismatchError);
      expect(() => minMoney(usd, eur)).toThrow(CurrencyMismatchError);
      expect(() => maxMoney(usd, eur)).toThrow(CurrencyMismatchError);
    });
  });

  describe("properties", () => {
    it("satisfies addition commutativity, identity, and subtraction inverse", async () => {
      await fc.assert(
        fc.property(currencyArb, amountArb, amountArb, (currency, x, y) => {
          const a = createMoney(x, currency);
          const b = createMoney(y, currency);
          const zero = zeroMoney(currency);

          expect(addMoney(a, b)).toEqual(addMoney(b, a));
          expect(addMoney(a, zero)).toEqual(a);
          expect(subtractMoney(addMoney(a, b), b)).toEqual(a);
        }),
      );
    });

    it("distributes quantity multiplication over addition", async () => {
      await fc.assert(
        fc.property(
          currencyArb,
          amountArb,
          amountArb,
          fc.integer({ min: 0, max: 1_000 }),
          (currency, x, y, qty) => {
            const a = createMoney(x, currency);
            const b = createMoney(y, currency);

            expect(multiplyMoney(addMoney(a, b), qty)).toEqual(
              addMoney(multiplyMoney(a, qty), multiplyMoney(b, qty)),
            );
          },
        ),
      );
    });

    it("orders values antisymmetrically and preserves min/max bounds", async () => {
      await fc.assert(
        fc.property(currencyArb, amountArb, amountArb, (currency, x, y) => {
          const a = createMoney(x, currency);
          const b = createMoney(y, currency);

          expect(compareMoney(a, a)).toBe(0);
          const reversed = compareMoney(b, a);
          expect(compareMoney(a, b)).toBe(reversed === 0 ? 0 : -reversed);

          const lo = minMoney(a, b);
          const hi = maxMoney(a, b);
          expect(compareMoney(lo, hi)).toBeLessThanOrEqual(0);
        }),
      );
    });

    it("always throws CurrencyMismatchError for any two distinct currencies", async () => {
      await fc.assert(
        fc.property(
          currencyArb,
          currencyArb,
          amountArb,
          amountArb,
          (leftCurrency, rightCurrency, x, y) => {
            fc.pre(leftCurrency !== rightCurrency);
            const left = createMoney(x, leftCurrency);
            const right = createMoney(y, rightCurrency);

            expect(() => addMoney(left, right)).toThrow(CurrencyMismatchError);
            expect(() => subtractMoney(left, right)).toThrow(CurrencyMismatchError);
            expect(() => compareMoney(left, right)).toThrow(CurrencyMismatchError);
          },
        ),
      );
    });
  });
});
