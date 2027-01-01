import { describe, expect, it } from "vitest";
import {
  compareEngineOutcomeToAnswerKey,
  evaluateScenarioAccuracy,
  evaluateScenarioSuite,
  runCoreEngineOnScenario,
} from "./accuracy-report.js";
import { createMessyScenario } from "./messy-scenarios.js";
import { createOverchargeScenario, createUnderchargeScenario } from "./scenarios.js";

describe("Core engine vs simulator accuracy report", () => {
  it("achieves 100% accuracy with zero false confirmations across clean, messy, undercharge, and JPY scenarios", () => {
    const suite = evaluateScenarioSuite([
      createOverchargeScenario({
        seed: "suite-overcharge-usd",
        productCount: 30,
        affectedVariantCount: 25,
        orderCount: 300,
      }),
      createUnderchargeScenario({
        seed: "suite-undercharge-usd",
        productCount: 30,
        affectedVariantCount: 25,
        orderCount: 300,
      }),
      createMessyScenario({
        seed: "suite-messy-overcharge",
        kind: "overcharge",
        productCount: 30,
        affectedVariantCount: 25,
        orderCount: 350,
      }),
      createMessyScenario({
        seed: "suite-messy-undercharge",
        kind: "undercharge",
        productCount: 30,
        affectedVariantCount: 25,
        orderCount: 300,
      }),
      createMessyScenario({
        seed: "suite-messy-jpy",
        kind: "overcharge",
        currency: "JPY",
        productCount: 25,
        affectedVariantCount: 20,
        orderCount: 250,
        taxMode: "included_in_price",
      }),
    ]);

    expect(suite.scenarioCount).toBe(5);
    expect(suite.totalOrdersEvaluated).toBe(1_500);
    expect(suite.allExactMatches).toBe(true);
    expect(suite.totalMissedOrders).toBe(0);
    expect(suite.totalFalseMatchedOrders).toBe(0);
    expect(suite.totalFalseConfirmations).toBe(0);
    expect(suite.totalConfidenceMismatches).toBe(0);
    expect(suite.totalWrongAmounts).toBe(0);

    for (const report of suite.reports) {
      expect(report.isExactMatch).toBe(true);
      expect(report.metrics.recallBasisPoints).toBe(10_000);
      expect(report.metrics.precisionBasisPoints).toBe(10_000);
      expect(report.metrics.amountAccuracyBasisPoints).toBe(10_000);
      expect(report.metrics.actualAffectedOrders).toBeGreaterThan(0);
    }
  });

  it("reports missed orders, false matches, false confirmations, and wrong amounts when engine output is flawed", () => {
    const scenario = createMessyScenario({
      seed: "fault-detection-test",
      kind: "overcharge",
      productCount: 20,
      affectedVariantCount: 20,
      orderCount: 300,
    });

    const exactOutcome = runCoreEngineOnScenario(scenario);
    expect(evaluateScenarioAccuracy(scenario).isExactMatch).toBe(true);

    const confirmedOrder = exactOutcome.matchedOrders.find(
      (o) => o.highestConfidence === "confirmed" && o.confirmedOwedToCustomer.amount > 0,
    );
    const possibleOnlyOrder = exactOutcome.matchedOrders.find(
      (o) => o.highestConfidence === "possible",
    );
    const unaffectedOrder = scenario.orders.find(
      (o) => !exactOutcome.matchedOrders.some((m) => m.orderId === o.orderId),
    );

    if (
      confirmedOrder === undefined ||
      possibleOnlyOrder === undefined ||
      unaffectedOrder === undefined
    ) {
      throw new Error("Expected confirmed, possible-only, and unaffected orders in test scenario");
    }

    // Inject 4 distinct engine bugs into a copy of the outcome:
    // 1. Drop a second confirmed order (missed order)
    // 2. Corrupt the refund amount by +1 cent on `confirmedOrder` (wrong amount)
    // 3. Upgrade `possibleOnlyOrder` from "possible" to "confirmed" (false confirmation)
    // 4. Add `unaffectedOrder` as a confirmed match (false match + false confirmation)
    const droppedOrder = exactOutcome.matchedOrders.find(
      (o) => o.orderId !== confirmedOrder.orderId && o.orderId !== possibleOnlyOrder.orderId,
    );
    if (droppedOrder === undefined) {
      throw new Error("Expected another matched order to drop");
    }

    const flawedOrders = exactOutcome.matchedOrders
      .filter((o) => o.orderId !== droppedOrder.orderId)
      .map((o) => {
        if (o.orderId === confirmedOrder.orderId) {
          return {
            ...o,
            confirmedOwedToCustomer: {
              amount: o.confirmedOwedToCustomer.amount + 1,
              currency: o.confirmedOwedToCustomer.currency,
            },
          };
        }
        if (o.orderId === possibleOnlyOrder.orderId) {
          return {
            ...o,
            highestConfidence: "confirmed" as const,
          };
        }
        return o;
      });

    flawedOrders.push({
      orderId: unaffectedOrder.orderId,
      highestConfidence: "confirmed",
      affectedLineIds: [unaffectedOrder.lines[0]?.orderLineId ?? "fake_line"],
      confirmedOwedToCustomer: { amount: 500, currency: scenario.currency },
      totalOwedIfAllIncluded: { amount: 500, currency: scenario.currency },
      totalMerchantLoss: { amount: 0, currency: scenario.currency },
      needsReview: false,
      wasCappedByMaxRefundable: false,
    });

    const report = compareEngineOutcomeToAnswerKey(scenario, scenario.answerKey, {
      ...exactOutcome,
      matchedOrders: flawedOrders,
    });

    expect(report.isExactMatch).toBe(false);
    expect(report.missedOrders.map((m) => m.orderId)).toEqual([droppedOrder.orderId]);
    expect(report.falseMatchedOrders.map((f) => f.orderId)).toEqual([unaffectedOrder.orderId]);
    expect(report.wrongAmounts.map((w) => w.orderId)).toEqual([confirmedOrder.orderId]);
    expect(report.falseConfirmations.map((c) => c.orderId).sort()).toEqual(
      [possibleOnlyOrder.orderId, unaffectedOrder.orderId].sort(),
    );
    expect(report.metrics.recallBasisPoints).toBeLessThan(10_000);
    expect(report.metrics.precisionBasisPoints).toBeLessThan(10_000);
    expect(report.metrics.amountAccuracyBasisPoints).toBeLessThan(10_000);
  });

  it("reaches 100% accuracy on a 100% missed-webhook messy scenario", () => {
    const scenario = createMessyScenario({
      seed: "all-webhooks-lost",
      productCount: 25,
      affectedVariantCount: 20,
      orderCount: 300,
      missedWebhookChanceBps: 10_000,
      duplicateChanceBps: 8_000,
      outOfOrderChanceBps: 10_000,
    });

    const report = evaluateScenarioAccuracy(scenario);

    expect(report.isExactMatch).toBe(true);
    expect(report.missedOrders).toEqual([]);
    expect(report.falseMatchedOrders).toEqual([]);
    expect(report.falseConfirmations).toEqual([]);
    expect(report.wrongAmounts).toEqual([]);
    expect(report.metrics.expectedPossibleOnlyOrders).toBeGreaterThan(0);
    expect(report.metrics.expectedConfirmedOrders).toBeGreaterThan(0);
  });
});
