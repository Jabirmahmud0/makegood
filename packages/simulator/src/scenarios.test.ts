import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createOverchargeScenario, createUnderchargeScenario } from "./scenarios.js";

describe("Overcharge and undercharge price mistake scenarios", () => {
  it("creates a repeatable overcharge scenario with changes, orders, grace-period matches, and answer key", () => {
    const runA = createOverchargeScenario({
      seed: "overcharge-demo-1",
      productCount: 30,
      affectedVariantCount: 25,
      orderCount: 300,
    });
    const runB = createOverchargeScenario({
      seed: "overcharge-demo-1",
      productCount: 30,
      affectedVariantCount: 25,
      orderCount: 300,
    });

    expect(runB).toEqual(runA);
    expect(runA.kind).toBe("overcharge");
    expect(runA.affectedVariantIds).toHaveLength(25);
    expect(runA.changes).toHaveLength(50);
    expect(runA.orders).toHaveLength(300);

    // Every affected variant's wrong price is strictly above its intended price.
    for (const variantId of runA.affectedVariantIds) {
      const intended = runA.intendedPrices[variantId];
      const wrong = runA.wrongPrices[variantId];
      expect(intended).toBeDefined();
      expect(wrong).toBeDefined();
      if (intended !== undefined && wrong !== undefined) {
        expect(wrong.amount).toBeGreaterThan(intended.amount);
      }
    }

    // Realistic distribution: confirmed matches, possible grace-period matches, and unaffected orders.
    const { summary } = runA.answerKey;
    expect(summary.totalOrders).toBe(300);
    expect(summary.confirmedOrderCount).toBeGreaterThan(0);
    expect(summary.possibleLineCount).toBeGreaterThan(0);
    expect(summary.affectedOrderCount).toBeLessThan(summary.totalOrders);
    expect(summary.totalConfirmedOwed.amount).toBeGreaterThan(0);
    expect(summary.totalOwedIfAllIncluded.amount).toBeGreaterThanOrEqual(
      summary.totalConfirmedOwed.amount,
    );
    expect(summary.totalMerchantLoss.amount).toBe(0);
  });

  it("creates a repeatable undercharge scenario where customers owe 0 and merchant loss is positive", () => {
    const scenario = createUnderchargeScenario({
      seed: "undercharge-demo-1",
      productCount: 30,
      affectedVariantCount: 25,
      orderCount: 250,
    });

    expect(scenario.kind).toBe("undercharge");
    expect(scenario.affectedVariantIds).toHaveLength(25);
    expect(scenario.changes).toHaveLength(50);

    for (const variantId of scenario.affectedVariantIds) {
      const intended = scenario.intendedPrices[variantId];
      const wrong = scenario.wrongPrices[variantId];
      if (intended !== undefined && wrong !== undefined) {
        expect(wrong.amount).toBeLessThan(intended.amount);
      }
    }

    const { summary, expectedLines, expectedOrders } = scenario.answerKey;
    expect(summary.confirmedOrderCount).toBeGreaterThan(0);
    expect(summary.totalConfirmedOwed.amount).toBe(0);
    expect(summary.totalOwedIfAllIncluded.amount).toBe(0);
    expect(summary.totalMerchantLoss.amount).toBeGreaterThan(0);

    for (const line of expectedLines) {
      expect(line.owedToCustomer.amount).toBe(0);
      expect(line.merchantLoss.amount).toBeGreaterThanOrEqual(0);
    }
    for (const order of expectedOrders) {
      expect(order.confirmedOwedToCustomer.amount).toBe(0);
      expect(order.totalOwedIfAllIncluded.amount).toBe(0);
      expect(order.totalMerchantLoss.amount).toBeGreaterThanOrEqual(0);
    }
  });

  it("reconciles answer-key summary totals with individual order answers and respects maxRefundable", () => {
    const scenario = createOverchargeScenario({
      seed: "reconcile-check",
      productCount: 20,
      affectedVariantCount: 20,
      orderCount: 200,
    });

    const ordersById = new Map(scenario.orders.map((o) => [o.orderId, o]));
    let sumConfirmed = 0;
    let sumAll = 0;
    let sumLoss = 0;

    for (const expectedOrder of scenario.answerKey.expectedOrders) {
      const rawOrder = ordersById.get(expectedOrder.orderId);
      expect(rawOrder).toBeDefined();
      if (rawOrder === undefined) {
        continue;
      }

      expect(expectedOrder.confirmedOwedToCustomer.amount).toBeGreaterThanOrEqual(0);
      expect(expectedOrder.confirmedOwedToCustomer.amount).toBeLessThanOrEqual(
        rawOrder.maxRefundable.amount,
      );
      expect(expectedOrder.totalOwedIfAllIncluded.amount).toBeLessThanOrEqual(
        rawOrder.maxRefundable.amount,
      );
      expect(expectedOrder.totalOwedIfAllIncluded.amount).toBeGreaterThanOrEqual(
        expectedOrder.confirmedOwedToCustomer.amount,
      );

      sumConfirmed += expectedOrder.confirmedOwedToCustomer.amount;
      sumAll += expectedOrder.totalOwedIfAllIncluded.amount;
      sumLoss += expectedOrder.totalMerchantLoss.amount;
    }

    expect(scenario.answerKey.summary.totalConfirmedOwed.amount).toBe(sumConfirmed);
    expect(scenario.answerKey.summary.totalOwedIfAllIncluded.amount).toBe(sumAll);
    expect(scenario.answerKey.summary.totalMerchantLoss.amount).toBe(sumLoss);
  });

  it("validates invalid scenario options", () => {
    expect(() => createOverchargeScenario({ seed: 1, markupBasisPoints: 0 })).toThrow(RangeError);
    expect(() => createUnderchargeScenario({ seed: 1, markdownBasisPoints: 10_000 })).toThrow(
      RangeError,
    );
    expect(() =>
      createOverchargeScenario({ seed: 1, productCount: 2, affectedVariantCount: 100 }),
    ).toThrow(RangeError);
    expect(() => createOverchargeScenario({ seed: 1, mistakeDurationMs: 0 })).toThrow(RangeError);
  });

  describe("properties", () => {
    it("is repeatable and preserves scenario invariants across random seeds and currencies", async () => {
      await fc.assert(
        fc.property(
          fc.integer({ min: 1, max: 100_000 }),
          fc.constantFrom("USD", "EUR", "JPY"),
          fc.constantFrom("overcharge" as const, "undercharge" as const),
          (seed, currency, kind) => {
            const opts = {
              seed,
              currency,
              productCount: 10,
              affectedVariantCount: 5,
              orderCount: 40,
            };

            const a =
              kind === "overcharge"
                ? createOverchargeScenario(opts)
                : createUnderchargeScenario(opts);
            const b =
              kind === "overcharge"
                ? createOverchargeScenario(opts)
                : createUnderchargeScenario(opts);

            expect(b).toEqual(a);
            expect(a.currency).toBe(currency);

            if (kind === "undercharge") {
              expect(a.answerKey.summary.totalConfirmedOwed.amount).toBe(0);
              expect(a.answerKey.summary.totalOwedIfAllIncluded.amount).toBe(0);
            } else {
              expect(a.answerKey.summary.totalMerchantLoss.amount).toBe(0);
            }

            for (const line of a.answerKey.expectedLines) {
              expect(line.owedToCustomer.amount).toBeGreaterThanOrEqual(0);
              expect(line.merchantLoss.amount).toBeGreaterThanOrEqual(0);
            }
          },
        ),
      );
    });
  });
});
