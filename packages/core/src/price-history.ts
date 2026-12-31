import { createMoney, CurrencyMismatchError, isEqualMoney, type Money } from "./money.js";
import { createUtcTimeRange, isWithinUtcTimeRange } from "./time-range.js";

export interface PriceSnapshot {
  readonly variantId: string;
  readonly price: Money;
  /** UTC epoch milliseconds when the snapshot was captured. */
  readonly capturedAtMs: number;
}

export interface PriceChange {
  readonly id?: string;
  readonly variantId: string;
  readonly newPrice: Money;
  /** Exact UTC epoch milliseconds when this price took effect. */
  readonly changedAtMs: number;
  readonly source?: string;
}

/**
 * A half-open UTC interval [validFromMs, validToMs) during which a variant had `price`.
 * `validToMs === null` means the interval is still active.
 */
export interface PriceInterval {
  readonly variantId: string;
  readonly price: Money;
  readonly validFromMs: number;
  readonly validToMs: number | null;
  readonly sourceChangeId: string | null;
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

interface NormalizedChange {
  readonly id: string | undefined;
  readonly variantId: string;
  readonly newPrice: Money;
  readonly changedAtMs: number;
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

    assertValidTimestamp(change.changedAtMs, "change.changedAtMs");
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
      changedAtMs: change.changedAtMs,
    };

    if (entry.id !== undefined) {
      const existing = seenById.get(entry.id);
      if (existing !== undefined) {
        if (
          existing.changedAtMs !== entry.changedAtMs ||
          !isEqualMoney(existing.newPrice, entry.newPrice)
        ) {
          throw new ConflictingPriceChangeError(
            snapshot.variantId,
            entry.changedAtMs,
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
 * Builds contiguous, non-overlapping half-open price intervals from a baseline snapshot
 * and an arbitrary (possibly unsorted or duplicated) list of price changes.
 */
export function buildPriceHistory(
  snapshot: PriceSnapshot,
  changes: readonly PriceChange[],
): readonly PriceInterval[] {
  assertNonEmptyString(snapshot.variantId, "snapshot.variantId");
  assertValidTimestamp(snapshot.capturedAtMs, "snapshot.capturedAtMs");
  const snapshotPrice = assertNonNegativePrice(snapshot.price, "snapshot.price");

  const normalized = validateAndNormalizeChanges(snapshot, snapshotPrice, changes);

  // Changes strictly before the snapshot predate our baseline; including them would
  // fabricate a transition at snapshot.capturedAtMs when the real change time is unknown.
  const relevant = normalized
    .filter((change) => change.changedAtMs >= snapshot.capturedAtMs)
    .sort((left, right) => {
      if (left.changedAtMs !== right.changedAtMs) {
        return left.changedAtMs - right.changedAtMs;
      }
      const idOrder = compareOptionalIds(left.id, right.id);
      if (idOrder !== 0) {
        return idOrder;
      }
      return left.newPrice.amount - right.newPrice.amount;
    });

  // Deduplicate simultaneous identical changes and reject simultaneous conflicting prices.
  const deduplicated: NormalizedChange[] = [];
  for (const change of relevant) {
    if (
      change.changedAtMs === snapshot.capturedAtMs &&
      !isEqualMoney(change.newPrice, snapshotPrice)
    ) {
      throw new ConflictingPriceChangeError(
        snapshot.variantId,
        change.changedAtMs,
        `Change at snapshot time ${String(change.changedAtMs)} conflicts with snapshot price`,
      );
    }

    const previous = deduplicated[deduplicated.length - 1];
    if (previous !== undefined && previous.changedAtMs === change.changedAtMs) {
      if (!isEqualMoney(previous.newPrice, change.newPrice)) {
        throw new ConflictingPriceChangeError(
          snapshot.variantId,
          change.changedAtMs,
          `Conflicting price changes at timestamp ${String(change.changedAtMs)}`,
        );
      }
      continue;
    }

    deduplicated.push(change);
  }

  const intervals: PriceInterval[] = [
    {
      variantId: snapshot.variantId,
      price: snapshotPrice,
      validFromMs: snapshot.capturedAtMs,
      validToMs: null,
      sourceChangeId: null,
    },
  ];

  for (const change of deduplicated) {
    const current = intervals[intervals.length - 1];
    if (current === undefined) {
      continue;
    }

    // Ignore redundant changes that keep the active price unchanged.
    if (isEqualMoney(current.price, change.newPrice)) {
      continue;
    }

    intervals[intervals.length - 1] = {
      ...current,
      validToMs: change.changedAtMs,
    };

    intervals.push({
      variantId: snapshot.variantId,
      price: change.newPrice,
      validFromMs: change.changedAtMs,
      validToMs: null,
      sourceChangeId: change.id ?? null,
    });
  }

  return intervals;
}

/**
 * Finds the active price interval at a UTC timestamp.
 * Closed intervals use half-open [validFromMs, validToMs) bounds;
 * the final open interval matches any timestampMs >= validFromMs.
 */
export function getPriceIntervalAt(
  intervals: readonly PriceInterval[],
  timestampMs: number,
): PriceInterval | undefined {
  assertValidTimestamp(timestampMs, "timestampMs");

  for (const interval of intervals) {
    if (interval.validToMs === null) {
      if (timestampMs >= interval.validFromMs) {
        return interval;
      }
      continue;
    }

    const range = createUtcTimeRange(interval.validFromMs, interval.validToMs);
    if (isWithinUtcTimeRange(range, timestampMs)) {
      return interval;
    }
  }

  return undefined;
}
