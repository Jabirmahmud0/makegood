import {
  buildPriceHistory,
  calculateExposureWindows,
  calculateOrderRefund,
  createBasisPoints,
  createMoney,
  matchOrderLines,
  type ExposureWindow,
  type LineDiscount,
  type LineRefundInput,
  type LineTax,
  type OrderLineInput,
  type PriceChange,
  type PriceSnapshot,
} from "@makegood/core";
import { type SimulatedMoney } from "./catalog.js";
import { type SimulatedDiscount, type SimulatedOrder, type SimulatedOrderLine } from "./orders.js";
import {
  type ExpectedConfidence,
  type ScenarioAnswerKey,
  type ScenarioAnswerSummary,
  type SimulatedPriceChange,
  type SimulatedScenario,
} from "./scenarios.js";

export interface EngineLineOutcome {
  readonly orderId: string;
  readonly orderLineId: string;
  readonly variantId: string;
  readonly confidence: ExpectedConfidence;
  readonly owedToCustomer: SimulatedMoney;
  readonly merchantLoss: SimulatedMoney;
  readonly needsReview: boolean;
}

export interface EngineOrderOutcome {
  readonly orderId: string;
  readonly highestConfidence: ExpectedConfidence;
  readonly affectedLineIds: readonly string[];
  readonly confirmedOwedToCustomer: SimulatedMoney;
  readonly totalOwedIfAllIncluded: SimulatedMoney;
  readonly totalMerchantLoss: SimulatedMoney;
  readonly needsReview: boolean;
  readonly wasCappedByMaxRefundable: boolean;
}

export interface EngineScenarioOutcome {
  readonly matchedLines: readonly EngineLineOutcome[];
  readonly matchedOrders: readonly EngineOrderOutcome[];
  readonly summary: ScenarioAnswerSummary;
}

export interface MissedOrderDiscrepancy {
  readonly orderId: string;
  readonly expectedConfidence: ExpectedConfidence;
  readonly expectedConfirmedOwed: SimulatedMoney;
  readonly expectedTotalOwedIfAllIncluded: SimulatedMoney;
  readonly expectedMerchantLoss: SimulatedMoney;
}

export interface FalseMatchedOrderDiscrepancy {
  readonly orderId: string;
  readonly actualConfidence: ExpectedConfidence;
  readonly actualConfirmedOwed: SimulatedMoney;
  readonly actualTotalOwedIfAllIncluded: SimulatedMoney;
}

export interface ConfidenceDiscrepancy {
  readonly orderId: string;
  readonly expectedConfidence: ExpectedConfidence | "not_affected";
  readonly actualConfidence: ExpectedConfidence;
}

export interface WrongAmountDiscrepancy {
  readonly orderId: string;
  readonly expectedConfirmedOwed: SimulatedMoney;
  readonly actualConfirmedOwed: SimulatedMoney;
  readonly expectedTotalOwedIfAllIncluded: SimulatedMoney;
  readonly actualTotalOwedIfAllIncluded: SimulatedMoney;
  readonly expectedMerchantLoss: SimulatedMoney;
  readonly actualMerchantLoss: SimulatedMoney;
  readonly expectedNeedsReview: boolean;
  readonly actualNeedsReview: boolean;
}

export interface AccuracyMetrics {
  readonly totalOrders: number;
  readonly expectedAffectedOrders: number;
  readonly actualAffectedOrders: number;
  readonly expectedConfirmedOrders: number;
  readonly actualConfirmedOrders: number;
  readonly expectedPossibleOnlyOrders: number;
  readonly actualPossibleOnlyOrders: number;
  readonly expectedConfirmedOwed: SimulatedMoney;
  readonly actualConfirmedOwed: SimulatedMoney;
  readonly expectedMerchantLoss: SimulatedMoney;
  readonly actualMerchantLoss: SimulatedMoney;
  /** Integer basis points (0..10_000): share of expected affected orders found by the engine. */
  readonly recallBasisPoints: number;
  /** Integer basis points (0..10_000): share of engine-matched orders that were truly affected. */
  readonly precisionBasisPoints: number;
  /** Integer basis points (0..10_000): share of matched expected orders with exact refund/loss amounts. */
  readonly amountAccuracyBasisPoints: number;
}

