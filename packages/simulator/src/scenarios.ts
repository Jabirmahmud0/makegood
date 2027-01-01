import {
  generateCatalog,
  type SimulatedCatalog,
  type SimulatedMoney,
  type SimulatedVariant,
} from "./catalog.js";
import {
  generateOrders,
  type SimulatedDiscount,
  type SimulatedOrder,
  type SimulatedOrderLine,
  type SimulatedTax,
  type SimulatedTaxMode,
} from "./orders.js";
import { createSeededRandom, type RandomSeed } from "./random.js";

const MINUTE_MS = 60 * 1_000;
const HOUR_MS = 60 * MINUTE_MS;
const BPS_SCALE = 10_000n;

export const DEFAULT_SCENARIO_SNAPSHOT_AT_MS = Date.UTC(2026, 11, 30, 12, 0, 0);
export const DEFAULT_SCENARIO_GRACE_PERIOD_MS = 60 * MINUTE_MS;

export type ScenarioKind = "overcharge" | "undercharge";

export interface SimulatedPriceSnapshot {
  readonly variantId: string;
  readonly price: SimulatedMoney;
  readonly capturedAtMs: number;
}

export interface SimulatedPriceChange {
  readonly id: string;
  readonly variantId: string;
  readonly previousPrice: SimulatedMoney;
  readonly newPrice: SimulatedMoney;
  readonly changedAtMs?: number;
  readonly earliestChangedAtMs?: number;
  readonly latestChangedAtMs?: number;
  readonly source: string;
}

export type ExpectedConfidence = "confirmed" | "possible";

export interface ExpectedLineAnswer {
  readonly orderId: string;
  readonly orderLineId: string;
  readonly variantId: string;
  readonly confidence: ExpectedConfidence;
  readonly unitPriceCharged: SimulatedMoney;
  readonly intendedUnitPrice: SimulatedMoney;
  readonly effectiveQuantity: number;
  readonly owedToCustomer: SimulatedMoney;
  readonly merchantLoss: SimulatedMoney;
  readonly needsReview: boolean;
}

export interface ExpectedOrderAnswer {
  readonly orderId: string;
  readonly highestConfidence: ExpectedConfidence;
  readonly affectedLineIds: readonly string[];
  /** Amount owed when only confirmed lines are refunded (default recovery plan). */
  readonly confirmedOwedToCustomer: SimulatedMoney;
  /** Additional amount if possible lines are also included by the merchant. */
  readonly totalOwedIfAllIncluded: SimulatedMoney;
  readonly totalMerchantLoss: SimulatedMoney;
  readonly needsReview: boolean;
  readonly wasCappedByMaxRefundable: boolean;
}

export interface ScenarioAnswerSummary {
  readonly totalOrders: number;
  readonly affectedOrderCount: number;
  readonly confirmedOrderCount: number;
  readonly possibleOnlyOrderCount: number;
  readonly confirmedLineCount: number;
  readonly possibleLineCount: number;
  readonly totalConfirmedOwed: SimulatedMoney;
  readonly totalOwedIfAllIncluded: SimulatedMoney;
  readonly totalMerchantLoss: SimulatedMoney;
  readonly ordersNeedingReviewCount: number;
}

export interface ScenarioAnswerKey {
  readonly expectedLines: readonly ExpectedLineAnswer[];
  readonly expectedOrders: readonly ExpectedOrderAnswer[];
  readonly summary: ScenarioAnswerSummary;
}

export interface SimulatedScenario {
  readonly kind: ScenarioKind;
  readonly name: string;
  readonly description: string;
  readonly seed: RandomSeed;
  readonly currency: string;
  readonly snapshotAtMs: number;
  readonly mistakeStartedAtMs: number;
  readonly mistakeFixedAtMs: number;
  readonly scenarioEndMs: number;
  readonly gracePeriodMs: number;
  readonly catalog: SimulatedCatalog;
  readonly snapshot: readonly SimulatedPriceSnapshot[];
  readonly affectedVariantIds: readonly string[];
  readonly intendedPrices: Readonly<Record<string, SimulatedMoney>>;
  readonly wrongPrices: Readonly<Record<string, SimulatedMoney>>;
  readonly changes: readonly SimulatedPriceChange[];
  readonly orders: readonly SimulatedOrder[];
  readonly answerKey: ScenarioAnswerKey;
}

