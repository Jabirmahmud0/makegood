import {
  classifyTimestampInExposureWindow,
  type ExposureWindow,
  type ExposureWindowPosition,
} from "./exposure-window.js";
import { createMoney, isEqualMoney, type Money } from "./money.js";

/**
 * Non-PII order line fields required to determine whether a line was affected by a price mistake.
 */
export interface OrderLineInput {
  readonly orderId: string;
  readonly orderLineId: string;
  readonly variantId: string;
  /** UTC epoch milliseconds when the order was placed. */
  readonly placedAtMs: number;
  /** Unit price charged before discounts, in the smallest currency unit. */
  readonly unitPriceCharged: Money;
}

export type MatchConfidence = "confirmed" | "possible" | "not_affected";

export type MatchReasonCode =
  | "confirmed_within_certain_window"
  | "possible_within_uncertain_edge"
  | "possible_within_grace_period"
  | "variant_not_in_incident"
  | "outside_exposure_windows"
  | "price_mismatch"
  | "currency_mismatch";

export interface MatchEvidence {
  readonly unitPriceCharged: Money;
  readonly intendedPrice: Money;
  readonly wrongPrice: Money;
  readonly placedAtMs: number;
  readonly window: ExposureWindow;
  readonly windowPosition: Exclude<ExposureWindowPosition, "outside">;
}

export interface OrderLineMatchResult {
  readonly orderId: string;
  readonly orderLineId: string;
  readonly variantId: string;
  readonly confidence: MatchConfidence;
  readonly reasonCode: MatchReasonCode;
  readonly reason: string;
  readonly evidence: MatchEvidence | null;
}

function assertNonEmptyString(value: string, label: string): void {
  if (value.trim().length === 0) {
    throw new RangeError(`${label} must be a non-empty string`);
  }
}

function assertValidTimestamp(ms: number, label: string): void {
  if (!Number.isSafeInteger(ms)) {
    throw new RangeError(`${label} (${String(ms)}) must be a safe integer UTC timestamp`);
  }
}

function assertNonNegativePrice(price: Money, label: string): Money {
  const valid = createMoney(price.amount, price.currency);
  if (valid.amount < 0) {
    throw new RangeError(`${label} (${String(valid.amount)}) cannot be negative`);
  }
  return valid;
}

function formatMinorUnits(money: Money): string {
  return `${String(money.amount)} ${money.currency}`;
}

interface CandidateMatch {
  readonly window: ExposureWindow;
  readonly position: Exclude<ExposureWindowPosition, "outside">;
  readonly priority: number;
}

const POSITION_PRIORITY: Record<Exclude<ExposureWindowPosition, "outside">, number> = {
  certain: 3,
  uncertain: 2,
  grace_period: 1,
};

