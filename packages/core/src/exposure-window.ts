import { createMoney, CurrencyMismatchError, isEqualMoney, type Money } from "./money.js";
import {
  type ChangeTimeBounds,
  type OpenEndedUtcTimeRange,
  type PriceInterval,
} from "./price-history.js";
import { createUtcTimeRange, isWithinUtcTimeRange, type UtcTimeRange } from "./time-range.js";

/** Default 60-minute checkout grace period after a wrong price is fixed (PRD section 16). */
export const DEFAULT_GRACE_PERIOD_MS = 60 * 60 * 1_000;

export interface ExposureWindowOptions {
  /** The price that should have applied during the incident (confirmed by the merchant). */
  readonly intendedPrice: Money;
  /**
   * Grace period in milliseconds after a wrong price ends, catching orders whose
   * checkout began before the price was corrected. Defaults to 60 minutes.
   */
  readonly gracePeriodMs?: number;
  /**
   * Optional half-open UTC range [startMs, endMs) bounding the incident so older
   * historical prices before the incident are not treated as exposure windows.
   */
  readonly incidentRange?: OpenEndedUtcTimeRange;
  /**
   * Optional list of wrong-change IDs selected for the incident (FR-6).
   * When provided, only intervals started by one of these change IDs become windows,
   * excluding legitimate price changes that occurred during the incident.
   */
  readonly includedChangeIds?: readonly string[];
}

export interface ExposureWindow {
  readonly variantId: string;
  readonly wrongPrice: Money;
  readonly intendedPrice: Money;
  readonly sourceChangeId: string | null;
  readonly validFrom: ChangeTimeBounds;
  readonly validTo: ChangeTimeBounds | null;
  readonly certainRange: OpenEndedUtcTimeRange | null;
  readonly uncertainRanges: readonly UtcTimeRange[];
  readonly gracePeriodRange: UtcTimeRange | null;
  /** True while the wrong price is still active (validTo === null). */
  readonly isOpen: boolean;
  /**
   * UTC epoch milliseconds when both the wrong price and its grace period have ended,
   * or null while the wrong price is still active.
   */
  readonly monitoringEndsAtMs: number | null;
}

export type ExposureWindowPosition = "certain" | "uncertain" | "grace_period" | "outside";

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

function assertValidGracePeriod(gracePeriodMs: number): number {
  if (!Number.isSafeInteger(gracePeriodMs) || gracePeriodMs < 0) {
    throw new RangeError(
      `gracePeriodMs (${String(gracePeriodMs)}) must be a non-negative safe integer`,
    );
  }
  return gracePeriodMs === 0 ? 0 : gracePeriodMs;
}

function assertValidOpenEndedRange(range: OpenEndedUtcTimeRange, label: string): void {
  assertValidTimestamp(range.startMs, `${label}.startMs`);
  if (range.endMs !== null) {
    assertValidTimestamp(range.endMs, `${label}.endMs`);
    if (range.endMs < range.startMs) {
      throw new RangeError(
        `${label}.endMs (${String(range.endMs)}) must be greater than or equal to ${label}.startMs (${String(range.startMs)})`,
      );
    }
  }
}

function intervalOverlapsIncidentRange(
  interval: PriceInterval,
  incidentRange: OpenEndedUtcTimeRange,
): boolean {
  if (incidentRange.endMs !== null && incidentRange.endMs === incidentRange.startMs) {
    return false;
  }

  const intervalStart = interval.validFrom.earliestMs;
  const intervalEnd = interval.validTo === null ? null : interval.validTo.latestMs;

  if (intervalEnd !== null && intervalEnd <= incidentRange.startMs) {
    return false;
  }
  if (incidentRange.endMs !== null && intervalStart >= incidentRange.endMs) {
    return false;
  }
  return true;
}

/**
 * Calculates exposure windows for a variant's price history given an incident's
 * intended price and grace period. Each separate period at a wrong price produces
 * its own window.
 */
