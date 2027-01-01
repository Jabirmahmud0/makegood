import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createMoney, CurrencyMismatchError, zeroMoney } from "./money.js";
import { createBasisPoints } from "./percentage.js";
import { calculateLineRefund, type LineDiscount } from "./refund-amount.js";

const CURRENCIES = ["USD", "EUR", "JPY", "GBP"] as const;

describe("Overcharge, undercharge, and discount refund amounts", () => {
  it("passes Example A: overcharge of $110 vs $100 for quantity 2 owes $20.00", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
    });

    expect(result).toEqual({
      kind: "overcharge",
      unitDifference: createMoney(1_000, "USD"),
      discountReduction: zeroMoney("USD"),
      owedToCustomer: createMoney(2_000, "USD"),
      merchantLoss: zeroMoney("USD"),
    });
  });

  it("passes Example B: 10% discount reduces $20.00 overcharge to $18.00", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      discounts: [{ type: "percentage", basisPoints: createBasisPoints(1_000) }],
    });

    expect(result).toEqual({
      kind: "overcharge",
      unitDifference: createMoney(1_000, "USD"),
      discountReduction: createMoney(200, "USD"),
      owedToCustomer: createMoney(1_800, "USD"),
      merchantLoss: zeroMoney("USD"),
    });
  });

  it("passes Example C: fixed $5.00 discount does not change the $20.00 overcharge", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      discounts: [{ type: "fixed_amount", amount: createMoney(500, "USD") }],
    });

    expect(result).toEqual({
      kind: "overcharge",
      unitDifference: createMoney(1_000, "USD"),
      discountReduction: zeroMoney("USD"),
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
      discountReduction: zeroMoney("USD"),
      owedToCustomer: zeroMoney("USD"),
      merchantLoss: createMoney(9_000, "USD"),
    });
  });

  it("passes Example I: $36.63 vs $33.30 with 15% discount owes $2.83", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(3_663, "USD"),
      intendedUnitPrice: createMoney(3_330, "USD"),
      quantity: 1,
      discounts: [{ type: "percentage", basisPoints: createBasisPoints(1_500) }],
    });

    expect(result).toEqual({
      kind: "overcharge",
      unitDifference: createMoney(333, "USD"),
      discountReduction: createMoney(50, "USD"),
      owedToCustomer: createMoney(283, "USD"),
      merchantLoss: zeroMoney("USD"),
    });
  });

  it("does not change item refund for free shipping discounts", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      discounts: [{ type: "free_shipping" }],
    });

    expect(result.owedToCustomer).toEqual(createMoney(2_000, "USD"));
    expect(result.discountReduction).toEqual(zeroMoney("USD"));
  });

  it("handles 100% discounts and fixed discounts that exceed the intended subtotal", () => {
    // 100% off -> customer paid $0 at both prices
    const freeItem = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      discounts: [{ type: "percentage", basisPoints: createBasisPoints(10_000) }],
    });
    expect(freeItem).toEqual({
      kind: "none",
      unitDifference: createMoney(1_000, "USD"),
      discountReduction: createMoney(2_000, "USD"),
      owedToCustomer: zeroMoney("USD"),
      merchantLoss: zeroMoney("USD"),
    });

    // Fixed $105 off on $110 charged vs $100 intended -> customer paid $5 vs $0 -> $5 owed
    const partialCap = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 1,
      discounts: [{ type: "fixed_amount", amount: createMoney(10_500, "USD") }],
    });
    expect(partialCap.owedToCustomer).toEqual(createMoney(500, "USD"));
    expect(partialCap.discountReduction).toEqual(createMoney(500, "USD"));

    // Fixed $120 off -> customer paid $0 at both prices -> $0 owed
    const fullCap = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 1,
      discounts: [{ type: "fixed_amount", amount: createMoney(12_000, "USD") }],
    });
    expect(fullCap.kind).toBe("none");
    expect(fullCap.owedToCustomer).toEqual(zeroMoney("USD"));
  });

  it("combines percentage, fixed, and free-shipping discounts with single rounding per line", () => {
    const combined = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      discounts: [
        { type: "percentage", basisPoints: createBasisPoints(1_000) },
        { type: "fixed_amount", amount: createMoney(500, "USD") },
        { type: "free_shipping" },
      ],
    });
    expect(combined.owedToCustomer).toEqual(createMoney(1_800, "USD"));

    // Stacked percentage discounts: 10% then 10% on 101c overcharge = 101 * 0.81 = 81.81c -> 82c
    // (Rounding twice would give round(101 * 0.9) = 91, then round(91 * 0.9) = 81.9 -> 82;
    // on 105c: 105 * 0.81 = 85.05 -> 85c, whereas double rounding gives round(94.5)=95 -> round(85.5)=86c!)
    const stacked = calculateLineRefund({
      unitPriceCharged: createMoney(205, "USD"),
      intendedUnitPrice: createMoney(100, "USD"),
      quantity: 1,
      discounts: [
        { type: "percentage", basisPoints: createBasisPoints(1_000) },
        { type: "percentage", basisPoints: createBasisPoints(1_000) },
      ],
    });
    expect(stacked.owedToCustomer).toEqual(createMoney(85, "USD"));
  });

  it("scales undercharge merchant loss by quantity and percentage discounts while keeping owed at 0", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(1_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 1,
      discounts: [{ type: "percentage", basisPoints: createBasisPoints(1_000) }],
    });

    expect(result).toEqual({
      kind: "undercharge",
      unitDifference: createMoney(-9_000, "USD"),
      discountReduction: zeroMoney("USD"),
      owedToCustomer: zeroMoney("USD"),
      merchantLoss: createMoney(8_100, "USD"),
    });
  });

  it("handles zero-decimal currencies such as Japanese yen with and without discounts", () => {
    expect(
      calculateLineRefund({
        unitPriceCharged: createMoney(1_100, "JPY"),
        intendedUnitPrice: createMoney(1_000, "JPY"),
        quantity: 1,
      }).owedToCustomer,
    ).toEqual(createMoney(100, "JPY"));

    expect(
      calculateLineRefund({
        unitPriceCharged: createMoney(1_100, "JPY"),
        intendedUnitPrice: createMoney(1_000, "JPY"),
        quantity: 1,
        discounts: [{ type: "percentage", basisPoints: createBasisPoints(1_500) }],
      }).owedToCustomer,
    ).toEqual(createMoney(85, "JPY"));
  });

  it("owes nothing when charged price equals intended price or quantity is 0", () => {
    expect(
      calculateLineRefund({
        unitPriceCharged: createMoney(10_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        quantity: 2,
        discounts: [{ type: "percentage", basisPoints: createBasisPoints(1_000) }],
      }),
    ).toEqual({
      kind: "none",
      unitDifference: zeroMoney("USD"),
      discountReduction: zeroMoney("USD"),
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
      discountReduction: zeroMoney("USD"),
      owedToCustomer: zeroMoney("USD"),
      merchantLoss: zeroMoney("USD"),
    });
  });

  it("rejects invalid prices, quantities, and discounts", () => {
    expect(() =>
      calculateLineRefund({
        unitPriceCharged: createMoney(11_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "EUR"),
        quantity: 1,
      }),
    ).toThrow(CurrencyMismatchError);

    expect(() =>
      calculateLineRefund({
        unitPriceCharged: createMoney(11_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        quantity: 1,
        discounts: [{ type: "fixed_amount", amount: createMoney(500, "EUR") }],
      }),
    ).toThrow(CurrencyMismatchError);

    expect(() =>
      calculateLineRefund({
        unitPriceCharged: createMoney(11_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        quantity: 1,
        discounts: [{ type: "percentage", basisPoints: 10_001 }],
      }),
    ).toThrow(RangeError);

    expect(() =>
      calculateLineRefund({
        unitPriceCharged: createMoney(11_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        quantity: 1,
        discounts: [{ type: "fixed_amount", amount: createMoney(-1, "USD") }],
      }),
    ).toThrow(RangeError);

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
        intendedUnitPrice: createMoney(10_000, "USD"),
        quantity: -1,
      }),
    ).toThrow(RangeError);
  });

  describe("properties", () => {
    it("never produces negative amounts and never exceeds gross overcharge", async () => {
      await fc.assert(
        fc.property(
          fc.constantFrom(...CURRENCIES),
          fc.integer({ min: 0, max: 1_000_000 }),
          fc.integer({ min: 0, max: 1_000_000 }),
          fc.integer({ min: 0, max: 100 }),
          fc.integer({ min: 0, max: 10_000 }),
          fc.integer({ min: 0, max: 1_000_000 }),
          (currency, charged, intended, quantity, discountBps, fixedDiscount) => {
            const discounts: readonly LineDiscount[] = [
              { type: "percentage", basisPoints: discountBps },
              { type: "fixed_amount", amount: createMoney(fixedDiscount, currency) },
            ];

            const result = calculateLineRefund({
              unitPriceCharged: createMoney(charged, currency),
              intendedUnitPrice: createMoney(intended, currency),
              quantity,
              discounts,
            });

            expect(result.owedToCustomer.amount).toBeGreaterThanOrEqual(0);
            expect(result.merchantLoss.amount).toBeGreaterThanOrEqual(0);
            expect(result.discountReduction.amount).toBeGreaterThanOrEqual(0);
            expect(result.owedToCustomer.amount > 0 && result.merchantLoss.amount > 0).toBe(false);

            if (charged >= intended) {
              const grossOvercharge = (charged - intended) * quantity;
              expect(result.owedToCustomer.amount).toBeLessThanOrEqual(grossOvercharge);
            } else {
              expect(result.owedToCustomer.amount).toBe(0);
            }

            if (charged === intended || quantity === 0) {
              expect(result.kind).toBe("none");
              expect(result.owedToCustomer.amount).toBe(0);
              expect(result.merchantLoss.amount).toBe(0);
            }

            // Adding a free shipping discount must never change the result.
            const withFreeShipping = calculateLineRefund({
              unitPriceCharged: createMoney(charged, currency),
              intendedUnitPrice: createMoney(intended, currency),
              quantity,
              discounts: [...discounts, { type: "free_shipping" }],
            });
            expect(withFreeShipping).toEqual(result);
          },
        ),
      );
    });

    it("keeps owed unchanged for any fixed discount not exceeding intended subtotal", async () => {
      await fc.assert(
        fc.property(
          fc.constantFrom(...CURRENCIES),
          fc.integer({ min: 0, max: 1_000_000 }),
          fc.integer({ min: 0, max: 1_000_000 }),
          fc.integer({ min: 1, max: 50 }),
          (currency, intended, extra, quantity) => {
            const charged = intended + extra;
            const intendedSubtotal = intended * quantity;

            const withoutDiscount = calculateLineRefund({
              unitPriceCharged: createMoney(charged, currency),
              intendedUnitPrice: createMoney(intended, currency),
              quantity,
            });

            const withFixed = calculateLineRefund({
              unitPriceCharged: createMoney(charged, currency),
              intendedUnitPrice: createMoney(intended, currency),
              quantity,
              discounts: [
                { type: "fixed_amount", amount: createMoney(intendedSubtotal, currency) },
              ],
            });

            expect(withFixed.owedToCustomer).toEqual(withoutDiscount.owedToCustomer);
          },
        ),
      );
    });
  });
});