export interface BaseScenarioOptions {
  readonly seed: RandomSeed;
  /** Number of products in the generated catalog (default 30). */
  readonly productCount?: number;
  /** Number of catalog variants hit by the wrong price change (default 20). */
  readonly affectedVariantCount?: number;
  /** Total orders generated across the scenario timeline (default 200). */
  readonly orderCount?: number;
  /** 3-letter uppercase ISO 4217 currency code (default "USD"). */
  readonly currency?: string;
  /** UTC epoch ms when the baseline snapshot was taken (default 2026-12-30T12:00:00Z). */
  readonly snapshotAtMs?: number;
  /** Duration of the mistake in ms (default 2 hours). */
  readonly mistakeDurationMs?: number;
  /** Checkout grace period in ms (default 60 minutes). */
  readonly gracePeriodMs?: number;
  /** Max lag between checkout start and order placement in ms (default 15 minutes). */
  readonly maxCheckoutLagMs?: number;
  /** Tax mode for orders (default "mixed"). */
  readonly taxMode?: SimulatedTaxMode | "mixed";
}

export interface OverchargeScenarioOptions extends BaseScenarioOptions {
  /** Overcharge markup in basis points (default 1_000 = +10%). */
  readonly markupBasisPoints?: number;
}

export interface UnderchargeScenarioOptions extends BaseScenarioOptions {
  /** Undercharge markdown in basis points (default 9_000 = -90%, must be 1..9_999). */
  readonly markdownBasisPoints?: number;
}

function assertPositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} (${String(value)}) must be a positive safe integer`);
  }
  return value;
}

function assertNonNegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} (${String(value)}) must be a non-negative safe integer`);
  }
  return value;
}

function roundHalfUpBigInt(numerator: bigint, denominator: bigint): number {
  const isNegative = numerator < 0n;
  const absNum = isNegative ? -numerator : numerator;
  const quotient = absNum / denominator;
  const remainder = absNum % denominator;
  const rounded = remainder * 2n >= denominator ? quotient + 1n : quotient;
  return Number(isNegative ? -rounded : rounded);
}

function computeMistakeUnitPrice(
  intendedAmount: number,
  kind: ScenarioKind,
  changeBps: number,
): number {
  if (kind === "overcharge") {
    const raw = roundHalfUpBigInt(
      BigInt(intendedAmount) * (BPS_SCALE + BigInt(changeBps)),
      BPS_SCALE,
    );
    // Ensure the mistake actually changes the price by at least 1 minor unit.
    return Math.max(intendedAmount + 1, raw);
  }

  const raw = roundHalfUpBigInt(
    BigInt(intendedAmount) * (BPS_SCALE - BigInt(changeBps)),
    BPS_SCALE,
  );
  // Ensure an undercharge is strictly cheaper than the intended price (and >= 0).
  return Math.max(0, Math.min(intendedAmount - 1, raw));
}

