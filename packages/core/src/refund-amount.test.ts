import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createMoney, CurrencyMismatchError, zeroMoney } from "./money.js";
import { createBasisPoints } from "./percentage.js";
import { calculateLineRefund, calculateOrderRefund, type LineDiscount } from "./refund-amount.js";

const CURRENCIES = ["USD", "EUR", "JPY", "GBP"] as const;

describe("Overcharge, undercharge, discount, tax, and earlier refund amounts", () => {
  it("passes Example A: overcharge of $110 vs $100 for quantity 2 owes $20.00", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
    });

    expect(result).toEqual({
      kind: "overcharge",
      effectiveQuantity: 2,
      unitDifference: createMoney(1_000, "USD"),
      discountReduction: zeroMoney("USD"),
      taxAddition: zeroMoney("USD"),
      earlierRefundReduction: zeroMoney("USD"),
      owedToCustomer: createMoney(2_000, "USD"),
      merchantLoss: zeroMoney("USD"),
      needsReview: false,
      reviewReasons: [],
      wasCappedByMaxRefundable: false,
    });
  });

  it("passes Example B: 10% discount reduces $20.00 overcharge to $18.00", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      discounts: [{ type: "percentage", basisPoints: createBasisPoints(1_000) }],
    });

    expect(result).toMatchObject({
      kind: "overcharge",
      effectiveQuantity: 2,
      discountReduction: createMoney(200, "USD"),
      taxAddition: zeroMoney("USD"),
      owedToCustomer: createMoney(1_800, "USD"),
      merchantLoss: zeroMoney("USD"),
      needsReview: false,
    });
  });

  it("passes Example C: fixed $5.00 discount does not change the $20.00 overcharge", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      discounts: [{ type: "fixed_amount", amount: createMoney(500, "USD") }],
    });

    expect(result).toMatchObject({
      kind: "overcharge",
      discountReduction: zeroMoney("USD"),
      owedToCustomer: createMoney(2_000, "USD"),
      needsReview: false,
    });
  });

  it("passes Example D: 8% tax added at checkout increases $20.00 overcharge to $21.60", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      tax: { mode: "added_at_checkout", rateBasisPoints: createBasisPoints(800) },
    });

    expect(result).toMatchObject({
      kind: "overcharge",
      taxAddition: createMoney(160, "USD"),
      owedToCustomer: createMoney(2_160, "USD"),
      needsReview: false,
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

    expect(withoutRate.owedToCustomer).toEqual(createMoney(2_000, "USD"));
    expect(withoutRate.taxAddition).toEqual(zeroMoney("USD"));
    expect(withRate).toEqual(withoutRate);
  });

  it("passes Example F: 1 of 2 units already refunded owes $10.00 without needing review", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      refundedQuantity: 1,
    });

    expect(result).toEqual({
      kind: "overcharge",
      effectiveQuantity: 1,
      unitDifference: createMoney(1_000, "USD"),
      discountReduction: zeroMoney("USD"),
      taxAddition: zeroMoney("USD"),
      earlierRefundReduction: zeroMoney("USD"),
      owedToCustomer: createMoney(1_000, "USD"),
      merchantLoss: zeroMoney("USD"),
      needsReview: false,
      reviewReasons: [],
      wasCappedByMaxRefundable: false,
    });
  });

  it("passes Example G: $5.00 refunded not tied to an item owes $15.00 and flags needsReview", () => {
    const lineResult = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      earlierUnallocatedRefundAmount: createMoney(500, "USD"),
    });

    expect(lineResult.owedToCustomer).toEqual(createMoney(1_500, "USD"));
    expect(lineResult.earlierRefundReduction).toEqual(createMoney(500, "USD"));
    expect(lineResult.needsReview).toBe(true);
    expect(lineResult.reviewReasons.length).toBeGreaterThan(0);

    const orderResult = calculateOrderRefund({
      currency: "USD",
      lines: [
        {
          unitPriceCharged: createMoney(11_000, "USD"),
          intendedUnitPrice: createMoney(10_000, "USD"),
          quantity: 2,
        },
      ],
      unallocatedRefundAmount: createMoney(500, "USD"),
    });

    expect(orderResult.owedToCustomer).toEqual(createMoney(1_500, "USD"));
    expect(orderResult.unallocatedRefundReduction).toEqual(createMoney(500, "USD"));
    expect(orderResult.needsReview).toBe(true);
    expect(orderResult.reviewReasons.length).toBeGreaterThan(0);
  });

  it("passes Example H: undercharge of $10 vs $100 for quantity 1 owes $0.00 with $90.00 merchant loss", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(1_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 1,
    });

    expect(result).toMatchObject({
      kind: "undercharge",
      effectiveQuantity: 1,
      unitDifference: createMoney(-9_000, "USD"),
      owedToCustomer: zeroMoney("USD"),
      merchantLoss: createMoney(9_000, "USD"),
      needsReview: false,
    });
  });

  it("passes Example I: $36.63 vs $33.30 with 15% discount owes $2.83", () => {
    const result = calculateLineRefund({
      unitPriceCharged: createMoney(3_663, "USD"),
      intendedUnitPrice: createMoney(3_330, "USD"),
      quantity: 1,
      discounts: [{ type: "percentage", basisPoints: createBasisPoints(1_500) }],
    });

    expect(result).toMatchObject({
      kind: "overcharge",
      discountReduction: createMoney(50, "USD"),
      owedToCustomer: createMoney(283, "USD"),
      needsReview: false,
    });
  });

  it("excludes fully removed or refunded lines and reduces quantity for partially removed lines", () => {
    const partiallyRemoved = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 3,
      removedQuantity: 1,
      refundedQuantity: 1,
    });
    expect(partiallyRemoved.effectiveQuantity).toBe(1);
    expect(partiallyRemoved.owedToCustomer).toEqual(createMoney(1_000, "USD"));

    const fullyRemoved = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      removedQuantity: 2,
    });
    expect(fullyRemoved.kind).toBe("none");
    expect(fullyRemoved.effectiveQuantity).toBe(0);
    expect(fullyRemoved.owedToCustomer).toEqual(zeroMoney("USD"));
  });

  it("accounts for item-tied partial refunds and caps owed at maxRefundable", () => {
    const partialLineRefund = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      earlierLineRefundAmount: createMoney(700, "USD"),
    });
    expect(partialLineRefund.owedToCustomer).toEqual(createMoney(1_300, "USD"));
    expect(partialLineRefund.earlierRefundReduction).toEqual(createMoney(700, "USD"));
    expect(partialLineRefund.needsReview).toBe(false);

    // Earlier refund exceeding overcharge clamps to 0 (never negative)
    const alreadyOverRefunded = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      earlierLineRefundAmount: createMoney(3_000, "USD"),
    });
    expect(alreadyOverRefunded.owedToCustomer).toEqual(zeroMoney("USD"));
    expect(alreadyOverRefunded.earlierRefundReduction).toEqual(createMoney(2_000, "USD"));

    // Maximum refundable cap
    const capped = calculateLineRefund({
      unitPriceCharged: createMoney(11_000, "USD"),
      intendedUnitPrice: createMoney(10_000, "USD"),
      quantity: 2,
      maxRefundable: createMoney(1_200, "USD"),
    });
    expect(capped.owedToCustomer).toEqual(createMoney(1_200, "USD"));
    expect(capped.wasCappedByMaxRefundable).toBe(true);
  });

  it("aggregates multi-line orders with order-level unallocated refunds and maxRefundable cap", () => {
    const order = calculateOrderRefund({
      currency: "USD",
      lines: [
        // Line 1: $110 vs $100 x 2 = $20.00
        {
          unitPriceCharged: createMoney(11_000, "USD"),
          intendedUnitPrice: createMoney(10_000, "USD"),
          quantity: 2,
        },
        // Line 2: $55 vs $50 x 1 with 10% discount = $4.50
        {
          unitPriceCharged: createMoney(5_500, "USD"),
          intendedUnitPrice: createMoney(5_000, "USD"),
          quantity: 1,
          discounts: [{ type: "percentage", basisPoints: createBasisPoints(1_000) }],
        },
        // Line 3: undercharge $10 vs $50 x 1 -> $0 owed, $40 merchant loss
        {
          unitPriceCharged: createMoney(1_000, "USD"),
          intendedUnitPrice: createMoney(5_000, "USD"),
          quantity: 1,
        },
      ],
      unallocatedRefundAmount: createMoney(500, "USD"),
      maxRefundable: createMoney(1_500, "USD"),
    });

    // $20.00 + $4.50 = $24.50 -> minus $5.00 unallocated = $19.50 -> capped at $15.00
    expect(order.totalOwedBeforeOrderAdjustments).toEqual(createMoney(2_450, "USD"));
    expect(order.unallocatedRefundReduction).toEqual(createMoney(500, "USD"));
    expect(order.owedToCustomer).toEqual(createMoney(1_500, "USD"));
    expect(order.totalMerchantLoss).toEqual(createMoney(4_000, "USD"));
    expect(order.needsReview).toBe(true);
    expect(order.wasCappedByMaxRefundable).toBe(true);
  });

  it("rounds once per order line when combining discounts and checkout tax", () => {
    const singleRounded = calculateLineRefund({
      unitPriceCharged: createMoney(205, "USD"),
      intendedUnitPrice: createMoney(100, "USD"),
      quantity: 1,
      discounts: [{ type: "percentage", basisPoints: createBasisPoints(1_000) }],
      tax: { mode: "added_at_checkout", rateBasisPoints: createBasisPoints(800) },
    });
    expect(singleRounded.owedToCustomer).toEqual(createMoney(102, "USD"));

    const discountAndTax = calculateLineRefund({
      unitPriceCharged: createMoney(3_663, "USD"),
      intendedUnitPrice: createMoney(3_330, "USD"),
      quantity: 1,
      discounts: [{ type: "percentage", basisPoints: createBasisPoints(1_500) }],
      tax: { mode: "added_at_checkout", rateBasisPoints: createBasisPoints(800) },
    });
    expect(discountAndTax.owedToCustomer).toEqual(createMoney(306, "USD"));
    expect(discountAndTax.taxAddition).toEqual(createMoney(23, "USD"));
  });

  it("handles zero-decimal currencies such as Japanese yen with added and included tax", () => {
    const addedTax = calculateLineRefund({
      unitPriceCharged: createMoney(1_100, "JPY"),
      intendedUnitPrice: createMoney(1_000, "JPY"),
      quantity: 1,
      tax: { mode: "added_at_checkout", rateBasisPoints: createBasisPoints(1_000) },
    });
    expect(addedTax.owedToCustomer).toEqual(createMoney(110, "JPY"));

    const includedTax = calculateLineRefund({
      unitPriceCharged: createMoney(1_100, "JPY"),
      intendedUnitPrice: createMoney(1_000, "JPY"),
      quantity: 1,
      tax: { mode: "included_in_price", rateBasisPoints: createBasisPoints(1_000) },
    });
    expect(includedTax.owedToCustomer).toEqual(createMoney(100, "JPY"));
  });

  it("rejects invalid quantities, negative refunds, and currency mismatches", () => {
    expect(() =>
      calculateLineRefund({
        unitPriceCharged: createMoney(11_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        quantity: 2,
        removedQuantity: 1,
        refundedQuantity: 2,
      }),
    ).toThrow(RangeError);

    expect(() =>
      calculateLineRefund({
        unitPriceCharged: createMoney(11_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        quantity: 2,
        earlierLineRefundAmount: createMoney(100, "EUR"),
      }),
    ).toThrow(CurrencyMismatchError);

    expect(() =>
      calculateLineRefund({
        unitPriceCharged: createMoney(11_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        quantity: 2,
        maxRefundable: createMoney(-1, "USD"),
      }),
    ).toThrow(RangeError);

    expect(() =>
      calculateOrderRefund({
        currency: "USD",
        lines: [
          {
            unitPriceCharged: createMoney(11_000, "EUR"),
            intendedUnitPrice: createMoney(10_000, "EUR"),
            quantity: 1,
          },
        ],
      }),
    ).toThrow(CurrencyMismatchError);

    expect(() =>
      calculateOrderRefund({
        currency: "USD",
        lines: [],
        unallocatedRefundAmount: createMoney(500, "EUR"),
      }),
    ).toThrow(CurrencyMismatchError);
  });

  describe("properties", () => {
    it("guarantees owed is never negative, never exceeds maxRefundable, and flags review on unallocated refunds", async () => {
      await fc.assert(
        fc.property(
          fc.constantFrom(...CURRENCIES),
          fc.integer({ min: 0, max: 1_000_000 }),
          fc.integer({ min: 0, max: 1_000_000 }),
          fc.integer({ min: 0, max: 20 }),
          fc.integer({ min: 0, max: 20 }),
          fc.integer({ min: 0, max: 20 }),
          fc.integer({ min: 0, max: 10_000 }),
          fc.integer({ min: 0, max: 2_500 }),
          fc.integer({ min: 0, max: 500_000 }),
          fc.integer({ min: 0, max: 500_000 }),
          fc.integer({ min: 0, max: 500_000 }),
          (
            currency,
            charged,
            intended,
            qty,
            rawRemoved,
            rawRefunded,
            discountBps,
            taxBps,
            earlierLine,
            earlierUnallocated,
            maxRefundableAmt,
          ) => {
            const removedQuantity = Math.min(rawRemoved, qty);
            const refundedQuantity = Math.min(rawRefunded, qty - removedQuantity);
            const discounts: readonly LineDiscount[] = [
              { type: "percentage", basisPoints: discountBps },
            ];

            const result = calculateLineRefund({
              unitPriceCharged: createMoney(charged, currency),
              intendedUnitPrice: createMoney(intended, currency),
              quantity: qty,
              removedQuantity,
              refundedQuantity,
              discounts,
              tax: { mode: "added_at_checkout", rateBasisPoints: taxBps },
              earlierLineRefundAmount: createMoney(earlierLine, currency),
              earlierUnallocatedRefundAmount: createMoney(earlierUnallocated, currency),
              maxRefundable: createMoney(maxRefundableAmt, currency),
            });

            expect(result.owedToCustomer.amount).toBeGreaterThanOrEqual(0);
            expect(result.owedToCustomer.amount).toBeLessThanOrEqual(maxRefundableAmt);
            expect(result.merchantLoss.amount).toBeGreaterThanOrEqual(0);

            if (charged === intended || result.effectiveQuantity === 0) {
              expect(result.owedToCustomer.amount).toBe(0);
            }

            if (result.kind === "overcharge" && earlierUnallocated > 0) {
              expect(result.needsReview).toBe(true);
              expect(result.reviewReasons.length).toBeGreaterThan(0);
            }
          },
        ),
      );
    });
  });
});
