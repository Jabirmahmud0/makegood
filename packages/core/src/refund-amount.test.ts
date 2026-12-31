import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createMoney, CurrencyMismatchError, zeroMoney } from "./money.js";
import { calculateLineRefund } from "./refund-amount.js";

const CURRENCIES = ["USD", "EUR", "JPY", "GBP"] as const;

describe("Overcharge and undercharge amounts by quantity", () => {
  it("passes Example A: overcharge of $110 vs $100 for quantity 2 owes $20.00", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
    });

    expect(result).toEqual({
      kind: "overcharge",
      unitDifference: createMoney(1_000, "USD"),
      owedToCustomer: createMoney(2_000, "USD"),
      merchantLoss: zeroMoney("USD"),
    });
  });

  it("passes Example H: undercharge of $10 vs $100 for quantity 1 owes $0.00 with $90.00 merchant loss", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(1_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 1,
    });

    expect(result).toEqual({
      kind: "undercharge",
      unitDifference: createMoney(-9_000, "USD"),
      owedToCustomer: zeroMoney("USD"),
      merchantLoss: createMoney(9_000, "USD"),
    });
  });

  it("scales undercharge merchant loss by quantity while keeping owedToCustomer at 0", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(1_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 3,
    });

    expect(result).toEqual({
      kind: "undercharge",
      unitDifference: createMoney(-9_000, "USD"),
      owedToCustomer: zeroMoney("USD"),
      merchantLoss: createMoney(27_000, "USD"),
    });
  });

  it("handles zero-decimal currencies such as Japanese yen", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(1_100, "JPY"),
      intendedUnitPrice: createMoney(1_000, "JPY"),
      quantity: 1,
    });

    expect(result).toEqual({
      kind: "overcharge",
      unitDifference: createMoney(100, "JPY"),
      owedToCustomer: createMoney(100, "JPY"),
      merchantLoss: zeroMoney("JPY"),
    });
  });

  it("owes nothing when charged price equals intended price or quantity is 0", () => {
    expect(
      calculateLineRefund({
        unitPriceCharged: createMoney(10_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        quantity: 2,
      }),
    ).toEqual({
      kind: "none",
      unitDifference: zeroMoney("USD"),
      owedToCustomer: zeroMoney("USD"),
      merchantLoss: zeroMoney("USD"),
    });

    expect(
      calculateLineRefund({
        unitPriceCharged: createMoney(11_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        quantity: 0,
      }),
    ).toEqual({
      kind: "none",
      unitDifference: createMoney(1_000, "USD"),
      owedToCustomer: zeroMoney("USD"),
      merchantLoss: zeroMoney("USD"),
    });
  });

  it("rejects mismatched currencies, negative prices, and invalid quantities", () => {
    expect(() =>
      calculateLineRefund({
        unitPriceCharged: createMoney(11_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "EUR"),
        quantity: 1,
      }),
    ).toThrow(CurrencyMismatchError);

    expect(() =>
      calculateLineRefund({
        unitPriceCharged: createMoney(-100, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        quantity: 1,
      }),
    ).toThrow(RangeError);

    expect(() =>
      calculateLineRefund({
        unitPriceCharged: createMoney(11_000, "USD"),
        intendedUnitPrice: createMoney(-100, "USD"),
        quantity: 1,
      }),
    ).toThrow(RangeError);

    expect(() =>
      calculateLineRefund({
        unitPriceCharged: createMoney(11_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        quantity: -1,
      }),
    ).toThrow(RangeError);

    expect(() =>
      calculateLineRefund({
        unitPriceCharged: createMoney(11_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        quantity: 1.5,
      }),
    ).toThrow(RangeError);
  });

  describe("properties", () => {
    it("never produces negative amounts and conserves owed - loss = (charged - intended) * quantity", async () => {
      await fc.assert(
        fc.property(
          fc.constantFrom(...CURRENCIES),
          fc.integer({ min: 0, max: 10_000_000 }),
          fc.integer({ min: 0, max: 10_000_000 }),
          fc.integer({ min: 0, max: 1_000 }),
          (currency, charged, intended, quantity) => {
            const result = calculateLineRefund({
              unitPriceCharged: createMoney(charged, currency),
              intendedUnitPrice: createMoney(intended, currency),
              quantity,
            });

            expect(result.owedToCustomer.amount).toBeGreaterThanOrEqual(0);
            expect(result.merchantLoss.amount).toBeGreaterThanOrEqual(0);
            expect(result.owedToCustomer.amount > 0 && result.merchantLoss.amount > 0).toBe(false);

            if (charged === intended || quantity === 0) {
              expect(result.kind).toBe("none");
              expect(result.owedToCustomer.amount).toBe(0);
              expect(result.merchantLoss.amount).toBe(0);
            }

            const expectedSigned = (charged - intended) * quantity;
            expect(result.owedToCustomer.amount - result.merchantLoss.amount).toBe(
              expectedSigned === 0 ? 0 : expectedSigned,
            );
          },
        ),
      );
    });
  });
});