function computeIndependentLineDifference(
  unitPriceCharged: number,
  intendedUnitPrice: number,
  effectiveQuantity: number,
  discounts: readonly SimulatedDiscount[],
  tax: SimulatedTax,
  earlierLineRefundAmount: number,
): { readonly owedAmount: number; readonly merchantLossAmount: number } {
  if (effectiveQuantity === 0 || unitPriceCharged === intendedUnitPrice) {
    return { owedAmount: 0, merchantLossAmount: 0 };
  }

  let pctNum = 1n;
  let pctDen = 1n;
  let fixedTotal = 0n;

  for (const discount of discounts) {
    if (discount.type === "percentage") {
      pctNum *= BPS_SCALE - BigInt(discount.basisPoints);
      pctDen *= BPS_SCALE;
    } else if (discount.type === "fixed_amount") {
      fixedTotal += BigInt(discount.amount.amount);
    }
  }

  const chargedSubtotal = BigInt(unitPriceCharged * effectiveQuantity);
  const intendedSubtotal = BigInt(intendedUnitPrice * effectiveQuantity);
  const fixedScaled = fixedTotal * pctDen;

  const chargedAfterDiscounts =
    chargedSubtotal * pctNum > fixedScaled ? chargedSubtotal * pctNum - fixedScaled : 0n;
  const intendedAfterDiscounts =
    intendedSubtotal * pctNum > fixedScaled ? intendedSubtotal * pctNum - fixedScaled : 0n;

  const preTaxDiffNum = chargedAfterDiscounts - intendedAfterDiscounts;

  if (preTaxDiffNum > 0n) {
    const grossOwed =
      tax.mode === "added_at_checkout" && tax.rateBasisPoints > 0
        ? roundHalfUpBigInt(
            preTaxDiffNum * (BPS_SCALE + BigInt(tax.rateBasisPoints)),
            pctDen * BPS_SCALE,
          )
        : roundHalfUpBigInt(preTaxDiffNum, pctDen);

    return {
      owedAmount: Math.max(0, grossOwed - earlierLineRefundAmount),
      merchantLossAmount: 0,
    };
  }

  if (preTaxDiffNum < 0n) {
    const preTaxLoss = -roundHalfUpBigInt(preTaxDiffNum, pctDen);
    return {
      owedAmount: 0,
      merchantLossAmount: Math.max(0, preTaxLoss),
    };
  }

  return { owedAmount: 0, merchantLossAmount: 0 };
}

export interface VariantObservedBounds {
  readonly startEarliestMs: number;
  readonly startLatestMs: number;
  readonly fixEarliestMs: number;
  readonly fixLatestMs: number;
}

function classifyOrderLineByObservedBounds(
  line: SimulatedOrderLine,
  order: SimulatedOrder,
  wrongPricesByVariant: ReadonlyMap<string, SimulatedMoney>,
  boundsByVariant: ReadonlyMap<string, VariantObservedBounds>,
  gracePeriodMs: number,
): ExpectedConfidence | null {
  const wrongPrice = wrongPricesByVariant.get(line.variantId);
  const bounds = boundsByVariant.get(line.variantId);
  if (
    wrongPrice === undefined ||
    bounds === undefined ||
    line.unitPriceCharged.amount !== wrongPrice.amount
  ) {
    return null;
  }

  // Only timestamps strictly after startLatestMs (inclusive) and before fixEarliestMs (exclusive)
  // were certainly exposed to the wrong price.
  if (
    bounds.startLatestMs < bounds.fixEarliestMs &&
    order.placedAtMs >= bounds.startLatestMs &&
    order.placedAtMs < bounds.fixEarliestMs
  ) {
    return "confirmed";
  }

  // Uncertain leading/trailing edges (or full uncertain span when start and fix overlap)
  // and post-fix grace period [fixLatestMs, fixLatestMs + gracePeriodMs) are possible matches.
  if (order.placedAtMs >= bounds.startEarliestMs && order.placedAtMs < bounds.fixLatestMs) {
    return "possible";
  }

  if (
    gracePeriodMs > 0 &&
    order.placedAtMs >= bounds.fixLatestMs &&
    order.placedAtMs < bounds.fixLatestMs + gracePeriodMs
  ) {
    return "possible";
  }

  return null;
}

function computeOrderTotalsForLines(
  sumOwed: number,
  unallocatedRefundAmount: number,
  maxRefundableAmount: number,
): { readonly finalOwed: number; readonly needsReview: boolean; readonly wasCapped: boolean } {
  let owed = sumOwed;
  let needsReview = false;

  if (owed > 0 && unallocatedRefundAmount > 0) {
    owed = Math.max(0, owed - unallocatedRefundAmount);
    needsReview = true;
  }

  let wasCapped = false;
  if (owed > maxRefundableAmount) {
    owed = maxRefundableAmount;
    wasCapped = true;
  }

  return { finalOwed: owed, needsReview, wasCapped };
}

/**
 * Independent ground-truth answer key builder shared by exact and messy scenarios.
 * Does not import or invoke @makegood/core.
 */
