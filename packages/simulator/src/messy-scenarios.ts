import { type SimulatedMoney } from "./catalog.js";
import { createSeededRandom } from "./random.js";
import {
  buildIndependentAnswerKey,
  createOverchargeScenario,
  createUnderchargeScenario,
  type BaseScenarioOptions,
  type ScenarioKind,
  type SimulatedPriceChange,
  type SimulatedScenario,
  type VariantObservedBounds,
} from "./scenarios.js";

const MINUTE_MS = 60 * 1_000;

export interface MessyDeliveryStats {
  readonly exactWebhooksDelivered: number;
  readonly missedStartWebhooks: number;
  readonly missedFixWebhooks: number;
  readonly repeatedDeliveries: number;
  readonly redundantScheduledObservations: number;
  readonly outOfOrderDeliveries: number;
}

export interface MessyScenario extends SimulatedScenario {
  readonly scheduledCheckIntervalMs: number;
  readonly observedBoundsByVariant: Readonly<Record<string, VariantObservedBounds>>;
  readonly deliveryStats: MessyDeliveryStats;
}

export interface MessyScenarioOptions extends BaseScenarioOptions {
  /** Whether to simulate an overcharge (default) or undercharge incident. */
  readonly kind?: ScenarioKind;
  /** Markup in bps when kind === "overcharge" (default 1_000 = +10%). */
  readonly markupBasisPoints?: number;
  /** Markdown in bps when kind === "undercharge" (default 9_000 = -90%). */
  readonly markdownBasisPoints?: number;
  /** Interval between scheduled catalog checks in ms (default 30 minutes). */
  readonly scheduledCheckIntervalMs?: number;
  /**
   * Offset in ms applied to the scheduled check grid relative to snapshotAtMs
   * so checks straddle exact change timestamps realistically (default 10 minutes).
   */
  readonly scheduledCheckOffsetMs?: number;
  /** Probability (0..10_000 bps) that a webhook is missed and recovered by scheduled check (default 3_500 = 35%). */
  readonly missedWebhookChanceBps?: number;
  /** Probability (0..10_000 bps) that a delivered change is repeated (default 4_000 = 40%). */
  readonly duplicateChanceBps?: number;
  /** Probability (0..10_000 bps) that a delivered change arrives late / out of order (default 5_000 = 50%). */
  readonly outOfOrderChanceBps?: number;
}

function assertPositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} (${String(value)}) must be a positive safe integer`);
  }
  return value;
}

function assertChanceBps(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 10_000) {
    throw new RangeError(`${label} (${String(value)}) must be an integer between 0 and 10000`);
  }
  return value;
}

/**
 * Finds the scheduled catalog check window [previousCheckMs, discoveryCheckMs]
 * that brackets an event occurring at `eventMs`.
 */
function findBracketingScheduledCheck(
  snapshotAtMs: number,
  checkIntervalMs: number,
  checkOffsetMs: number,
  eventMs: number,
): { readonly earliestMs: number; readonly latestMs: number } {
  const firstCheckMs = snapshotAtMs + checkOffsetMs;
  if (eventMs <= firstCheckMs) {
    return { earliestMs: snapshotAtMs, latestMs: firstCheckMs };
  }

  // Find the smallest k >= 0 such that firstCheckMs + k * checkIntervalMs > eventMs.
  const elapsed = eventMs - firstCheckMs;
  const k = Math.floor(elapsed / checkIntervalMs) + 1;
  const latestMs = firstCheckMs + k * checkIntervalMs;
  const earliestMs = Math.max(snapshotAtMs, latestMs - checkIntervalMs);
  return { earliestMs, latestMs };
}

/**
 * Creates a repeatable scenario with unreliable change delivery: missed webhooks
 * recovered by scheduled catalog checks (producing uncertain change times),
 * duplicate deliveries, redundant scheduled observations, and late/out-of-order arrivals.
 *
 * The answer key accounts for change-time uncertainty independently of @makegood/core.
 */
export function createMessyScenario(options: MessyScenarioOptions): MessyScenario {
  const kind: ScenarioKind = options.kind ?? "overcharge";
  const scheduledCheckIntervalMs = assertPositiveInteger(
    options.scheduledCheckIntervalMs ?? 30 * MINUTE_MS,
    "options.scheduledCheckIntervalMs",
  );
  const scheduledCheckOffsetMs = assertPositiveInteger(
    options.scheduledCheckOffsetMs ?? 10 * MINUTE_MS,
    "options.scheduledCheckOffsetMs",
  );
  if (scheduledCheckOffsetMs >= scheduledCheckIntervalMs) {
    throw new RangeError(
      `options.scheduledCheckOffsetMs (${String(scheduledCheckOffsetMs)}) must be less than options.scheduledCheckIntervalMs (${String(scheduledCheckIntervalMs)})`,
    );
  }

  const missedWebhookChanceBps = assertChanceBps(
    options.missedWebhookChanceBps ?? 3_500,
    "options.missedWebhookChanceBps",
  );
  const duplicateChanceBps = assertChanceBps(
    options.duplicateChanceBps ?? 4_000,
    "options.duplicateChanceBps",
  );
  const outOfOrderChanceBps = assertChanceBps(
    options.outOfOrderChanceBps ?? 5_000,
    "options.outOfOrderChanceBps",
  );

  const base =
    kind === "overcharge"
      ? createOverchargeScenario({
          ...options,
          ...(options.markupBasisPoints !== undefined
            ? { markupBasisPoints: options.markupBasisPoints }
            : {}),
        })
      : createUnderchargeScenario({
          ...options,
          ...(options.markdownBasisPoints !== undefined
            ? { markdownBasisPoints: options.markdownBasisPoints }
            : {}),
        });

  const rng = createSeededRandom(options.seed).fork(`messy-${kind}`);
  const deliveredChanges: SimulatedPriceChange[] = [];
  const observedBoundsMap = new Map<string, VariantObservedBounds>();
  const observedBoundsRecord: Record<string, VariantObservedBounds> = {};

  let exactWebhooksDelivered = 0;
  let missedStartWebhooks = 0;
  let missedFixWebhooks = 0;
  let repeatedDeliveries = 0;
  let redundantScheduledObservations = 0;

  const startBracket = findBracketingScheduledCheck(
    base.snapshotAtMs,
    scheduledCheckIntervalMs,
    scheduledCheckOffsetMs,
    base.mistakeStartedAtMs,
  );
  const fixBracket = findBracketingScheduledCheck(
    base.snapshotAtMs,
    scheduledCheckIntervalMs,
    scheduledCheckOffsetMs,
    base.mistakeFixedAtMs,
  );

  for (let i = 0; i < base.affectedVariantIds.length; i += 1) {
    const variantId = base.affectedVariantIds[i];
    if (variantId === undefined) {
      continue;
    }
    const intendedPrice = base.intendedPrices[variantId];
    const wrongPrice = base.wrongPrices[variantId];
    if (intendedPrice === undefined || wrongPrice === undefined) {
      continue;
    }

    const startMissed = rng.chanceBps(missedWebhookChanceBps);
    const fixMissed = rng.chanceBps(missedWebhookChanceBps);

    const startBounds = startMissed
      ? startBracket
      : { earliestMs: base.mistakeStartedAtMs, latestMs: base.mistakeStartedAtMs };
    const fixBounds = fixMissed
      ? {
          earliestMs: Math.max(fixBracket.earliestMs, startBounds.earliestMs),
          latestMs: fixBracket.latestMs,
        }
      : { earliestMs: base.mistakeFixedAtMs, latestMs: base.mistakeFixedAtMs };

    const variantBounds: VariantObservedBounds = {
      startEarliestMs: startBounds.earliestMs,
      startLatestMs: startBounds.latestMs,
      fixEarliestMs: fixBounds.earliestMs,
      fixLatestMs: fixBounds.latestMs,
    };
    observedBoundsMap.set(variantId, variantBounds);
    observedBoundsRecord[variantId] = variantBounds;

    const startChange: SimulatedPriceChange = startMissed
      ? {
          id: `chk_${kind}_bad_${String(i + 1).padStart(4, "0")}`,
          variantId,
          previousPrice: intendedPrice,
          newPrice: wrongPrice,
          earliestChangedAtMs: startBounds.earliestMs,
          latestChangedAtMs: startBounds.latestMs,
          source: "scheduled-check",
        }
      : {
          id: `wh_${kind}_bad_${String(i + 1).padStart(4, "0")}`,
          variantId,
          previousPrice: intendedPrice,
          newPrice: wrongPrice,
          changedAtMs: base.mistakeStartedAtMs,
          source: "webhook:products/update",
        };

    const fixChange: SimulatedPriceChange = fixMissed
      ? {
          id: `chk_${kind}_fix_${String(i + 1).padStart(4, "0")}`,
          variantId,
          previousPrice: wrongPrice,
          newPrice: intendedPrice,
          earliestChangedAtMs: fixBounds.earliestMs,
          latestChangedAtMs: fixBounds.latestMs,
          source: "scheduled-check",
        }
      : {
          id: `wh_${kind}_fix_${String(i + 1).padStart(4, "0")}`,
          variantId,
          previousPrice: wrongPrice,
          newPrice: intendedPrice,
          changedAtMs: base.mistakeFixedAtMs,
          source: "webhook:products/update",
        };

    if (startMissed) {
      missedStartWebhooks += 1;
    } else {
      exactWebhooksDelivered += 1;
    }
    if (fixMissed) {
      missedFixWebhooks += 1;
    } else {
      exactWebhooksDelivered += 1;
    }

    deliveredChanges.push(startChange, fixChange);

    // Duplicate deliveries of identical webhook/check events.
    if (rng.chanceBps(duplicateChanceBps)) {
      deliveredChanges.push({ ...startChange });
      repeatedDeliveries += 1;
    }
    if (rng.chanceBps(duplicateChanceBps)) {
      deliveredChanges.push({ ...fixChange });
      repeatedDeliveries += 1;
    }

    // When an exact start webhook was delivered, occasionally also emit the later
    // redundant scheduled check observing the same active wrong price.
    if (
      !startMissed &&
      startBracket.latestMs < fixBounds.earliestMs &&
      rng.chanceBps(duplicateChanceBps)
    ) {
      deliveredChanges.push({
        id: `chk_redundant_${String(i + 1).padStart(4, "0")}`,
        variantId,
        previousPrice: wrongPrice,
        newPrice: wrongPrice,
        earliestChangedAtMs: startBracket.earliestMs,
        latestChangedAtMs: startBracket.latestMs,
        source: "scheduled-check",
      });
      redundantScheduledObservations += 1;
    }
  }

  // Simulate late and out-of-order deliveries by swapping selected events with later positions.
  const orderedChanges: SimulatedPriceChange[] = [...deliveredChanges];
  let outOfOrderDeliveries = 0;

  if (outOfOrderChanceBps > 0 && orderedChanges.length > 1) {
    for (let i = 0; i < orderedChanges.length; i += 1) {
      if (!rng.chanceBps(outOfOrderChanceBps)) {
        continue;
      }
      const targetIndex = rng.nextInt(0, orderedChanges.length - 1);
      if (targetIndex === i) {
        continue;
      }
      const left = orderedChanges[i];
      const right = orderedChanges[targetIndex];
      if (left !== undefined && right !== undefined) {
        orderedChanges[i] = right;
        orderedChanges[targetIndex] = left;
        outOfOrderDeliveries += 1;
      }
    }
  }

  const intendedPricesByVariant = new Map<string, SimulatedMoney>(
    Object.entries(base.intendedPrices),
  );
  const wrongPricesByVariant = new Map<string, SimulatedMoney>(Object.entries(base.wrongPrices));

  const answerKey = buildIndependentAnswerKey(
    base.orders,
    base.currency,
    intendedPricesByVariant,
    wrongPricesByVariant,
    observedBoundsMap,
    base.gracePeriodMs,
  );

  return {
    ...base,
    name: `Messy ${kind} incident with unreliable webhooks`,
    description: `${base.description} Includes ${String(missedStartWebhooks + missedFixWebhooks)} missed webhooks recovered by scheduled checks, ${String(repeatedDeliveries)} duplicate deliveries, and ${String(outOfOrderDeliveries)} out-of-order arrivals.`,
    changes: orderedChanges,
    answerKey,
    scheduledCheckIntervalMs,
    observedBoundsByVariant: observedBoundsRecord,
    deliveryStats: {
      exactWebhooksDelivered,
      missedStartWebhooks,
      missedFixWebhooks,
      repeatedDeliveries,
      redundantScheduledObservations,
      outOfOrderDeliveries,
    },
  };
}