export interface AccuracyReport {
  readonly scenarioName: string;
  readonly scenarioKind: SimulatedScenario["kind"];
  readonly seed: SimulatedScenario["seed"];
  readonly currency: string;
  readonly isExactMatch: boolean;
  readonly missedOrders: readonly MissedOrderDiscrepancy[];
  readonly falseMatchedOrders: readonly FalseMatchedOrderDiscrepancy[];
  readonly falseConfirmations: readonly ConfidenceDiscrepancy[];
  readonly confidenceMismatches: readonly ConfidenceDiscrepancy[];
  readonly wrongAmounts: readonly WrongAmountDiscrepancy[];
  readonly missedLines: readonly string[];
  readonly falseMatchedLines: readonly string[];
  readonly metrics: AccuracyMetrics;
}

export interface AccuracySuiteReport {
  readonly scenarioCount: number;
  readonly allExactMatches: boolean;
  readonly totalOrdersEvaluated: number;
  readonly totalMissedOrders: number;
  readonly totalFalseMatchedOrders: number;
  readonly totalFalseConfirmations: number;
  readonly totalConfidenceMismatches: number;
  readonly totalWrongAmounts: number;
  readonly reports: readonly AccuracyReport[];
}

function toCorePriceChange(change: SimulatedPriceChange): PriceChange {
  if (change.changedAtMs !== undefined) {
    return {
      id: change.id,
      variantId: change.variantId,
      newPrice: createMoney(change.newPrice.amount, change.newPrice.currency),
      changedAtMs: change.changedAtMs,
      source: change.source,
    };
  }
  if (change.earliestChangedAtMs === undefined || change.latestChangedAtMs === undefined) {
    throw new RangeError(`SimulatedPriceChange "${change.id}" is missing timestamp bounds`);
  }
  return {
    id: change.id,
    variantId: change.variantId,
    newPrice: createMoney(change.newPrice.amount, change.newPrice.currency),
    earliestChangedAtMs: change.earliestChangedAtMs,
    latestChangedAtMs: change.latestChangedAtMs,
    source: change.source,
  };
}

function toCoreDiscount(discount: SimulatedDiscount): LineDiscount {
  if (discount.type === "percentage") {
    return {
      type: "percentage",
      basisPoints: createBasisPoints(discount.basisPoints),
    };
  }
  if (discount.type === "fixed_amount") {
    return {
      type: "fixed_amount",
      amount: createMoney(discount.amount.amount, discount.amount.currency),
    };
  }
  return { type: "free_shipping" };
}

function toCoreTax(line: SimulatedOrderLine): LineTax {
  if (line.tax.mode === "added_at_checkout") {
    return {
      mode: "added_at_checkout",
      rateBasisPoints: createBasisPoints(line.tax.rateBasisPoints),
    };
  }
  return {
    mode: "included_in_price",
    rateBasisPoints: createBasisPoints(line.tax.rateBasisPoints),
  };
}

function toCoreLineRefundInput(
  line: SimulatedOrderLine,
  intendedPrice: SimulatedMoney,
): LineRefundInput {
  return {
    unitPriceCharged: createMoney(line.unitPriceCharged.amount, line.unitPriceCharged.currency),
    intendedUnitPrice: createMoney(intendedPrice.amount, intendedPrice.currency),
    quantity: line.quantity,
    removedQuantity: line.removedQuantity,
    refundedQuantity: line.refundedQuantity,
    discounts: line.discounts.map(toCoreDiscount),
    tax: toCoreTax(line),
    earlierLineRefundAmount: createMoney(
      line.earlierLineRefundAmount.amount,
      line.earlierLineRefundAmount.currency,
    ),
  };
}

