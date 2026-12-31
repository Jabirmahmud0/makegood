import { createMoney, CurrencyMismatchError, isEqualMoney, type Money } from "./money.js";
import { createUtcTimeRange, isWithinUtcTimeRange, type UtcTimeRange } from "./time-range.js";

export interface PriceSnapshot {
  readonly variantId: string;
  readonly price: Money;
  /** UTC epoch milliseconds when the snapshot was captured. */
  readonly capturedAtMs: number;
}

/**
 * Earliest and latest possible UTC epoch milliseconds for a price transition.
 * When exact, earliestMs === latestMs.
 */
export interface ChangeTimeBounds {
  readonly earliestMs: number;
  readonly latestMs: number;
}

/**
 * A half-open UTC range [startMs, endMs) that may be open-ended (endMs === null).
 */
export interface OpenEndedUtcTimeRange {
  readonly startMs: number;
  readonly endMs: number | null;
}

export interface ExactPriceChange {
  readonly id?: string;
  readonly variantId: string;
  readonly newPrice: Money;
  /** Exact UTC epoch milliseconds when this price took effect. */
  readonly changedAtMs: number;
  readonly earliestChangedAtMs?: never;
  readonly latestChangedAtMs?: never;
  readonly source?: string;
}

export interface UncertainPriceChange {
  readonly id?: string;
  readonly variantId: string;
  readonly newPrice: Money;
  readonly changedAtMs?: never;
  /** Earliest UTC epoch milliseconds when this change could have happened. */
  readonly earliestChangedAtMs: number;
  /** Latest UTC epoch milliseconds when this change was observed / must have happened. */
  readonly latestChangedAtMs: number;
  readonly source?: string;
}

export type PriceChange = ExactPriceChange | UncertainPriceChange;

/**
 * A price interval with explicit start/end uncertainty bounds and its derived
 * certain and uncertain half-open UTC parts.
 */
export interface PriceInterval {
  readonly variantId: string;
  readonly price: Money;
  readonly validFrom: ChangeTimeBounds;
  readonly validTo: ChangeTimeBounds | null;
  /**
   * Half-open UTC range when this price was certainly live, or null when start
   * and end uncertainties overlap so no single instant was certain.
   */
  readonly certainRange: OpenEndedUtcTimeRange | null;
  /**
   * Disjoint, chronologically ordered half-open UTC ranges where this price
   * may have been live due to uncertain change times.
   */
  readonly uncertainRanges: readonly UtcTimeRange[];
  readonly sourceChangeId: string | null;
}

export type IntervalCertainty = "certain" | "uncertain" | "outside";

export interface PriceIntervalMatch {
  readonly interval: PriceInterval;
  readonly certainty: "certain" | "uncertain";
}

export class ConflictingPriceChangeError extends Error {
  readonly variantId: string;
  readonly timestampMs: number;