export function calculateExposureWindows(
  intervals: readonly PriceInterval[],
  options: ExposureWindowOptions,
): readonly ExposureWindow[] {
  const intendedPrice = assertNonNegativePrice(options.intendedPrice, "options.intendedPrice");
  const gracePeriodMs = assertValidGracePeriod(options.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS);

  if (options.incidentRange !== undefined) {
    assertValidOpenEndedRange(options.incidentRange, "options.incidentRange");
  }

  const includedChangeIdSet =
    options.includedChangeIds !== undefined ? new Set(options.includedChangeIds) : null;

  let expectedVariantId: string | null = null;
  const windows: ExposureWindow[] = [];

  for (const interval of intervals) {
    if (expectedVariantId === null) {
      expectedVariantId = interval.variantId;
    } else if (interval.variantId !== expectedVariantId) {
      throw new RangeError(
        `Mixed variantIds in intervals: expected "${expectedVariantId}", got "${interval.variantId}"`,
      );
    }

    const intervalPrice = assertNonNegativePrice(interval.price, "interval.price");
    if (intervalPrice.currency !== intendedPrice.currency) {
      throw new CurrencyMismatchError(intendedPrice.currency, intervalPrice.currency);
    }

    // If the price matched the intended price, customers were not exposed to a mistake.
    if (isEqualMoney(intervalPrice, intendedPrice)) {
      continue;
    }

    if (
      options.incidentRange !== undefined &&
      !intervalOverlapsIncidentRange(interval, options.incidentRange)
    ) {
      continue;
    }

    if (
      includedChangeIdSet !== null &&
      (interval.sourceChangeId === null || !includedChangeIdSet.has(interval.sourceChangeId))
    ) {
      continue;
    }

    if (interval.validTo === null) {
      windows.push({
        variantId: interval.variantId,
        wrongPrice: intervalPrice,
        intendedPrice,
        sourceChangeId: interval.sourceChangeId,
        validFrom: interval.validFrom,
        validTo: null,
        certainRange: interval.certainRange,
        uncertainRanges: interval.uncertainRanges,
        gracePeriodRange: null,
        isOpen: true,
        monitoringEndsAtMs: null,
      });
      continue;
    }

    const graceEndMs = interval.validTo.latestMs + gracePeriodMs;
    assertValidTimestamp(graceEndMs, "gracePeriodRange.endMs");

    const gracePeriodRange =
      gracePeriodMs > 0 ? createUtcTimeRange(interval.validTo.latestMs, graceEndMs) : null;

    windows.push({
      variantId: interval.variantId,
      wrongPrice: intervalPrice,
      intendedPrice,
      sourceChangeId: interval.sourceChangeId,
      validFrom: interval.validFrom,
      validTo: interval.validTo,
      certainRange: interval.certainRange,
      uncertainRanges: interval.uncertainRanges,
      gracePeriodRange,
      isOpen: false,
      monitoringEndsAtMs: graceEndMs,
    });
  }

  return windows;
}

function isWithinOpenEndedRange(range: OpenEndedUtcTimeRange, timestampMs: number): boolean {
  if (range.endMs === null) {
    return timestampMs >= range.startMs;
  }
  return isWithinUtcTimeRange(createUtcTimeRange(range.startMs, range.endMs), timestampMs);
}

/**
 * Classifies where a UTC timestamp falls relative to an exposure window.
 */
export function classifyTimestampInExposureWindow(
  window: ExposureWindow,
  timestampMs: number,
): ExposureWindowPosition {
  assertValidTimestamp(timestampMs, "timestampMs");

  if (window.certainRange !== null && isWithinOpenEndedRange(window.certainRange, timestampMs)) {
    return "certain";
  }

  for (const uncertainRange of window.uncertainRanges) {
    if (isWithinUtcTimeRange(uncertainRange, timestampMs)) {
      return "uncertain";
    }
  }

  if (
    window.gracePeriodRange !== null &&
    isWithinUtcTimeRange(window.gracePeriodRange, timestampMs)
  ) {
    return "grace_period";
  }

  return "outside";
}

/**
 * Returns true once both the wrong price and its post-fix grace period have ended
 * at the given UTC `nowMs` (FR-14).
 */
export function isExposureWindowMonitoringComplete(window: ExposureWindow, nowMs: number): boolean {
  assertValidTimestamp(nowMs, "nowMs");
  if (window.monitoringEndsAtMs === null) {
    return false;
  }
  return nowMs >= window.monitoringEndsAtMs;
}