function ratioToBasisPoints(numerator: number, denominator: number): number {
  if (denominator === 0) {
    return 10_000;
  }
  const bigNum = BigInt(numerator) * 10_000n;
  const bigDen = BigInt(denominator);
  const quotient = bigNum / bigDen;
  const remainder = bigNum % bigDen;
  return Number(remainder * 2n >= bigDen ? quotient + 1n : quotient);
}

/**
 * Runs the pure @makegood/core engine end-to-end on a simulated scenario's
 * snapshot, changes, intended prices, and orders.
 */
export function runCoreEngineOnScenario(scenario: SimulatedScenario): EngineScenarioOutcome {
  const changesByVariant = new Map<string, PriceChange[]>();
  for (const change of scenario.changes) {
    const coreChange = toCorePriceChange(change);
    const list = changesByVariant.get(change.variantId);
    if (list !== undefined) {
      list.push(coreChange);
    } else {
      changesByVariant.set(change.variantId, [coreChange]);
    }
  }

  const allWindows: ExposureWindow[] = [];
  for (const snap of scenario.snapshot) {
    const intended = scenario.intendedPrices[snap.variantId];
    if (intended === undefined) {
      continue;
    }

    const coreSnapshot: PriceSnapshot = {
      variantId: snap.variantId,
      price: createMoney(snap.price.amount, snap.price.currency),
      capturedAtMs: snap.capturedAtMs,
    };
    const intervals = buildPriceHistory(coreSnapshot, changesByVariant.get(snap.variantId) ?? []);
    const windows = calculateExposureWindows(intervals, {
      intendedPrice: createMoney(intended.amount, intended.currency),
      gracePeriodMs: scenario.gracePeriodMs,
    });
    for (const win of windows) {
      allWindows.push(win);
    }
  }

  const orderLineInputs: OrderLineInput[] = [];
  const lineById = new Map<string, { order: SimulatedOrder; line: SimulatedOrderLine }>();

  for (const order of scenario.orders) {
    for (const line of order.lines) {
      lineById.set(line.orderLineId, { order, line });
      orderLineInputs.push({
        orderId: order.orderId,
        orderLineId: line.orderLineId,
        variantId: line.variantId,
        placedAtMs: order.placedAtMs,
        unitPriceCharged: createMoney(line.unitPriceCharged.amount, line.unitPriceCharged.currency),
      });
    }
  }

  const matchResults = matchOrderLines(orderLineInputs, allWindows);
  const matchedByOrder = new Map<
    string,
    Array<{
      readonly line: SimulatedOrderLine;
      readonly confidence: ExpectedConfidence;
      readonly intendedPrice: SimulatedMoney;
    }>
  >();

  for (const match of matchResults) {
    if (match.confidence === "not_affected" || match.evidence === null) {
      continue;
    }
    const found = lineById.get(match.orderLineId);
    if (found === undefined) {
      continue;
    }

    const entry = {
      line: found.line,
      confidence: match.confidence,
      intendedPrice: {
        amount: match.evidence.intendedPrice.amount,
        currency: match.evidence.intendedPrice.currency,
      },
    };
    const existing = matchedByOrder.get(match.orderId);
    if (existing !== undefined) {
      existing.push(entry);
    } else {
      matchedByOrder.set(match.orderId, [entry]);
    }
  }

  const matchedLines: EngineLineOutcome[] = [];
  const matchedOrders: EngineOrderOutcome[] = [];

  let confirmedOrderCount = 0;
  let possibleOnlyOrderCount = 0;
  let confirmedLineCount = 0;
  let possibleLineCount = 0;
  let totalConfirmedOwedAmount = 0;
  let totalAllIncludedOwedAmount = 0;
  let totalMerchantLossAmount = 0;
  let ordersNeedingReviewCount = 0;

  for (const order of scenario.orders) {
    const orderMatches = matchedByOrder.get(order.orderId);
    if (orderMatches === undefined || orderMatches.length === 0) {
      continue;
    }

    const confirmedRefundInputs: LineRefundInput[] = [];
    const allRefundInputs: LineRefundInput[] = [];

    for (const item of orderMatches) {
      const refundInput = toCoreLineRefundInput(item.line, item.intendedPrice);
      allRefundInputs.push(refundInput);
      if (item.confidence === "confirmed") {
        confirmedRefundInputs.push(refundInput);
        confirmedLineCount += 1;
      } else {
        possibleLineCount += 1;
      }
    }

    const unallocatedRefund = createMoney(
      order.unallocatedRefundAmount.amount,
      order.unallocatedRefundAmount.currency,
    );
    const maxRefundable = createMoney(order.maxRefundable.amount, order.maxRefundable.currency);

    const confirmedCalc = calculateOrderRefund({
      currency: order.currency,
      lines: confirmedRefundInputs,
      unallocatedRefundAmount: unallocatedRefund,
      maxRefundable,
    });
    const allCalc = calculateOrderRefund({
      currency: order.currency,
      lines: allRefundInputs,
      unallocatedRefundAmount: unallocatedRefund,
      maxRefundable,
    });

    for (let i = 0; i < orderMatches.length; i += 1) {
      const item = orderMatches[i];
      const lineResult = allCalc.lineResults[i];
      if (item === undefined || lineResult === undefined) {
        continue;
      }

      matchedLines.push({
        orderId: order.orderId,
        orderLineId: item.line.orderLineId,
        variantId: item.line.variantId,
        confidence: item.confidence,
        owedToCustomer: {
          amount: lineResult.owedToCustomer.amount,
          currency: lineResult.owedToCustomer.currency,
        },
        merchantLoss: {
          amount: lineResult.merchantLoss.amount,
          currency: lineResult.merchantLoss.currency,
        },
        needsReview:
          lineResult.owedToCustomer.amount > 0 && order.unallocatedRefundAmount.amount > 0,
      });
    }

    const hasConfirmed = confirmedRefundInputs.length > 0;
    if (hasConfirmed) {
      confirmedOrderCount += 1;
    } else {
      possibleOnlyOrderCount += 1;
    }

    const needsReview = confirmedCalc.needsReview || allCalc.needsReview;
    if (needsReview) {
      ordersNeedingReviewCount += 1;
    }

    totalConfirmedOwedAmount += confirmedCalc.owedToCustomer.amount;
    totalAllIncludedOwedAmount += allCalc.owedToCustomer.amount;
    totalMerchantLossAmount += allCalc.totalMerchantLoss.amount;

    matchedOrders.push({
      orderId: order.orderId,
      highestConfidence: hasConfirmed ? "confirmed" : "possible",
      affectedLineIds: orderMatches.map((m) => m.line.orderLineId),
      confirmedOwedToCustomer: {
        amount: confirmedCalc.owedToCustomer.amount,
        currency: confirmedCalc.owedToCustomer.currency,
      },
      totalOwedIfAllIncluded: {
        amount: allCalc.owedToCustomer.amount,
        currency: allCalc.owedToCustomer.currency,
      },
      totalMerchantLoss: {
        amount: allCalc.totalMerchantLoss.amount,
        currency: allCalc.totalMerchantLoss.currency,
      },
      needsReview,
      wasCappedByMaxRefundable:
        confirmedCalc.wasCappedByMaxRefundable || allCalc.wasCappedByMaxRefundable,
    });
  }

  return {
    matchedLines,
    matchedOrders,
    summary: {
      totalOrders: scenario.orders.length,
      affectedOrderCount: matchedOrders.length,
      confirmedOrderCount,
      possibleOnlyOrderCount,
      confirmedLineCount,
      possibleLineCount,
      totalConfirmedOwed: { amount: totalConfirmedOwedAmount, currency: scenario.currency },
      totalOwedIfAllIncluded: { amount: totalAllIncludedOwedAmount, currency: scenario.currency },
      totalMerchantLoss: { amount: totalMerchantLossAmount, currency: scenario.currency },
      ordersNeedingReviewCount,
    },
  };
}