  constructor(variantId: string, timestampMs: number, message: string) {
    super(message);
    this.name = "ConflictingPriceChangeError";
    this.variantId = variantId;
    this.timestampMs = timestampMs;
  }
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

function compareOptionalIds(left: string | undefined, right: string | undefined): number {
  if (left === right) {
    return 0;
  }
  if (left === undefined) {
    return 1;
  }
  if (right === undefined) {
    return -1;
  }
  // Use deterministic UTF-16 code-unit order rather than localeCompare so results never vary by host locale.
  return left < right ? -1 : 1;
}

function extractChangeBounds(change: PriceChange): ChangeTimeBounds {
  if (change.changedAtMs !== undefined) {
    assertValidTimestamp(change.changedAtMs, "change.changedAtMs");
    return { earliestMs: change.changedAtMs, latestMs: change.changedAtMs };
  }

  assertValidTimestamp(change.earliestChangedAtMs, "change.earliestChangedAtMs");
  assertValidTimestamp(change.latestChangedAtMs, "change.latestChangedAtMs");

  if (change.earliestChangedAtMs > change.latestChangedAtMs) {
    throw new RangeError(
      `change.earliestChangedAtMs (${String(change.earliestChangedAtMs)}) must be less than or equal to change.latestChangedAtMs (${String(change.latestChangedAtMs)})`,
    );
  }

  return { earliestMs: change.earliestChangedAtMs, latestMs: change.latestChangedAtMs };
}

function deriveIntervalParts(
  validFrom: ChangeTimeBounds,
  validTo: ChangeTimeBounds | null,
): {
  readonly certainRange: OpenEndedUtcTimeRange | null;
  readonly uncertainRanges: readonly UtcTimeRange[];
} {
  if (validTo === null) {
    const uncertainRanges: UtcTimeRange[] = [];
    if (validFrom.earliestMs < validFrom.latestMs) {
      uncertainRanges.push(createUtcTimeRange(validFrom.earliestMs, validFrom.latestMs));
    }
    return {
      certainRange: { startMs: validFrom.latestMs, endMs: null },
      uncertainRanges,
    };
  }

  // If the start could be as late as (or later than) the earliest possible end,
  // no instant is guaranteed to fall inside this interval.
  if (validFrom.latestMs >= validTo.earliestMs) {
    const uncertainRanges: UtcTimeRange[] = [];
    if (validFrom.earliestMs < validTo.latestMs) {
      uncertainRanges.push(createUtcTimeRange(validFrom.earliestMs, validTo.latestMs));
    }
    return {
      certainRange: null,
      uncertainRanges,
    };
  }

  const uncertainRanges: UtcTimeRange[] = [];
  if (validFrom.earliestMs < validFrom.latestMs) {
    uncertainRanges.push(createUtcTimeRange(validFrom.earliestMs, validFrom.latestMs));
  }
  if (validTo.earliestMs < validTo.latestMs) {
    uncertainRanges.push(createUtcTimeRange(validTo.earliestMs, validTo.latestMs));
  }

  return {
    certainRange: { startMs: validFrom.latestMs, endMs: validTo.earliestMs },
    uncertainRanges,
  };
}

function createPriceInterval(
  variantId: string,
  price: Money,
  validFrom: ChangeTimeBounds,
  validTo: ChangeTimeBounds | null,
  sourceChangeId: string | null,
): PriceInterval {
  const { certainRange, uncertainRanges } = deriveIntervalParts(validFrom, validTo);
  return {
    variantId,
    price,
    validFrom,
    validTo,
    certainRange,
    uncertainRanges,
    sourceChangeId,
  };
}

interface NormalizedChange {
  readonly id: string | undefined;
  readonly variantId: string;
  readonly newPrice: Money;
  readonly earliestMs: number;
  readonly latestMs: number;
}

function validateAndNormalizeChanges(
  snapshot: PriceSnapshot,
  snapshotPrice: Money,
  changes: readonly PriceChange[],
): readonly NormalizedChange[] {
  const seenById = new Map<string, NormalizedChange>();
  const normalized: NormalizedChange[] = [];

  for (const change of changes) {
    assertNonEmptyString(change.variantId, "change.variantId");
    if (change.variantId !== snapshot.variantId) {
      throw new RangeError(
        `Change variantId "${change.variantId}" does not match snapshot variantId "${snapshot.variantId}"`,
      );
    }

    const bounds = extractChangeBounds(change);
    const validPrice = assertNonNegativePrice(change.newPrice, "change.newPrice");
    if (validPrice.currency !== snapshotPrice.currency) {
      throw new CurrencyMismatchError(snapshotPrice.currency, validPrice.currency);
    }

    if (change.id !== undefined) {
      assertNonEmptyString(change.id, "change.id");
    }

    const entry: NormalizedChange = {
      id: change.id,
      variantId: change.variantId,
      newPrice: validPrice,
      earliestMs: bounds.earliestMs,
      latestMs: bounds.latestMs,
    };

    if (entry.id !== undefined) {
      const existing = seenById.get(entry.id);
      if (existing !== undefined) {
        if (
          existing.earliestMs !== entry.earliestMs ||
          existing.latestMs !== entry.latestMs ||
          !isEqualMoney(existing.newPrice, entry.newPrice)
        ) {
          throw new ConflictingPriceChangeError(
            snapshot.variantId,
            entry.latestMs,
            `Conflicting price changes share id "${entry.id}"`,
          );
        }
        continue;
      }
      seenById.set(entry.id, entry);
    }

    normalized.push(entry);
  }

  return normalized;
}

/**
 * Builds price intervals from a baseline snapshot and a list of exact or uncertain
 * price changes. Arrival order and duplicate deliveries do not affect the result.
 */
export function buildPriceHistory(
  snapshot: PriceSnapshot,
  changes: readonly PriceChange[],
): readonly PriceInterval[] {
  assertNonEmptyString(snapshot.variantId, "snapshot.variantId");
  assertValidTimestamp(snapshot.capturedAtMs, "snapshot.capturedAtMs");
  const snapshotPrice = assertNonNegativePrice(snapshot.price, "snapshot.price");

  const normalized = validateAndNormalizeChanges(snapshot, snapshotPrice, changes);

  // Changes that finished strictly before the snapshot predate our baseline;
  // including them would fabricate a transition at snapshot.capturedAtMs.
  const relevant = normalized
    .filter((change) => change.latestMs >= snapshot.capturedAtMs)
    .map((change) => ({
      ...change,
      // Because the snapshot establishes the price at capturedAtMs, any later transition
      // away from the snapshot cannot start before capturedAtMs.
      earliestMs: Math.max(change.earliestMs, snapshot.capturedAtMs),
    }))
    .sort((left, right) => {
      if (left.latestMs !== right.latestMs) {
        return left.latestMs - right.latestMs;
      }
      // Prefer the tighter lower bound (larger earliestMs) first so an exact webhook
      // takes precedence over a broader scheduled check observed at the same instant.
      if (left.earliestMs !== right.earliestMs) {
        return right.earliestMs - left.earliestMs;
      }
      const idOrder = compareOptionalIds(left.id, right.id);
      if (idOrder !== 0) {
        return idOrder;
      }
      return left.newPrice.amount - right.newPrice.amount;
    });

  // Deduplicate changes with the same observation time and price; reject conflicts.
  const deduplicated: NormalizedChange[] = [];
  for (const change of relevant) {
    if (
      change.latestMs === snapshot.capturedAtMs &&
      !isEqualMoney(change.newPrice, snapshotPrice)
    ) {
      throw new ConflictingPriceChangeError(
        snapshot.variantId,
        change.latestMs,
        `Change at snapshot time ${String(change.latestMs)} conflicts with snapshot price`,
      );
    }

    const previous = deduplicated[deduplicated.length - 1];
    if (previous !== undefined && previous.latestMs === change.latestMs) {
      if (!isEqualMoney(previous.newPrice, change.newPrice)) {
        throw new ConflictingPriceChangeError(
          snapshot.variantId,
          change.latestMs,
          `Conflicting price changes at timestamp ${String(change.latestMs)}`,
        );
      }
      continue;
    }

    deduplicated.push(change);
  }

  const intervals: PriceInterval[] = [
    createPriceInterval(
      snapshot.variantId,
      snapshotPrice,
      { earliestMs: snapshot.capturedAtMs, latestMs: snapshot.capturedAtMs },
      null,
      null,
    ),
  ];

  for (const change of deduplicated) {
    const current = intervals[intervals.length - 1];
    if (current === undefined) {
      continue;
    }

    // Ignore redundant observations that keep the active price unchanged.
    if (isEqualMoney(current.price, change.newPrice)) {
      continue;
    }

    // A subsequent change cannot occur before the previous interval's earliest start.
    const transitionBounds: ChangeTimeBounds = {
      earliestMs: Math.max(change.earliestMs, current.validFrom.earliestMs),
      latestMs: change.latestMs,
    };

    intervals[intervals.length - 1] = createPriceInterval(
      current.variantId,
      current.price,
      current.validFrom,
      transitionBounds,
      current.sourceChangeId,
    );

    intervals.push(
      createPriceInterval(
        snapshot.variantId,
        change.newPrice,
        transitionBounds,
        null,
        change.id ?? null,
      ),
    );
  }

  return intervals;
}

function isWithinOpenEndedRange(range: OpenEndedUtcTimeRange, timestampMs: number): boolean {
  if (range.endMs === null) {
    return timestampMs >= range.startMs;
  }
  return isWithinUtcTimeRange(createUtcTimeRange(range.startMs, range.endMs), timestampMs);
}

/**
 * Classifies whether an interval was certainly live, possibly live (uncertain),
 * or not live at a UTC timestamp.
 */
export function getIntervalCertaintyAt(
  interval: PriceInterval,
  timestampMs: number,
): IntervalCertainty {
  assertValidTimestamp(timestampMs, "timestampMs");

  if (
    interval.certainRange !== null &&
    isWithinOpenEndedRange(interval.certainRange, timestampMs)
  ) {
    return "certain";
  }

  for (const uncertainRange of interval.uncertainRanges) {
    if (isWithinUtcTimeRange(uncertainRange, timestampMs)) {
      return "uncertain";
    }
  }

  return "outside";
}

/**
 * Returns the unique interval that was certainly live at a UTC timestamp,
 * or undefined if the timestamp predates history or falls inside an uncertain transition.
 */
export function getPriceIntervalAt(
  intervals: readonly PriceInterval[],
  timestampMs: number,
): PriceInterval | undefined {
  assertValidTimestamp(timestampMs, "timestampMs");

  for (const interval of intervals) {
    if (getIntervalCertaintyAt(interval, timestampMs) === "certain") {
      return interval;
    }
  }

  return undefined;
}

/**
 * Returns all intervals that were certainly or possibly live at a UTC timestamp.
 */
export function getPossiblePriceIntervalsAt(
  intervals: readonly PriceInterval[],
  timestampMs: number,
): readonly PriceIntervalMatch[] {
  assertValidTimestamp(timestampMs, "timestampMs");

  const matches: PriceIntervalMatch[] = [];
  for (const interval of intervals) {
    const certainty = getIntervalCertaintyAt(interval, timestampMs);
    if (certainty !== "outside") {
      matches.push({ interval, certainty });
    }
  }
  return matches;
}