export function buildIndependentAnswerKey(
  orders: readonly SimulatedOrder[],
  currency: string,
  intendedPricesByVariant: ReadonlyMap<string, SimulatedMoney>,
  wrongPricesByVariant: ReadonlyMap<string, SimulatedMoney>,
  boundsByVariant: ReadonlyMap<string, VariantObservedBounds>,
  gracePeriodMs: number,
): ScenarioAnswerKey {
  const expectedLines: ExpectedLineAnswer[] = [];
  const expectedOrders: ExpectedOrderAnswer[] = [];

  let confirmedOrderCount = 0;
  let possibleOnlyOrderCount = 0;
  let confirmedLineCount = 0;
  let possibleLineCount = 0;
  let totalConfirmedOwedAmount = 0;
  let totalAllIncludedOwedAmount = 0;
  let totalMerchantLossAmount = 0;
  let ordersNeedingReviewCount = 0;

  for (const order of orders) {
    const affectedLineIds: string[] = [];
    let confirmedSum = 0;
    let allIncludedSum = 0;
    let orderMerchantLoss = 0;
    let hasConfirmed = false;

    for (const line of order.lines) {
      const confidence = classifyOrderLineByObservedBounds(
        line,
        order,
        wrongPricesByVariant,
        boundsByVariant,
        gracePeriodMs,
      );
      if (confidence === null) {
        continue;
      }

      const intendedPrice = intendedPricesByVariant.get(line.variantId);
      if (intendedPrice === undefined) {
        continue;
      }

      const effectiveQuantity = line.quantity - line.removedQuantity - line.refundedQuantity;
      const { owedAmount, merchantLossAmount } = computeIndependentLineDifference(
        line.unitPriceCharged.amount,
        intendedPrice.amount,
        effectiveQuantity,
        line.discounts,
        line.tax,
        line.earlierLineRefundAmount.amount,
      );

      if (confidence === "confirmed") {
        hasConfirmed = true;
        confirmedLineCount += 1;
        confirmedSum += owedAmount;
      } else {
        possibleLineCount += 1;
      }

      allIncludedSum += owedAmount;
      orderMerchantLoss += merchantLossAmount;
      affectedLineIds.push(line.orderLineId);

      expectedLines.push({
        orderId: order.orderId,
        orderLineId: line.orderLineId,
        variantId: line.variantId,
        confidence,
        unitPriceCharged: line.unitPriceCharged,
        intendedUnitPrice: intendedPrice,
        effectiveQuantity,
        owedToCustomer: { amount: owedAmount, currency },
        merchantLoss: { amount: merchantLossAmount, currency },
        needsReview: owedAmount > 0 && order.unallocatedRefundAmount.amount > 0,
      });
    }

    if (affectedLineIds.length === 0) {
      continue;
    }

    const confirmedTotals = computeOrderTotalsForLines(
      confirmedSum,
      order.unallocatedRefundAmount.amount,
      order.maxRefundable.amount,
    );
    const allTotals = computeOrderTotalsForLines(
      allIncludedSum,
      order.unallocatedRefundAmount.amount,
      order.maxRefundable.amount,
    );

    const highestConfidence: ExpectedConfidence = hasConfirmed ? "confirmed" : "possible";
    if (hasConfirmed) {
      confirmedOrderCount += 1;
    } else {
      possibleOnlyOrderCount += 1;
    }

    const orderNeedsReview = confirmedTotals.needsReview || allTotals.needsReview;
    if (orderNeedsReview) {
      ordersNeedingReviewCount += 1;
    }

    totalConfirmedOwedAmount += confirmedTotals.finalOwed;
    totalAllIncludedOwedAmount += allTotals.finalOwed;
    totalMerchantLossAmount += orderMerchantLoss;

    expectedOrders.push({
      orderId: order.orderId,
      highestConfidence,
      affectedLineIds,
      confirmedOwedToCustomer: { amount: confirmedTotals.finalOwed, currency },
      totalOwedIfAllIncluded: { amount: allTotals.finalOwed, currency },
      totalMerchantLoss: { amount: orderMerchantLoss, currency },
      needsReview: orderNeedsReview,
      wasCappedByMaxRefundable: confirmedTotals.wasCapped || allTotals.wasCapped,
    });
  }

  return {
    expectedLines,
    expectedOrders,
    summary: {
      totalOrders: orders.length,
      affectedOrderCount: expectedOrders.length,
      confirmedOrderCount,
      possibleOnlyOrderCount,
      confirmedLineCount,
      possibleLineCount,
      totalConfirmedOwed: { amount: totalConfirmedOwedAmount, currency },
      totalOwedIfAllIncluded: { amount: totalAllIncludedOwedAmount, currency },
      totalMerchantLoss: { amount: totalMerchantLossAmount, currency },
      ordersNeedingReviewCount,
    },
  };
}