function matchAgainstVariantWindows(
  line: OrderLineInput,
  unitPriceCharged: Money,
  variantWindows: readonly ExposureWindow[],
): OrderLineMatchResult {
  if (variantWindows.length === 0) {
    return {
      orderId: line.orderId,
      orderLineId: line.orderLineId,
      variantId: line.variantId,
      confidence: "not_affected",
      reasonCode: "variant_not_in_incident",
      reason: `Variant "${line.variantId}" has no exposure windows in this incident.`,
      evidence: null,
    };
  }

  let bestMatch: CandidateMatch | null = null;
  const activeTimeWindows: ExposureWindow[] = [];

  for (const win of variantWindows) {
    const position = classifyTimestampInExposureWindow(win, line.placedAtMs);
    if (position === "outside") {
      continue;
    }

    activeTimeWindows.push(win);

    if (win.wrongPrice.currency !== unitPriceCharged.currency) {
      continue;
    }
    if (!isEqualMoney(win.wrongPrice, unitPriceCharged)) {
      continue;
    }

    const priority = POSITION_PRIORITY[position];
    if (bestMatch === null || priority > bestMatch.priority) {
      bestMatch = { window: win, position, priority };
    }
  }

  if (bestMatch !== null) {
    const { window: matchedWindow, position } = bestMatch;
    const evidence: MatchEvidence = {
      unitPriceCharged,
      intendedPrice: matchedWindow.intendedPrice,
      wrongPrice: matchedWindow.wrongPrice,
      placedAtMs: line.placedAtMs,
      window: matchedWindow,
      windowPosition: position,
    };

    if (position === "certain") {
      return {
        orderId: line.orderId,
        orderLineId: line.orderLineId,
        variantId: line.variantId,
        confidence: "confirmed",
        reasonCode: "confirmed_within_certain_window",
        reason: `Variant "${line.variantId}" was charged ${formatMinorUnits(unitPriceCharged)} (intended ${formatMinorUnits(matchedWindow.intendedPrice)}) while the wrong price was certainly live.`,
        evidence,
      };
    }

    if (position === "uncertain") {
      return {
        orderId: line.orderId,
        orderLineId: line.orderLineId,
        variantId: line.variantId,
        confidence: "possible",
        reasonCode: "possible_within_uncertain_edge",
        reason: `Variant "${line.variantId}" was charged ${formatMinorUnits(unitPriceCharged)} (intended ${formatMinorUnits(matchedWindow.intendedPrice)}) during an uncertain change-time edge.`,
        evidence,
      };
    }

    return {
      orderId: line.orderId,
      orderLineId: line.orderLineId,
      variantId: line.variantId,
      confidence: "possible",
      reasonCode: "possible_within_grace_period",
      reason: `Variant "${line.variantId}" was charged ${formatMinorUnits(unitPriceCharged)} (intended ${formatMinorUnits(matchedWindow.intendedPrice)}) during the post-fix checkout grace period.`,
      evidence,
    };
  }

  if (activeTimeWindows.length === 0) {
    return {
      orderId: line.orderId,
      orderLineId: line.orderLineId,
      variantId: line.variantId,
      confidence: "not_affected",
      reasonCode: "outside_exposure_windows",
      reason: `Order was placed outside all exposure windows and grace periods for variant "${line.variantId}".`,
      evidence: null,
    };
  }

  const sameCurrencyWindows = activeTimeWindows.filter(
    (win) => win.wrongPrice.currency === unitPriceCharged.currency,
  );

  if (sameCurrencyWindows.length === 0) {
    const windowCurrencies = [...new Set(activeTimeWindows.map((win) => win.wrongPrice.currency))];
    return {
      orderId: line.orderId,
      orderLineId: line.orderLineId,
      variantId: line.variantId,
      confidence: "not_affected",
      reasonCode: "currency_mismatch",
      reason: `Order line currency ${unitPriceCharged.currency} does not match exposure window currency (${windowCurrencies.join(", ")}).`,
      evidence: null,
    };
  }

  const expectedWrongPrices = [
    ...new Set(sameCurrencyWindows.map((win) => formatMinorUnits(win.wrongPrice))),
  ];
  return {
    orderId: line.orderId,
    orderLineId: line.orderLineId,
    variantId: line.variantId,
    confidence: "not_affected",
    reasonCode: "price_mismatch",
    reason: `Order line was placed during an exposure window, but unit price charged (${formatMinorUnits(unitPriceCharged)}) did not match the wrong price (${expectedWrongPrices.join(" or ")}).`,
    evidence: null,
  };
}

function validateOrderLine(line: OrderLineInput): Money {
  assertNonEmptyString(line.orderId, "line.orderId");
  assertNonEmptyString(line.orderLineId, "line.orderLineId");
  assertNonEmptyString(line.variantId, "line.variantId");
  assertValidTimestamp(line.placedAtMs, "line.placedAtMs");
  return assertNonNegativePrice(line.unitPriceCharged, "line.unitPriceCharged");
}

/**
 * Matches a single order line against an incident's exposure windows and explains the decision.
 */
export function matchOrderLine(
  line: OrderLineInput,
  exposureWindows: readonly ExposureWindow[],
): OrderLineMatchResult {
  const unitPriceCharged = validateOrderLine(line);
  const variantWindows = exposureWindows.filter((win) => win.variantId === line.variantId);
  return matchAgainstVariantWindows(line, unitPriceCharged, variantWindows);
}

/**
 * Matches a batch of order lines against an incident's exposure windows, indexing windows
 * by variantId once so large order sets stay fast.
 */
export function matchOrderLines(
  lines: readonly OrderLineInput[],
  exposureWindows: readonly ExposureWindow[],
): readonly OrderLineMatchResult[] {
  const windowsByVariant = new Map<string, ExposureWindow[]>();
  for (const win of exposureWindows) {
    const existing = windowsByVariant.get(win.variantId);
    if (existing !== undefined) {
      existing.push(win);
    } else {
      windowsByVariant.set(win.variantId, [win]);
    }
  }

  return lines.map((line) => {
    const unitPriceCharged = validateOrderLine(line);
    const variantWindows = windowsByVariant.get(line.variantId) ?? [];
    return matchAgainstVariantWindows(line, unitPriceCharged, variantWindows);
  });
}
