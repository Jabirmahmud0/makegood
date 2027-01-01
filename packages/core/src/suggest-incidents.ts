import { createMoney, CurrencyMismatchError, isEqualMoney, type Money } from "./money.js";
import {
  BASIS_POINTS_PER_HUNDRED_PERCENT,
  createBasisPoints,
  divideRoundHalfUp,
  type BasisPoints,
} from "./percentage.js";
import { ConflictingPriceChangeError, type PriceInterval } from "./price-history.js";

export interface IncidentSuggestionSettings {
  /** Minimum distinct variants changing within `bulkWindowMs` to suggest a bulk incident. */
  readonly bulkVariantThreshold: number;
  /** Half-open sliding window duration in milliseconds for bulk-change detection. */
  readonly bulkWindowMs: number;
  /** Minimum absolute percentage price move in basis points (e.g., 3_000 = 30%). */
  readonly largePriceMoveBasisPoints: BasisPoints;
}

/** Default thresholds from section 16 of docs/PRD.md: 20 variants in 10 minutes, or 30% move. */
export const DEFAULT_INCIDENT_SUGGESTION_SETTINGS: IncidentSuggestionSettings = {
  bulkVariantThreshold: 20,
  bulkWindowMs: 10 * 60 * 1_000,
  largePriceMoveBasisPoints: 3_000,
};

export interface ObservedPriceChange {
  readonly id: string;
  readonly variantId: string;
  readonly previousPrice: Money;
  readonly newPrice: Money;
  /** UTC epoch milliseconds when the change took effect (or latest observed time). */
  readonly changedAtMs: number;
  readonly source?: string;
}

export type IncidentSuggestionTrigger = "bulk_price_change" | "large_price_move";

export interface IncidentSuggestion {
  /** Suggestions are never treated as confirmed mistakes; a person confirms them (FR-9). */
  readonly status: "suggested";
  readonly triggers: readonly IncidentSuggestionTrigger[];
  readonly changes: readonly ObservedPriceChange[];
  readonly affectedVariantIds: readonly string[];
  /** Prefilled from each variant's last price before its earliest change in this suggestion (FR-8). */
  readonly prefilledIntendedPrices: Readonly<Record<string, Money>>;
  /** Inclusive UTC start timestamp covering the suggested changes. */
  readonly windowStartMs: number;
  /** Exclusive UTC end timestamp (lastChangedAtMs + 1) covering the suggested changes. */
  readonly windowEndMs: number;
  readonly reason: string;
}

const HUNDRED_PERCENT_BIGINT = BigInt(BASIS_POINTS_PER_HUNDRED_PERCENT);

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

function assertPositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} (${String(value)}) must be a positive safe integer`);
  }
  return value;
}

function assertNonNegativePrice(price: Money, label: string): Money {
  const valid = createMoney(price.amount, price.currency);
  if (valid.amount < 0) {
    throw new RangeError(`${label} (${String(valid.amount)}) cannot be negative`);
  }
  return valid;
}

function compareStringsDeterministic(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

function resolveSettings(
  overrides?: Partial<IncidentSuggestionSettings>,
): IncidentSuggestionSettings {
  const merged: IncidentSuggestionSettings = {
    bulkVariantThreshold:
      overrides?.bulkVariantThreshold ?? DEFAULT_INCIDENT_SUGGESTION_SETTINGS.bulkVariantThreshold,
    bulkWindowMs: overrides?.bulkWindowMs ?? DEFAULT_INCIDENT_SUGGESTION_SETTINGS.bulkWindowMs,
    largePriceMoveBasisPoints:
      overrides?.largePriceMoveBasisPoints ??
      DEFAULT_INCIDENT_SUGGESTION_SETTINGS.largePriceMoveBasisPoints,
  };

  assertPositiveInteger(merged.bulkVariantThreshold, "settings.bulkVariantThreshold");
  assertPositiveInteger(merged.bulkWindowMs, "settings.bulkWindowMs");
  const bps = createBasisPoints(merged.largePriceMoveBasisPoints);
  if (bps < 1) {
    throw new RangeError(
      `settings.largePriceMoveBasisPoints (${String(bps)}) must be at least 1 basis point`,
    );
  }

  return merged;
}

function isLargePriceMove(change: ObservedPriceChange, thresholdBps: BasisPoints): boolean {
  const oldAmount = BigInt(change.previousPrice.amount);
  const newAmount = BigInt(change.newPrice.amount);
  const diff = newAmount >= oldAmount ? newAmount - oldAmount : oldAmount - newAmount;

  if (diff === 0n) {
    return false;
  }
  if (oldAmount === 0n) {
    // Any non-zero jump from a free ($0) price exceeds every finite percentage threshold.
    return true;
  }

  // Exact float-free check: diff / oldAmount >= thresholdBps / 10_000
  return diff * HUNDRED_PERCENT_BIGINT >= oldAmount * BigInt(thresholdBps);
}

function formatBasisPointsAsPercent(bps: number): string {
  const whole = Math.floor(bps / 100);
  const frac = String(bps % 100).padStart(2, "0");
  return `${String(whole)}.${frac}%`;
}

function describeLargeMove(change: ObservedPriceChange, thresholdBps: BasisPoints): string {
  const thresholdText = formatBasisPointsAsPercent(thresholdBps);
  if (change.previousPrice.amount === 0) {
    return `Variant "${change.variantId}" moved from 0 ${change.previousPrice.currency} to ${String(change.newPrice.amount)} ${change.newPrice.currency} (threshold: ${thresholdText}).`;
  }

  const oldAmount = BigInt(change.previousPrice.amount);
  const newAmount = BigInt(change.newPrice.amount);
  const diff = newAmount >= oldAmount ? newAmount - oldAmount : oldAmount - newAmount;
  const moveBps = Number(divideRoundHalfUp(diff * HUNDRED_PERCENT_BIGINT, oldAmount));
  const direction = newAmount > oldAmount ? "increased" : "decreased";

  return `Variant "${change.variantId}" price ${direction} by ${formatBasisPointsAsPercent(moveBps)} (threshold: ${thresholdText}).`;
}

function validateAndSortChanges(
  changes: readonly ObservedPriceChange[],
): readonly ObservedPriceChange[] {
  const seenById = new Map<string, ObservedPriceChange>();
  const validChanges: ObservedPriceChange[] = [];

  for (const change of changes) {
    assertNonEmptyString(change.id, "change.id");
    assertNonEmptyString(change.variantId, "change.variantId");
    assertValidTimestamp(change.changedAtMs, "change.changedAtMs");

    const previousPrice = assertNonNegativePrice(change.previousPrice, "change.previousPrice");
    const newPrice = assertNonNegativePrice(change.newPrice, "change.newPrice");
    if (previousPrice.currency !== newPrice.currency) {
      throw new CurrencyMismatchError(previousPrice.currency, newPrice.currency);
    }

    const normalized: ObservedPriceChange = {
      id: change.id,
      variantId: change.variantId,
      previousPrice,
      newPrice,
      changedAtMs: change.changedAtMs,
      ...(change.source !== undefined ? { source: change.source } : {}),
    };

    const existing = seenById.get(normalized.id);
    if (existing !== undefined) {
      if (
        existing.variantId !== normalized.variantId ||
        existing.changedAtMs !== normalized.changedAtMs ||
        !isEqualMoney(existing.previousPrice, normalized.previousPrice) ||
        !isEqualMoney(existing.newPrice, normalized.newPrice)
      ) {
        throw new ConflictingPriceChangeError(
          normalized.variantId,
          normalized.changedAtMs,
          `Conflicting observed changes share id "${normalized.id}"`,
        );
      }
      continue;
    }

    seenById.set(normalized.id, normalized);

    if (isEqualMoney(previousPrice, newPrice)) {
      continue;
    }

    validChanges.push(normalized);
  }

  return validChanges.sort((left, right) => {
    if (left.changedAtMs !== right.changedAtMs) {
      return left.changedAtMs - right.changedAtMs;
    }
    const variantOrder = compareStringsDeterministic(left.variantId, right.variantId);
    if (variantOrder !== 0) {
      return variantOrder;
    }
    return compareStringsDeterministic(left.id, right.id);
  });
}

function buildSuggestion(
  changes: readonly ObservedPriceChange[],
  triggers: readonly IncidentSuggestionTrigger[],
  reason: string,
): IncidentSuggestion {
  const first = changes[0];
  const last = changes[changes.length - 1];
  if (first === undefined || last === undefined) {
    throw new RangeError("Cannot build an incident suggestion without changes");
  }

  const prefilledIntendedPrices: Record<string, Money> = {};
  const variantIds = new Set<string>();

  for (const change of changes) {
    variantIds.add(change.variantId);
    // Because changes are sorted chronologically, the first entry per variant holds
    // the last price before the incident began (FR-8).
    if (prefilledIntendedPrices[change.variantId] === undefined) {
      prefilledIntendedPrices[change.variantId] = change.previousPrice;
    }
  }

  const affectedVariantIds = [...variantIds].sort(compareStringsDeterministic);
  const windowEndMs = last.changedAtMs + 1;
  assertValidTimestamp(windowEndMs, "windowEndMs");

  return {
    status: "suggested",
    triggers,
    changes,
    affectedVariantIds,
    prefilledIntendedPrices,
    windowStartMs: first.changedAtMs,
    windowEndMs,
    reason,
  };
}

/**
 * Extracts observed price transitions from a variant's built price history intervals
 * so they can be passed directly into `suggestIncidents`.
 */
export function extractObservedChanges(
  intervals: readonly PriceInterval[],
): readonly ObservedPriceChange[] {
  const observed: ObservedPriceChange[] = [];

  for (let i = 1; i < intervals.length; i += 1) {
    const previous = intervals[i - 1];
    const current = intervals[i];
    if (previous === undefined || current === undefined) {
      continue;
    }

    observed.push({
      id: current.sourceChangeId ?? `${current.variantId}@${String(current.validFrom.latestMs)}`,
      variantId: current.variantId,
      previousPrice: previous.price,
      newPrice: current.price,
      changedAtMs: current.validFrom.latestMs,
    });
  }

  return observed;
}

/**
 * Suggests candidate incidents from unusual price changes (bulk changes within a window
 * or single large percentage moves), using thresholds from settings (FR-7, FR-8, FR-9).
 */
export function suggestIncidents(
  changes: readonly ObservedPriceChange[],
  settings?: Partial<IncidentSuggestionSettings>,
): readonly IncidentSuggestion[] {
  const resolved = resolveSettings(settings);
  const sorted = validateAndSortChanges(changes);

  if (sorted.length === 0) {
    return [];
  }

  // Find all half-open sliding windows [start, start + bulkWindowMs) containing
  // at least `bulkVariantThreshold` distinct variants, and merge overlapping bursts.
  const bulkIndexRanges: Array<{ startIdx: number; endIdx: number }> = [];
  const variantCounts = new Map<string, number>();
  let right = 0;

  for (let left = 0; left < sorted.length; left += 1) {
    const leftChange = sorted[left];
    if (leftChange === undefined) {
      continue;
    }
    const windowLimitMs = leftChange.changedAtMs + resolved.bulkWindowMs;

    while (right < sorted.length) {
      const rightChange = sorted[right];
      if (rightChange === undefined || rightChange.changedAtMs >= windowLimitMs) {
        break;
      }
      variantCounts.set(rightChange.variantId, (variantCounts.get(rightChange.variantId) ?? 0) + 1);
      right += 1;
    }

    if (variantCounts.size >= resolved.bulkVariantThreshold && right > left) {
      const endIdx = right - 1;
      const lastRange = bulkIndexRanges[bulkIndexRanges.length - 1];
      if (lastRange !== undefined && left <= lastRange.endIdx) {
        lastRange.endIdx = Math.max(lastRange.endIdx, endIdx);
      } else {
        bulkIndexRanges.push({ startIdx: left, endIdx });
      }
    }

    const leftCount = (variantCounts.get(leftChange.variantId) ?? 0) - 1;
    if (leftCount <= 0) {
      variantCounts.delete(leftChange.variantId);
    } else {
      variantCounts.set(leftChange.variantId, leftCount);
    }
  }

  const coveredByBulk = new Set<number>();
  const suggestions: IncidentSuggestion[] = [];

  for (const range of bulkIndexRanges) {
    const clusterChanges: ObservedPriceChange[] = [];
    let hasLargeMove = false;

    for (let i = range.startIdx; i <= range.endIdx; i += 1) {
      coveredByBulk.add(i);
      const change = sorted[i];
      if (change !== undefined) {
        clusterChanges.push(change);
        if (isLargePriceMove(change, resolved.largePriceMoveBasisPoints)) {
          hasLargeMove = true;
        }
      }
    }

    const distinctVariantCount = new Set(clusterChanges.map((c) => c.variantId)).size;
    const triggers: IncidentSuggestionTrigger[] = hasLargeMove
      ? ["bulk_price_change", "large_price_move"]
      : ["bulk_price_change"];

    const bulkReason = `${String(distinctVariantCount)} variants changed price within ${String(resolved.bulkWindowMs)} ms (threshold: ${String(resolved.bulkVariantThreshold)}).`;
    const reason = hasLargeMove
      ? `${bulkReason} Includes price moves of at least ${formatBasisPointsAsPercent(resolved.largePriceMoveBasisPoints)}.`
      : bulkReason;

    suggestions.push(buildSuggestion(clusterChanges, triggers, reason));
  }

  for (let i = 0; i < sorted.length; i += 1) {
    if (coveredByBulk.has(i)) {
      continue;
    }
    const change = sorted[i];
    if (change === undefined) {
      continue;
    }
    if (isLargePriceMove(change, resolved.largePriceMoveBasisPoints)) {
      suggestions.push(
        buildSuggestion(
          [change],
          ["large_price_move"],
          describeLargeMove(change, resolved.largePriceMoveBasisPoints),
        ),
      );
    }
  }

  return suggestions.sort((left, rightSuggestion) => {
    if (left.windowStartMs !== rightSuggestion.windowStartMs) {
      return left.windowStartMs - rightSuggestion.windowStartMs;
    }
    const leftFirstId = left.changes[0]?.id ?? "";
    const rightFirstId = rightSuggestion.changes[0]?.id ?? "";
    return compareStringsDeterministic(leftFirstId, rightFirstId);
  });
}