function buildScenario(
  kind: ScenarioKind,
  changeBps: number,
  options: BaseScenarioOptions,
  name: string,
  description: string,
): SimulatedScenario {
  const snapshotAtMs = options.snapshotAtMs ?? DEFAULT_SCENARIO_SNAPSHOT_AT_MS;
  if (!Number.isSafeInteger(snapshotAtMs)) {
    throw new RangeError(`options.snapshotAtMs (${String(snapshotAtMs)}) must be a safe integer`);
  }

  const mistakeDurationMs = assertPositiveInteger(
    options.mistakeDurationMs ?? 2 * HOUR_MS,
    "options.mistakeDurationMs",
  );
  const gracePeriodMs = assertNonNegativeInteger(
    options.gracePeriodMs ?? DEFAULT_SCENARIO_GRACE_PERIOD_MS,
    "options.gracePeriodMs",
  );
  const maxCheckoutLagMs = assertNonNegativeInteger(
    options.maxCheckoutLagMs ?? 15 * MINUTE_MS,
    "options.maxCheckoutLagMs",
  );

  const catalog = generateCatalog({
    seed: options.seed,
    productCount: options.productCount ?? 30,
    ...(options.currency !== undefined ? { currency: options.currency } : {}),
  });

  const requestedAffected = assertPositiveInteger(
    options.affectedVariantCount ?? 20,
    "options.affectedVariantCount",
  );
  if (requestedAffected > catalog.variants.length) {
    throw new RangeError(
      `options.affectedVariantCount (${String(requestedAffected)}) exceeds catalog variant count (${String(catalog.variants.length)})`,
    );
  }

  const mistakeStartedAtMs = snapshotAtMs + 2 * HOUR_MS;
  const mistakeFixedAtMs = mistakeStartedAtMs + mistakeDurationMs;
  const scenarioEndMs = mistakeFixedAtMs + Math.max(2 * HOUR_MS, gracePeriodMs + HOUR_MS);

  const rng = createSeededRandom(options.seed).fork(`scenario-${kind}`);
  const affectedVariants = rng.sample(catalog.variants, requestedAffected);
  const affectedVariantIds = affectedVariants.map((v) => v.variantId).sort();

  const intendedPricesRecord: Record<string, SimulatedMoney> = {};
  const wrongPricesRecord: Record<string, SimulatedMoney> = {};
  const intendedPricesByVariant = new Map<string, SimulatedMoney>();
  const wrongPricesByVariant = new Map<string, SimulatedMoney>();
  const changes: SimulatedPriceChange[] = [];

  // Emit mistake changes within a brief 30-second agent burst, then restoration changes.
  const sortedAffected: SimulatedVariant[] = [...affectedVariants].sort((a, b) =>
    a.variantId < b.variantId ? -1 : a.variantId > b.variantId ? 1 : 0,
  );

  for (let i = 0; i < sortedAffected.length; i += 1) {
    const variant = sortedAffected[i];
    if (variant === undefined) {
      continue;
    }

    const wrongAmount = computeMistakeUnitPrice(variant.price.amount, kind, changeBps);
    const wrongPrice: SimulatedMoney = { amount: wrongAmount, currency: catalog.currency };

    intendedPricesRecord[variant.variantId] = variant.price;
    wrongPricesRecord[variant.variantId] = wrongPrice;
    intendedPricesByVariant.set(variant.variantId, variant.price);
    wrongPricesByVariant.set(variant.variantId, wrongPrice);

    changes.push({
      id: `chg_${kind}_bad_${String(i + 1).padStart(4, "0")}`,
      variantId: variant.variantId,
      previousPrice: variant.price,
      newPrice: wrongPrice,
      changedAtMs: mistakeStartedAtMs,
      source: "agent:pricing-bot",
    });

    changes.push({
      id: `chg_${kind}_fix_${String(i + 1).padStart(4, "0")}`,
      variantId: variant.variantId,
      previousPrice: wrongPrice,
      newPrice: variant.price,
      changedAtMs: mistakeFixedAtMs,
      source: "merchant:manual-fix",
    });
  }

  const snapshot: SimulatedPriceSnapshot[] = catalog.variants.map((variant) => ({
    variantId: variant.variantId,
    price: variant.price,
    capturedAtMs: snapshotAtMs,
  }));

  const orders = generateOrders({
    seed: options.seed,
    catalog,
    orderCount: options.orderCount ?? 200,
    startMs: snapshotAtMs,
    endMs: scenarioEndMs,
    taxMode: options.taxMode ?? "mixed",
    maxCheckoutLagMs,
    resolveUnitPrice: (variant, checkoutStartedAtMs) => {
      const wrongPrice = wrongPricesByVariant.get(variant.variantId);
      if (
        wrongPrice !== undefined &&
        checkoutStartedAtMs >= mistakeStartedAtMs &&
        checkoutStartedAtMs < mistakeFixedAtMs
      ) {
        return wrongPrice;
      }
      return variant.price;
    },
  });

  const exactBoundsByVariant = new Map<string, VariantObservedBounds>();
  for (const variantId of affectedVariantIds) {
    exactBoundsByVariant.set(variantId, {
      startEarliestMs: mistakeStartedAtMs,
      startLatestMs: mistakeStartedAtMs,
      fixEarliestMs: mistakeFixedAtMs,
      fixLatestMs: mistakeFixedAtMs,
    });
  }

  const answerKey = buildIndependentAnswerKey(
    orders,
    catalog.currency,
    intendedPricesByVariant,
    wrongPricesByVariant,
    exactBoundsByVariant,
    gracePeriodMs,
  );

  return {
    kind,
    name,
    description,
    seed: options.seed,
    currency: catalog.currency,
    snapshotAtMs,
    mistakeStartedAtMs,
    mistakeFixedAtMs,
    scenarioEndMs,
    gracePeriodMs,
    catalog,
    snapshot,
    affectedVariantIds,
    intendedPrices: intendedPricesRecord,
    wrongPrices: wrongPricesRecord,
    changes,
    orders,
    answerKey,
  };
}

