import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createMoney, subtractMoney, zeroMoney } from "./money.js";
import {
  applyBasisPoints,
  BASIS_POINTS_PER_HUNDRED_PERCENT,
  createBasisPoints,
  divideRoundHalfUp,
} from "./percentage.js";

const CURRENCIES = ["USD", "EUR", "JPY", "GBP"] as const;
const currencyArb = fc.constantFrom(...CURRENCIES);
const amountArb = fc.integer({ min: -1_000_000_000, max: 1_000_000_000 });
const bpsArb = fc.integer({ min: 0, max: 50_000 });

describe("Percentage and rounding rules", () => {
  describe("createBasisPoints", () => {
    it("accepts non-negative integer basis points and normalizes -0", () => {
      expect(createBasisPoints(0)).toBe(0);
      expect(Object.is(createBasisPoints(-0), 0)).toBe(true);
      expect(createBasisPoints(1)).toBe(1);
      expect(createBasisPoints(800)).toBe(800);
      expect(createBasisPoints(1_000)).toBe(1_000);
      expect(createBasisPoints(10_000)).toBe(10_000);
      expect(createBasisPoints(15_000)).toBe(15_000);
    });

    it("rejects negative, fractional, and non-finite basis points", () => {
      expect(() => createBasisPoints(-1)).toThrow(RangeError);
      expect(() => createBasisPoints(10.5)).toThrow(RangeError);
      expect(() => createBasisPoints(Number.NaN)).toThrow(RangeError);
      expect(() => createBasisPoints(Number.POSITIVE_INFINITY)).toThrow(RangeError);
      expect(() => createBasisPoints(Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError);
    });
  });

  describe("divideRoundHalfUp", () => {
    it("rounds .5 ties up (away from zero) and values below .5 toward zero", () => {
      // 22.5 -> 23
      expect(divideRoundHalfUp(45n, 2n)).toBe(23n);
      expect(divideRoundHalfUp(225_000n, 10_000n)).toBe(23n);

      // Just below and above the midpoint
      expect(divideRoundHalfUp(224_999n, 10_000n)).toBe(22n);
      expect(divideRoundHalfUp(225_001n, 10_000n)).toBe(23n);

      // Odd denominator
      expect(divideRoundHalfUp(1n, 3n)).toBe(0n);
      expect(divideRoundHalfUp(2n, 3n)).toBe(1n);

      // Symmetric on negative values
      expect(divideRoundHalfUp(-45n, 2n)).toBe(-23n);
      expect(divideRoundHalfUp(-224_999n, 10_000n)).toBe(-22n);
      expect(divideRoundHalfUp(0n, 10_000n)).toBe(0n);
    });

    it("rejects zero or negative denominators", () => {
      expect(() => divideRoundHalfUp(100n, 0n)).toThrow(RangeError);
      expect(() => divideRoundHalfUp(100n, -10n)).toThrow(RangeError);
    });
  });

  describe("applyBasisPoints", () => {
    it("passes the build-plan rounding examples", () => {
      // Rounding note: 22.5 cents becomes 23 cents.
      expect(applyBasisPoints(createMoney(225, "USD"), createBasisPoints(1_000))).toEqual(
        createMoney(23, "USD"),
      );
      expect(applyBasisPoints(createMoney(150, "USD"), createBasisPoints(1_500))).toEqual(
        createMoney(23, "USD"),
      );

      // Example B: $20.00 overcharge with 10% discount -> $2.00 discount share, $18.00 net
      const overcharge20 = createMoney(2_000, "USD");
      expect(applyBasisPoints(overcharge20, createBasisPoints(1_000))).toEqual(
        createMoney(200, "USD"),
      );
      expect(applyBasisPoints(overcharge20, createBasisPoints(9_000))).toEqual(
        createMoney(1_800, "USD"),
      );

      // Example D: $20.00 overcharge with 8% tax added -> $1.60 tax, $21.60 total
      expect(applyBasisPoints(overcharge20, createBasisPoints(800))).toEqual(
        createMoney(160, "USD"),
      );
      expect(applyBasisPoints(overcharge20, createBasisPoints(10_800))).toEqual(
        createMoney(2_160, "USD"),
      );

      // Example I: $3.33 overcharge with 15% discount -> $0.50 discount (49.95c), $2.83 net (283.05c)
      const overcharge333 = subtractMoney(createMoney(3_663, "USD"), createMoney(3_330, "USD"));
      expect(applyBasisPoints(overcharge333, createBasisPoints(1_500))).toEqual(
        createMoney(50, "USD"),
      );
      expect(applyBasisPoints(overcharge333, createBasisPoints(8_500))).toEqual(
        createMoney(283, "USD"),
      );

      // Zero-decimal currency (JPY): 1100 charged vs 1000 intended = 100 owed; 10.5 JPY -> 11 JPY
      const jpyDiff = subtractMoney(createMoney(1_100, "JPY"), createMoney(1_000, "JPY"));
      expect(jpyDiff).toEqual(createMoney(100, "JPY"));
      expect(applyBasisPoints(jpyDiff, createBasisPoints(1_000))).toEqual(createMoney(10, "JPY"));
      expect(applyBasisPoints(createMoney(105, "JPY"), createBasisPoints(1_000))).toEqual(
        createMoney(11, "JPY"),
      );
    });

    it("handles MAX_SAFE_INTEGER at 100% without intermediate overflow and rejects overflowed outputs", () => {
      const maxMoney = createMoney(Number.MAX_SAFE_INTEGER, "USD");

      expect(applyBasisPoints(maxMoney, createBasisPoints(10_000))).toEqual(maxMoney);
      expect(() => applyBasisPoints(maxMoney, createBasisPoints(20_000))).toThrow(RangeError);
    });

    it("rejects invalid Money objects and invalid basis points", () => {
      expect(() => applyBasisPoints({ amount: 12.5, currency: "USD" }, 1_000)).toThrow(RangeError);
      expect(() => applyBasisPoints(createMoney(1_000, "USD"), -100)).toThrow(RangeError);
      expect(() => applyBasisPoints(createMoney(1_000, "USD"), 12.5)).toThrow(RangeError);
    });
  });

  describe("properties", () => {
    it("preserves 0% and 100% identities and sign symmetry", async () => {
      await fc.assert(
        fc.property(currencyArb, amountArb, bpsArb, (currency, amount, bps) => {
          const money = createMoney(amount, currency);
          const negated = createMoney(-amount, currency);

          expect(applyBasisPoints(money, 0)).toEqual(zeroMoney(currency));
          expect(applyBasisPoints(money, BASIS_POINTS_PER_HUNDRED_PERCENT)).toEqual(money);

          const applied = applyBasisPoints(money, bps);
          const appliedNegated = applyBasisPoints(negated, bps);
          expect(appliedNegated.amount).toBe(applied.amount === 0 ? 0 : -applied.amount);
        }),
      );
    });

    it("is monotonic in both non-negative amounts and basis points", async () => {
      await fc.assert(
        fc.property(
          currencyArb,
          fc.integer({ min: 0, max: 1_000_000_000 }),
          fc.integer({ min: 0, max: 1_000_000_000 }),
          bpsArb,
          bpsArb,
          (currency, a, b, bps1, bps2) => {
            const loAmount = createMoney(Math.min(a, b), currency);
            const hiAmount = createMoney(Math.max(a, b), currency);
            const loBps = Math.min(bps1, bps2);
            const hiBps = Math.max(bps1, bps2);

            expect(applyBasisPoints(loAmount, loBps).amount).toBeLessThanOrEqual(
              applyBasisPoints(hiAmount, loBps).amount,
            );
            expect(applyBasisPoints(loAmount, loBps).amount).toBeLessThanOrEqual(
              applyBasisPoints(loAmount, hiBps).amount,
            );
          },
        ),
      );
    });

    it("always stays within 0.5 minor units and rounds exact .5 ties away from zero", async () => {
      await fc.assert(
        fc.property(currencyArb, amountArb, bpsArb, (currency, amount, bps) => {
          const result = applyBasisPoints(createMoney(amount, currency), bps);
          const exactScaled = BigInt(amount) * BigInt(bps);
          const roundedScaled = BigInt(result.amount) * BigInt(BASIS_POINTS_PER_HUNDRED_PERCENT);
          const diff = roundedScaled - exactScaled;
          const absDiff = diff < 0n ? -diff : diff;

          // Rounding error can never exceed 0.5 of a smallest currency unit (5_000 / 10_000).
          expect(absDiff <= 5_000n).toBe(true);

          // On an exact half-unit tie, magnitude must round up (away from zero).
          if (absDiff === 5_000n) {
            const absRounded = roundedScaled < 0n ? -roundedScaled : roundedScaled;
            const absExact = exactScaled < 0n ? -exactScaled : exactScaled;
            expect(absRounded > absExact).toBe(true);
          }
        }),
      );
    });
  });
});
