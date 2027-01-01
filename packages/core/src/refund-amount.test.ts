import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createMoney, CurrencyMismatchError, zeroMoney } from "./money.js";
import { createBasisPoints } from "./percentage.js";
import { calculateLineRefund, type LineDiscount } from "./refund-amount.js";

const CURRENCIES = ["USD", "EUR", "JPY", "GBP"] as const;

describe("Overcharge, undercharge, discount, and tax refund amounts", () => {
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
      taxAddition: zeroMoney("USD"),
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
      taxAddition: zeroMoney("USD"),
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
      taxAddition: zeroMoney("USD"),
      owedToCustomer: createMoney(2_000, "USD"),
      merchantLoss: zeroMoney("USD"),
    });
  });

  it("passes Example D: 8% tax added at checkout increases $20.00 overcharge to $21.60", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      tax: { mode: "added_at_checkout", rateBasisPoints: createBasisPoints(800) },
    });

    expect(result).toEqual({
      kind: "overcharge",
      unitDifference: createMoney(1_000, "USD"),
      discountReduction: zeroMoney("USD"),
      taxAddition: createMoney(160, "USD"),
      owedToCustomer: createMoney(2_160, "USD"),
      merchantLoss: zeroMoney("USD"),
    });
  });

  it("passes Example E: tax included in prices keeps $20.00 overcharge unchanged", () => {
    const withoutRate = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      tax: { mode: "included_in_price" },
    });

    const withRate = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      tax: { mode: "included_in_price", rateBasisPoints: createBasisPoints(2_000) },
    });

    const expected = {
      kind: "overcharge" as const,
      unitDifference: createMoney(1_000, "USD"),
      discountReduction: zeroMoney("USD"),
      taxAddition: zeroMoney("USD"),
      owedToCustomer: createMoney(2_000, "USD"),
      merchantLoss: zeroMoney("USD"),
    };

    expect(withoutRate).toEqual(expected);
    expect(withRate).toEqual(expected);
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
      taxAddition: zeroMoney("USD"),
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
      taxAddition: zeroMoney("USD"),
      owedToCustomer: createMoney(283, "USD"),
      merchantLoss: zeroMoney("USD"),
    });
  });

  it("rounds once per order line when combining discounts and checkout tax", () => {
    // 105c * 90% * 108% = 102.06c -> 102c with single rounding
    // (double rounding would give round(94.5)=95 -> round(95*1.08)=round(102.6)=103c).
    const singleRounded = calculateLineRefund({
      unitPriceCharged: createMoney(205, "USD"),
      intendedUnitPrice: createMoney(100, "USD"),
      quantity: 1,
      discounts: [{ type: "percentage", basisPoints: createBasisPoints(1_000) }],
      tax: { mode: "added_at_checkout", rateBasisPoints: createBasisPoints(800) },
    });
    expect(singleRounded.owedToCustomer).toEqual(createMoney(102, "USD"));

    // Example I + 8% added tax: 333 * 0.85 * 1.08 = 305.694c -> $3.06
    const discountAndTax = calculateLineRefund({
      unitPriceCharged: createMoney(3_663, "USD"),
      intendedUnitPrice: createMoney(3_330, "USD"),
      quantity: 1,
      discounts: [{ type: "percentage", basisPoints: createBasisPoints(1_500) }],
      tax: { mode: "added_at_checkout", rateBasisPoints: createBasisPoints(800) },
    });
    expect(discountAndTax.owedToCustomer).toEqual(createMoney(306, "USD"));
    expect(discountAndTax.discountReduction).toEqual(createMoney(50, "USD"));
    expect(discountAndTax.taxAddition).toEqual(createMoney(23, "USD"));

    // Fractional tax rate (8.25% = 825 bps) and .5 tie (150c * 15% = 22.5c -> 23c)
    const fractionalTax = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      tax: { mode: "added_at_checkout", rateBasisPoints: createBasisPoints(825) },
    });
    expect(fractionalTax.owedToCustomer).toEqual(createMoney(2_165, "USD"));
    expect(fractionalTax.taxAddition).toEqual(createMoney(165, "USD"));

    const halfUpTaxTie = calculateLineRefund({
      unitPriceCharged: createMoney(250, "USD"),
      intendedUnitPrice: createMoney(100, "USD"),
      quantity: 1,
      tax: { mode: "added_at_checkout", rateBasisPoints: createBasisPoints(1_500) },
    });
    expect(halfUpTaxTie.taxAddition).toEqual(createMoney(23, "USD"));
    expect(halfUpTaxTie.owedToCustomer).toEqual(createMoney(173, "USD"));
  });

  it("does not change item refund for free shipping discounts or 0% added tax", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      discounts: [{ type: "free_shipping" }],
      tax: { mode: "added_at_checkout", rateBasisPoints: createBasisPoints(0) },
    });

    expect(result.owedToCustomer).toEqual(createMoney(2_000, "USD"));
    expect(result.discountReduction).toEqual(zeroMoney("USD"));
    expect(result.taxAddition).toEqual(zeroMoney("USD"));
  });

  it("handles 100% discounts and fixed discounts that exceed the intended subtotal", () => {
    const freeItem = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      discounts: [{ type: "percentage", basisPoints: createBasisPoints(10_000) }],
      tax: { mode: "added_at_checkout", rateBasisPoints: createBasisPoints(800) },
    });
    expect(freeItem).toEqual({
      kind: "none",
      unitDifference: createMoney(1_000, "USD"),
      discountReduction: createMoney(2_000, "USD"),
      taxAddition: zeroMoney("USD"),
      owedToCustomer: zeroMoney("USD"),
      merchantLoss: zeroMoney("USD"),
    });

    const partialCap = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 1,
      discounts: [{ type: "fixed_amount", amount: createMoney(10_500, "USD") }],
      tax: { mode: "added_at_checkout", rateBasisPoints: createBasisPoints(800) },
    });
    // Customer paid $5.00 + 8% tax ($0.40) = $5.40 instead of $0.00.
    expect(partialCap.owedToCustomer).toEqual(createMoney(540, "USD"));
    expect(partialCap.discountReduction).toEqual(createMoney(500, "USD"));
    expect(partialCap.taxAddition).toEqual(createMoney(40, "USD"));
  });

  it("keeps undercharge merchant loss pre-tax even when checkout tax is present", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(1_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 1,
      discounts: [{ type: "percentage", basisPoints: createBasisPoints(1_000) }],
      tax: { mode: "added_at_checkout", rateBasisPoints: createBasisPoints(800) },
    });

    expect(result).toEqual({
      kind: "undercharge",
      unitDifference: createMoney(-9_000, "USD"),
      discountReduction: zeroMoney("USD"),
      taxAddition: zeroMoney("USD"),
      owedToCustomer: zeroMoney("USD"),
      merchantLoss: createMoney(8_100, "USD"),
    });
  });

  it("handles zero-decimal currencies such as Japanese yen with added and included tax", () => {
    const addedTax = calculateLineRefund({
      unitPriceCharged: createMoney(1_100, "JPY"),
      intendedUnitPrice: createMoney(1_000, "JPY"),
      quantity: 1,
      tax: { mode: "added_at_checkout", rateBasisPoints: createBasisPoints(1_000) },
    });
    expect(addedTax.owedToCustomer).toEqual(createMoney(110, "JPY"));
    expect(addedTax.taxAddition).toEqual(createMoney(10, "JPY"));

    const includedTax = calculateLineRefund({
      unitPriceCharged: createMoney(1_100, "JPY"),
      intendedUnitPrice: createMoney(1_000, "JPY"),
      quantity: 1,
      tax: { mode: "included_in_price", rateBasisPoints: createBasisPoints(1_000) },
    });
    expect(includedTax.owedToCustomer).toEqual(createMoney(100, "JPY"));
    expect(includedTax.taxAddition).toEqual(zeroMoney("JPY"));
  });

  it("owes nothing when charged price equals intended price or quantity is 0", () => {
    expect(
      calculateLineRefund({
        unitPriceCharged: createMoney(10_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        quantity: 2,
        discounts: [{ type: "percentage", basisPoints: createBasisPoints(1_000) }],
        tax: { mode: "added_at_checkout", rateBasisPoints: createBasisPoints(800) },
      }),
    ).toEqual({
      kind: "none",
      unitDifference: zeroMoney("USD"),
      discountReduction: zeroMoney("USD"),
      taxAddition: zeroMoney("USD"),
      owedToCustomer: zeroMoney("USD"),
      merchantLoss: zeroMoney("USD"),
    });

    expect(
      calculateLineRefund({
        unitPriceCharged: createMoney(11_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        quantity: 0,
        tax: { mode: "added_at_checkout", rateBasisPoints: createBasisPoints(800) },
      }),
    ).toEqual({
      kind: "none",
      unitDifference: createMoney(1_000, "USD"),
      discountReduction: zeroMoney("USD"),
      taxAddition: zeroMoney("USD"),
      owedToCustomer: zeroMoney("USD"),
      merchantLoss: zeroMoney("USD"),
    });
  });

  it("rejects invalid prices, quantities, discounts, and tax rates", () => {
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
        tax: { mode: "added_at_checkout", rateBasisPoints: -1 },
      }),
    ).toThrow(RangeError);

    expect(() =>
      calculateLineRefund({
        unitPriceCharged: createMoney(11_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        quantity: 1,
        tax: { mode: "included_in_price", rateBasisPoints: 8.5 },
      }),
    ).toThrow(RangeError);
  });

  describe("properties", () => {
    it("reconciles gross - discount + tax === owed and respects tax mode invariants", async () => {
      await fc.assert(
        fc.property(
          fc.constantFrom(...CURRENCIES),
          fc.integer({ min: 0, max: 1_000_000 }),
          fc.integer({ min: 0, max: 1_000_000 }),
          fc.integer({ min: 0, max: 100 }),
          fc.integer({ min: 0, max: 10_000 }),
          fc.integer({ min: 0, max: 1_000_000 }),
          fc.integer({ min: 0, max: 3_000 }),
          (currency, charged, intended, quantity, discountBps, fixedDiscount, taxBps) => {
            const discounts: readonly LineDiscount[] = [
              { type: "percentage", basisPoints: discountBps },
              { type: "fixed_amount", amount: createMoney(fixedDiscount, currency) },
            ];

            const noTax = calculateLineRefund({
              unitPriceCharged: createMoney(charged, currency),
              intendedUnitPrice: createMoney(intended, currency),
              quantity,
              discounts,
            });

            const includedTax = calculateLineRefund({
              unitPriceCharged: createMoney(charged, currency),
              intendedUnitPrice: createMoney(intended, currency),
              quantity,
              discounts,
              tax: { mode: "included_in_price", rateBasisPoints: taxBps },
            });

            const addedTax = calculateLineRefund({
              unitPriceCharged: createMoney(charged, currency),
              intendedUnitPrice: createMoney(intended, currency),
              quantity,
              discounts,
              tax: { mode: "added_at_checkout", rateBasisPoints: taxBps },
            });

            // Tax included in prices never changes the refund relative to no extra tax.
            expect(includedTax).toEqual(noTax);

            // Non-negativity and tax monotonicity.
            expect(addedTax.owedToCustomer.amount).toBeGreaterThanOrEqual(
              noTax.owedToCustomer.amount,
            );
            expect(addedTax.taxAddition.amount).toBeGreaterThanOrEqual(0);
            expect(addedTax.merchantLoss.amount).toBeGreaterThanOrEqual(0);

            if (charged === intended || quantity === 0) {
              expect(addedTax.owedToCustomer.amount).toBe(0);
              expect(addedTax.taxAddition.amount).toBe(0);
              expect(addedTax.merchantLoss.amount).toBe(0);
            }

            // Accounting reconciliation for every overcharge line.
            if (addedTax.kind === "overcharge") {
              const grossOvercharge = (charged - intended) * quantity;
              expect(
                grossOvercharge - addedTax.discountReduction.amount + addedTax.taxAddition.amount,
              ).toBe(addedTax.owedToCustomer.amount);
            }
          },
        ),
      );
    });
  });
});