/**
 * Compares an engine outcome against a scenario's independent answer key,
 * reporting every missed order, false match, false confirmation, confidence mismatch,
 * and wrong amount.
 */
export function compareEngineOutcomeToAnswerKey(
  scenario: Pick<SimulatedScenario, "name" | "kind" | "seed" | "currency">,
  answerKey: ScenarioAnswerKey,
  engineOutcome: EngineScenarioOutcome,
): AccuracyReport {
  const expectedOrderById = new Map(answerKey.expectedOrders.map((o) => [o.orderId, o]));
  const actualOrderById = new Map(engineOutcome.matchedOrders.map((o) => [o.orderId, o]));

  const missedOrders: MissedOrderDiscrepancy[] = [];
  const falseMatchedOrders: FalseMatchedOrderDiscrepancy[] = [];
  const falseConfirmations: ConfidenceDiscrepancy[] = [];
  const confidenceMismatches: ConfidenceDiscrepancy[] = [];
  const wrongAmounts: WrongAmountDiscrepancy[] = [];

  let matchedExpectedOrderCount = 0;
  let exactAmountOrderCount = 0;

  for (const expected of answerKey.expectedOrders) {
    const actual = actualOrderById.get(expected.orderId);
    if (actual === undefined) {
      missedOrders.push({
        orderId: expected.orderId,
        expectedConfidence: expected.highestConfidence,
        expectedConfirmedOwed: expected.confirmedOwedToCustomer,
        expectedTotalOwedIfAllIncluded: expected.totalOwedIfAllIncluded,
        expectedMerchantLoss: expected.totalMerchantLoss,
      });
      continue;
    }

    matchedExpectedOrderCount += 1;

    if (actual.highestConfidence !== expected.highestConfidence) {
      const mismatch: ConfidenceDiscrepancy = {
        orderId: expected.orderId,
        expectedConfidence: expected.highestConfidence,
        actualConfidence: actual.highestConfidence,
      };
      confidenceMismatches.push(mismatch);
      if (actual.highestConfidence === "confirmed") {
        falseConfirmations.push(mismatch);
      }
    }

    const amountsMatch =
      actual.confirmedOwedToCustomer.amount === expected.confirmedOwedToCustomer.amount &&
      actual.totalOwedIfAllIncluded.amount === expected.totalOwedIfAllIncluded.amount &&
      actual.totalMerchantLoss.amount === expected.totalMerchantLoss.amount &&
      actual.needsReview === expected.needsReview;

    if (amountsMatch) {
      exactAmountOrderCount += 1;
    } else {
      wrongAmounts.push({
        orderId: expected.orderId,
        expectedConfirmedOwed: expected.confirmedOwedToCustomer,
        actualConfirmedOwed: actual.confirmedOwedToCustomer,
        expectedTotalOwedIfAllIncluded: expected.totalOwedIfAllIncluded,
        actualTotalOwedIfAllIncluded: actual.totalOwedIfAllIncluded,
        expectedMerchantLoss: expected.totalMerchantLoss,
        actualMerchantLoss: actual.totalMerchantLoss,
        expectedNeedsReview: expected.needsReview,
        actualNeedsReview: actual.needsReview,
      });
    }
  }

  for (const actual of engineOutcome.matchedOrders) {
    if (!expectedOrderById.has(actual.orderId)) {
      falseMatchedOrders.push({
        orderId: actual.orderId,
        actualConfidence: actual.highestConfidence,
        actualConfirmedOwed: actual.confirmedOwedToCustomer,
        actualTotalOwedIfAllIncluded: actual.totalOwedIfAllIncluded,
      });
      if (actual.highestConfidence === "confirmed") {
        falseConfirmations.push({
          orderId: actual.orderId,
          expectedConfidence: "not_affected",
          actualConfidence: "confirmed",
        });
      }
    }
  }

  const expectedLineIds = new Set(answerKey.expectedLines.map((l) => l.orderLineId));
  const actualLineIds = new Set(engineOutcome.matchedLines.map((l) => l.orderLineId));

  const missedLines = answerKey.expectedLines
    .filter((l) => !actualLineIds.has(l.orderLineId))
    .map((l) => l.orderLineId);
  const falseMatchedLines = engineOutcome.matchedLines
    .filter((l) => !expectedLineIds.has(l.orderLineId))
    .map((l) => l.orderLineId);

  const isExactMatch =
    missedOrders.length === 0 &&
    falseMatchedOrders.length === 0 &&
    falseConfirmations.length === 0 &&
    confidenceMismatches.length === 0 &&
    wrongAmounts.length === 0 &&
    missedLines.length === 0 &&
    falseMatchedLines.length === 0;

  return {
    scenarioName: scenario.name,
    scenarioKind: scenario.kind,
    seed: scenario.seed,
    currency: scenario.currency,
    isExactMatch,
    missedOrders,
    falseMatchedOrders,
    falseConfirmations,
    confidenceMismatches,
    wrongAmounts,
    missedLines,
    falseMatchedLines,
    metrics: {
      totalOrders: answerKey.summary.totalOrders,
      expectedAffectedOrders: answerKey.summary.affectedOrderCount,
      actualAffectedOrders: engineOutcome.summary.affectedOrderCount,
      expectedConfirmedOrders: answerKey.summary.confirmedOrderCount,
      actualConfirmedOrders: engineOutcome.summary.confirmedOrderCount,
      expectedPossibleOnlyOrders: answerKey.summary.possibleOnlyOrderCount,
      actualPossibleOnlyOrders: engineOutcome.summary.possibleOnlyOrderCount,
      expectedConfirmedOwed: answerKey.summary.totalConfirmedOwed,
      actualConfirmedOwed: engineOutcome.summary.totalConfirmedOwed,
      expectedMerchantLoss: answerKey.summary.totalMerchantLoss,
      actualMerchantLoss: engineOutcome.summary.totalMerchantLoss,
      recallBasisPoints: ratioToBasisPoints(
        matchedExpectedOrderCount,
        answerKey.expectedOrders.length,
      ),
      precisionBasisPoints: ratioToBasisPoints(
        matchedExpectedOrderCount,
        engineOutcome.matchedOrders.length,
      ),
      amountAccuracyBasisPoints: ratioToBasisPoints(
        exactAmountOrderCount,
        matchedExpectedOrderCount,
      ),
    },
  };
}