/**
 * Simulates an overcharge incident where an AI agent mistakenly raises prices
 * above normal prices (default +10% on 20 variants for 2 hours), then a person fixes them.
 */
export function createOverchargeScenario(options: OverchargeScenarioOptions): SimulatedScenario {
  const markupBps = assertPositiveInteger(
    options.markupBasisPoints ?? 1_000,
    "options.markupBasisPoints",
  );
  return buildScenario(
    "overcharge",
    markupBps,
    options,
    "Bulk overcharge after sale-end agent mistake",
    `AI agent raised ${String(options.affectedVariantCount ?? 20)} variants by ${String(markupBps)} bps before prices were restored.`,
  );
}

/**
 * Simulates an undercharge incident where an AI agent mistakenly slashes prices
 * (default 90% off on 20 variants for 2 hours). Customers owe nothing; merchant loss is tracked.
 */
export function createUnderchargeScenario(options: UnderchargeScenarioOptions): SimulatedScenario {
  const markdownBps = assertPositiveInteger(
    options.markdownBasisPoints ?? 9_000,
    "options.markdownBasisPoints",
  );
  if (markdownBps >= 10_000) {
    throw new RangeError(
      `options.markdownBasisPoints (${String(markdownBps)}) must be less than 10000`,
    );
  }
  return buildScenario(
    "undercharge",
    markdownBps,
    options,
    "Bulk undercharge after discount agent mistake",
    `AI agent reduced ${String(options.affectedVariantCount ?? 20)} variants by ${String(markdownBps)} bps before prices were restored.`,
  );
}
