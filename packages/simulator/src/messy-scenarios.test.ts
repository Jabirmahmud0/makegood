import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createMessyScenario } from "./messy-scenarios.js";
import { createOverchargeScenario } from "./scenarios.js";

describe("Messy scenarios with missed, repeated, and late changes", () => {
  it("is repeatable and generates missed webhooks, duplicates, redundant checks, and out-of-order deliveries", () => {
    const runA = createMessyScenario({
      seed: "messy-demo-1",
      productCount: 30,
      affectedVariantCount: 25,
      orderCount: 300,
    });
    const runB = createMessyScenario({
      seed: "messy-demo-1",
      productCount: 30,
      affectedVariantCount: 25,
      orderCount: 300,
    });

    expect(runB).toEqual(runA);
    expect(runA.deliveryStats.missedStartWebhooks).toBeGreaterThan(0);
    expect(runA.deliveryStats.missedFixWebhooks).toBeGreaterThan(0);
    expect(runA.deliveryStats.repeatedDeliveries).toBeGreaterThan(0);
    expect(runA.deliveryStats.outOfOrderDeliveries).toBeGreaterThan(0);
    expect(runA.deliveryStats.exactWebhooksDelivered).toBeGreaterThan(0);

    // Uncertain changes carry earliest/latest bounds instead of exact changedAtMs.
    const uncertainChanges = runA.changes.filter(
      (c) => c.earliestChangedAtMs !== undefined && c.latestChangedAtMs !== undefined,
    );
    expect(uncertainChanges.length).toBeGreaterThan(0);
    for (const change of uncertainChanges) {
      expect(change.earliestChangedAtMs).toBeLessThan(change.latestChangedAtMs ?? 0);
    }
  });

  it("downgrades orders placed in uncertain change edges from confirmed to possible", () => {
    const baseOpts = {
      seed: "uncertainty-compare",
      productCount: 20,
      affectedVariantCount: 20,
      orderCount: 400,
    };

    const exact = createOverchargeScenario(baseOpts);
    const allMissed = createMessyScenario({
      ...baseOpts,
      missedWebhookChanceBps: 10_000,
      duplicateChanceBps: 5_000,
      outOfOrderChanceBps: 8_000,
    });

    // Total affected lines are preserved (none disappear — the mistake still happened),
    // but lines in the uncertain edges move from confirmed to possible!
    expect(allMissed.answerKey.expectedLines.length).toBe(exact.answerKey.expectedLines.length);
    expect(allMissed.answerKey.summary.confirmedLineCount).toBeLessThan(
      exact.answerKey.summary.confirmedLineCount,
    );
    expect(allMissed.answerKey.summary.possibleLineCount).toBeGreaterThan(
      exact.answerKey.summary.possibleLineCount,
    );

    // Every confirmed line in the messy answer key must fall inside the variant's certain window.
    const ordersById = new Map(allMissed.orders.map((o) => [o.orderId, o]));
    for (const line of allMissed.answerKey.expectedLines) {
      const order = ordersById.get(line.orderId);
      const bounds = allMissed.observedBoundsByVariant[line.variantId];
      if (order === undefined || bounds === undefined) {
        throw new Error("Expected order and observed bounds");
      }

      if (line.confidence === "confirmed") {
        expect(order.placedAtMs).toBeGreaterThanOrEqual(bounds.startLatestMs);
        expect(order.placedAtMs).toBeLessThan(bounds.fixEarliestMs);
      } else {
        const inCertainCore =
          bounds.startLatestMs < bounds.fixEarliestMs &&
          order.placedAtMs >= bounds.startLatestMs &&
          order.placedAtMs < bounds.fixEarliestMs;
        expect(inCertainCore).toBe(false);
      }
    }
  });

  it("matches the exact answer key identically when no webhooks are missed (only repeated and late)", () => {
    const baseOpts = {
      seed: "duplicates-and-late-only",
      productCount: 20,
      affectedVariantCount: 15,
      orderCount: 200,
    };

    const exact = createOverchargeScenario(baseOpts);
    const reorderedAndDuplicated = createMessyScenario({
      ...baseOpts,
      missedWebhookChanceBps: 0,
      duplicateChanceBps: 10_000,
      outOfOrderChanceBps: 10_000,
    });

    expect(reorderedAndDuplicated.deliveryStats.missedStartWebhooks).toBe(0);
    expect(reorderedAndDuplicated.deliveryStats.missedFixWebhooks).toBe(0);
    expect(reorderedAndDuplicated.deliveryStats.repeatedDeliveries).toBeGreaterThan(0);
    expect(reorderedAndDuplicated.deliveryStats.outOfOrderDeliveries).toBeGreaterThan(0);
    expect(reorderedAndDuplicated.answerKey).toEqual(exact.answerKey);
  });

  it("supports messy undercharge scenarios with 0 owed and positive merchant loss", () => {
    const scenario = createMessyScenario({
      seed: "messy-undercharge",
      kind: "undercharge",
      productCount: 20,
      affectedVariantCount: 15,
      orderCount: 200,
    });

    expect(scenario.kind).toBe("undercharge");
    expect(scenario.answerKey.summary.totalConfirmedOwed.amount).toBe(0);
    expect(scenario.answerKey.summary.totalOwedIfAllIncluded.amount).toBe(0);
    expect(scenario.answerKey.summary.totalMerchantLoss.amount).toBeGreaterThan(0);
  });

  it("validates invalid messy scenario options", () => {
    expect(() => createMessyScenario({ seed: 1, scheduledCheckIntervalMs: 0 })).toThrow(RangeError);
    expect(() =>
      createMessyScenario({
        seed: 1,
        scheduledCheckIntervalMs: 10 * 60_000,
        scheduledCheckOffsetMs: 10 * 60_000,
      }),
    ).toThrow(RangeError);
    expect(() => createMessyScenario({ seed: 1, missedWebhookChanceBps: 10_001 })).toThrow(
      RangeError,
    );
    expect(() => createMessyScenario({ seed: 1, duplicateChanceBps: -1 })).toThrow(RangeError);
    expect(() => createMessyScenario({ seed: 1, outOfOrderChanceBps: 10_001 })).toThrow(RangeError);
  });

  describe("properties", () => {
    it("never marks an order placed during an uncertain edge as confirmed across random seeds", async () => {
      await fc.assert(
        fc.property(
          fc.integer({ min: 1, max: 100_000 }),
          fc.constantFrom("overcharge" as const, "undercharge" as const),
          fc.integer({ min: 0, max: 10_000 }),
          fc.integer({ min: 0, max: 10_000 }),
          fc.integer({ min: 0, max: 10_000 }),
          (seed, kind, missedBps, dupBps, oooBps) => {
            const scenario = createMessyScenario({
              seed,
              kind,
              productCount: 10,
              affectedVariantCount: 5,
              orderCount: 40,
              missedWebhookChanceBps: missedBps,
              duplicateChanceBps: dupBps,
              outOfOrderChanceBps: oooBps,
            });

            const ordersById = new Map(scenario.orders.map((o) => [o.orderId, o]));
            for (const line of scenario.answerKey.expectedLines) {
              const order = ordersById.get(line.orderId);
              const bounds = scenario.observedBoundsByVariant[line.variantId];
              if (order === undefined || bounds === undefined) {
                throw new Error("Expected order and bounds");
              }

              if (line.confidence === "confirmed") {
                expect(bounds.startLatestMs).toBeLessThan(bounds.fixEarliestMs);
                expect(order.placedAtMs).toBeGreaterThanOrEqual(bounds.startLatestMs);
                expect(order.placedAtMs).toBeLessThan(bounds.fixEarliestMs);
              }
            }
          },
        ),
      );
    });
  });
});