/**
 * Runs the core engine on a scenario and grades its output against the independent answer key.
 */
export function evaluateScenarioAccuracy(scenario: SimulatedScenario): AccuracyReport {
  const outcome = runCoreEngineOnScenario(scenario);
  return compareEngineOutcomeToAnswerKey(scenario, scenario.answerKey, outcome);
}

/**
 * Evaluates a suite of scenarios and aggregates accuracy totals across all of them.
 */
export function evaluateScenarioSuite(
  scenarios: readonly SimulatedScenario[],
): AccuracySuiteReport {
  const reports = scenarios.map(evaluateScenarioAccuracy);
  return {
    scenarioCount: reports.length,
    allExactMatches: reports.every((r) => r.isExactMatch),
    totalOrdersEvaluated: reports.reduce((sum, r) => sum + r.metrics.totalOrders, 0),
    totalMissedOrders: reports.reduce((sum, r) => sum + r.missedOrders.length, 0),
    totalFalseMatchedOrders: reports.reduce((sum, r) => sum + r.falseMatchedOrders.length, 0),
    totalFalseConfirmations: reports.reduce((sum, r) => sum + r.falseConfirmations.length, 0),
    totalConfidenceMismatches: reports.reduce((sum, r) => sum + r.confidenceMismatches.length, 0),
    totalWrongAmounts: reports.reduce((sum, r) => sum + r.wrongAmounts.length, 0),
    reports,
  };
}
