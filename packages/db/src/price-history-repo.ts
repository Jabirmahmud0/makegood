import {
  buildPriceHistory,
  createMoney,
  createUtcTimeRange,
  type Money,
  type OpenEndedUtcTimeRange,
  type PriceChange,
  type PriceInterval,
  type PriceSnapshot,
  type UtcTimeRange,
} from "@makegood/core";
import { and, asc, eq, gte, inArray, lt } from "drizzle-orm";
import { type MakegoodDb } from "./client.js";
import { changes, priceIntervals } from "./schema.js";

export type ChangeRow = typeof changes.$inferSelect;
export type PriceIntervalRow = typeof priceIntervals.$inferSelect;

export interface RecordPriceChangeInput {
  readonly id: string;
  readonly variantId: string;
  readonly previousPrice?: Money | null;
  readonly newPrice: Money;
  /** Exact UTC ms when known; otherwise provide earliestChangedAtMs and latestChangedAtMs. */
  readonly changedAtMs?: number;
  readonly earliestChangedAtMs?: number;
  readonly latestChangedAtMs?: number;
  readonly source: string;
  /** Optional external event ID for deduplicating repeated webhook deliveries. */
  readonly sourceEventId?: string | null;
  readonly agentName?: string | null;
  readonly agentSessionId?: string | null;
}

export interface ListChangesOptions {
  readonly variantId?: string;
  /** Inclusive UTC start timestamp filter on latestChangedAt. */
  readonly fromMs?: number;
  /** Exclusive UTC end timestamp filter on latestChangedAt. */
  readonly toMs?: number;
}

export interface RecordChangesResult {
  readonly insertedCount: number;
  readonly rebuiltVariantIds: readonly string[];
}

function resolveChangeTimestamps(input: RecordPriceChangeInput): {
  readonly earliestMs: number;
  readonly latestMs: number;
} {
  if (input.changedAtMs !== undefined) {
    if (!Number.isSafeInteger(input.changedAtMs)) {
      throw new RangeError(`changedAtMs (${String(input.changedAtMs)}) must be a safe integer`);
    }
    return { earliestMs: input.changedAtMs, latestMs: input.changedAtMs };
  }

  if (input.earliestChangedAtMs === undefined || input.latestChangedAtMs === undefined) {
    throw new RangeError(
      `Change "${input.id}" must provide either changedAtMs or both earliestChangedAtMs and latestChangedAtMs`,
    );
  }
  if (
    !Number.isSafeInteger(input.earliestChangedAtMs) ||
    !Number.isSafeInteger(input.latestChangedAtMs)
  ) {
    throw new RangeError("earliestChangedAtMs and latestChangedAtMs must be safe integers");
  }
  if (input.earliestChangedAtMs > input.latestChangedAtMs) {
    throw new RangeError(
      `earliestChangedAtMs (${String(input.earliestChangedAtMs)}) must be <= latestChangedAtMs (${String(input.latestChangedAtMs)})`,
    );
  }

  return { earliestMs: input.earliestChangedAtMs, latestMs: input.latestChangedAtMs };
}

function deriveIntervalPartsFromDates(
  validFromEarliestMs: number,
  validFromLatestMs: number,
  validToEarliestMs: number | null,
  validToLatestMs: number | null,
): {
  readonly certainRange: OpenEndedUtcTimeRange | null;
  readonly uncertainRanges: readonly UtcTimeRange[];
} {
  if (validToEarliestMs === null || validToLatestMs === null) {
    const uncertainRanges: UtcTimeRange[] = [];
    if (validFromEarliestMs < validFromLatestMs) {
      uncertainRanges.push(createUtcTimeRange(validFromEarliestMs, validFromLatestMs));
    }
    return {
      certainRange: { startMs: validFromLatestMs, endMs: null },
      uncertainRanges,
    };
  }

  if (validFromLatestMs >= validToEarliestMs) {
    const uncertainRanges: UtcTimeRange[] = [];
    if (validFromEarliestMs < validToLatestMs) {
      uncertainRanges.push(createUtcTimeRange(validFromEarliestMs, validToLatestMs));
    }
    return { certainRange: null, uncertainRanges };
  }

  const uncertainRanges: UtcTimeRange[] = [];
  if (validFromEarliestMs < validFromLatestMs) {
    uncertainRanges.push(createUtcTimeRange(validFromEarliestMs, validFromLatestMs));
  }
  if (validToEarliestMs < validToLatestMs) {
    uncertainRanges.push(createUtcTimeRange(validToEarliestMs, validToLatestMs));
  }

  return {
    certainRange: { startMs: validFromLatestMs, endMs: validToEarliestMs },
    uncertainRanges,
  };
}

function hydratePriceInterval(row: PriceIntervalRow): PriceInterval {
  const validFromEarliestMs = row.validFromEarliest.getTime();
  const validFromLatestMs = row.validFromLatest.getTime();
  const validToEarliestMs = row.validToEarliest !== null ? row.validToEarliest.getTime() : null;
  const validToLatestMs = row.validToLatest !== null ? row.validToLatest.getTime() : null;

  const { certainRange, uncertainRanges } = deriveIntervalPartsFromDates(
    validFromEarliestMs,
    validFromLatestMs,
    validToEarliestMs,
    validToLatestMs,
  );

  return {
    variantId: row.variantId,
    price: createMoney(row.priceAmount, row.currency),
    validFrom: { earliestMs: validFromEarliestMs, latestMs: validFromLatestMs },
    validTo:
      validToEarliestMs !== null && validToLatestMs !== null
        ? { earliestMs: validToEarliestMs, latestMs: validToLatestMs }
        : null,
    certainRange,
    uncertainRanges,
    sourceChangeId: row.sourceChangeId,
  };
}

function rowToCorePriceChange(row: ChangeRow): PriceChange {
  const earliestMs = row.earliestChangedAt.getTime();
  const latestMs = row.latestChangedAt.getTime();
  const newPrice = createMoney(row.newPriceAmount, row.currency);

  if (earliestMs === latestMs) {
    return {
      id: row.id,
      variantId: row.variantId,
      newPrice,
      changedAtMs: latestMs,
      source: row.source,
    };
  }

  return {
    id: row.id,
    variantId: row.variantId,
    newPrice,
    earliestChangedAtMs: earliestMs,
    latestChangedAtMs: latestMs,
    source: row.source,
  };
}

async function rebuildVariantPriceIntervalsTx(
  tx: MakegoodDb,
  storeId: string,
  variantId: string,
): Promise<readonly PriceInterval[]> {
  const variantChanges = await tx
    .select()
    .from(changes)
    .where(and(eq(changes.storeId, storeId), eq(changes.variantId, variantId)))
    .orderBy(asc(changes.latestChangedAt), asc(changes.id));

  if (variantChanges.length === 0) {
    return [];
  }

  // Prefer the earliest explicit snapshot record as the baseline; fall back to the earliest change
  // if a variant was first observed via a webhook before a snapshot existed.
  const baselineRow = variantChanges.find((row) => row.source === "snapshot") ?? variantChanges[0];
  if (baselineRow === undefined) {
    return [];
  }

  const snapshot: PriceSnapshot = {
    variantId,
    price: createMoney(baselineRow.newPriceAmount, baselineRow.currency),
    capturedAtMs: baselineRow.latestChangedAt.getTime(),
  };

  const subsequentChanges: PriceChange[] = variantChanges
    .filter((row) => row.id !== baselineRow.id)
    .map(rowToCorePriceChange);

  const canonicalIntervals = buildPriceHistory(snapshot, subsequentChanges);

  await tx
    .delete(priceIntervals)
    .where(and(eq(priceIntervals.storeId, storeId), eq(priceIntervals.variantId, variantId)));

  if (canonicalIntervals.length > 0) {
    await tx.insert(priceIntervals).values(
      canonicalIntervals.map((interval, index) => ({
        id: `pi:${storeId}:${variantId}:${String(index)}:${String(interval.validFrom.latestMs)}`,
        storeId,
        variantId,
        priceAmount: interval.price.amount,
        currency: interval.price.currency,
        validFromEarliest: new Date(interval.validFrom.earliestMs),
        validFromLatest: new Date(interval.validFrom.latestMs),
        validToEarliest: interval.validTo !== null ? new Date(interval.validTo.earliestMs) : null,
        validToLatest: interval.validTo !== null ? new Date(interval.validTo.latestMs) : null,
        sourceChangeId: interval.sourceChangeId,
      })),
    );
  }

  return canonicalIntervals;
}

/**
 * Persists a baseline catalog snapshot for one store (FR-1) and builds initial
 * open-ended price intervals for each snapshotted variant.
 */
export async function saveCatalogSnapshot(
  db: MakegoodDb,
  storeId: string,
  snapshots: readonly PriceSnapshot[],
): Promise<RecordChangesResult> {
  const inputs: RecordPriceChangeInput[] = snapshots.map((snap) => ({
    id: `snap:${storeId}:${snap.variantId}:${String(snap.capturedAtMs)}`,
    variantId: snap.variantId,
    previousPrice: null,
    newPrice: createMoney(snap.price.amount, snap.price.currency),
    changedAtMs: snap.capturedAtMs,
    source: "snapshot",
    sourceEventId: `snapshot:${snap.variantId}:${String(snap.capturedAtMs)}`,
  }));

  return recordPriceChanges(db, storeId, inputs);
}

/**
 * Persists one or more price changes for a single store and atomically rebuilds
 * the canonical `price_intervals` for every touched variant.
 *
 * Repeated deliveries with the same `sourceEventId` or `id` are ignored cleanly,
 * and out-of-order deliveries converge to the exact same price intervals.
 */
export async function recordPriceChanges(
  db: MakegoodDb,
  storeId: string,
  inputs: readonly RecordPriceChangeInput[],
): Promise<RecordChangesResult> {
  if (inputs.length === 0) {
    return { insertedCount: 0, rebuiltVariantIds: [] };
  }

  return db.transaction(async (tx) => {
    let insertedCount = 0;
    const touchedVariants = new Set<string>();

    for (const input of inputs) {
      const validNewPrice = createMoney(input.newPrice.amount, input.newPrice.currency);
      if (validNewPrice.amount < 0) {
        throw new RangeError(`newPrice (${String(validNewPrice.amount)}) cannot be negative`);
      }

      let previousPriceAmount: number | null = null;
      if (input.previousPrice !== undefined && input.previousPrice !== null) {
        const validPrev = createMoney(input.previousPrice.amount, input.previousPrice.currency);
        if (validPrev.amount < 0) {
          throw new RangeError(`previousPrice (${String(validPrev.amount)}) cannot be negative`);
        }
        if (validPrev.currency !== validNewPrice.currency) {
          throw new RangeError(
            `previousPrice currency "${validPrev.currency}" does not match newPrice currency "${validNewPrice.currency}"`,
          );
        }
        previousPriceAmount = validPrev.amount;
      }

      const { earliestMs, latestMs } = resolveChangeTimestamps(input);

      const inserted = await tx
        .insert(changes)
        .values({
          id: input.id,
          storeId,
          variantId: input.variantId,
          previousPriceAmount,
          newPriceAmount: validNewPrice.amount,
          currency: validNewPrice.currency,
          earliestChangedAt: new Date(earliestMs),
          latestChangedAt: new Date(latestMs),
          source: input.source,
          sourceEventId: input.sourceEventId ?? null,
          agentName: input.agentName ?? null,
          agentSessionId: input.agentSessionId ?? null,
        })
        .onConflictDoNothing()
        .returning({ id: changes.id });

      if (inserted.length > 0) {
        insertedCount += 1;
        touchedVariants.add(input.variantId);
      } else {
        // Ensure a primary-key collision with another store's change never silently drops a write.
        const existingById = await tx
          .select({ storeId: changes.storeId })
          .from(changes)
          .where(eq(changes.id, input.id))
          .limit(1);
        if (existingById[0] !== undefined && existingById[0].storeId !== storeId) {
          throw new RangeError(
            `Change id "${input.id}" conflicts with an existing record from another store`,
          );
        }
      }
    }

    const rebuiltVariantIds = [...touchedVariants].sort();
    for (const variantId of rebuiltVariantIds) {
      await rebuildVariantPriceIntervalsTx(tx, storeId, variantId);
    }

    return { insertedCount, rebuiltVariantIds };
  });
}

export async function recordPriceChange(
  db: MakegoodDb,
  storeId: string,
  input: RecordPriceChangeInput,
): Promise<RecordChangesResult> {
  return recordPriceChanges(db, storeId, [input]);
}

/**
 * Lists stored price changes strictly for one store, with optional variant and
 * half-open UTC time-range [fromMs, toMs) filters.
 */
export async function listChangesForStore(
  db: MakegoodDb,
  storeId: string,
  options: ListChangesOptions = {},
): Promise<readonly ChangeRow[]> {
  const conditions = [eq(changes.storeId, storeId)];
  if (options.variantId !== undefined) {
    conditions.push(eq(changes.variantId, options.variantId));
  }
  if (options.fromMs !== undefined) {
    conditions.push(gte(changes.latestChangedAt, new Date(options.fromMs)));
  }
  if (options.toMs !== undefined) {
    conditions.push(lt(changes.latestChangedAt, new Date(options.toMs)));
  }

  return db
    .select()
    .from(changes)
    .where(and(...conditions))
    .orderBy(asc(changes.latestChangedAt), asc(changes.id));
}

/**
 * Loads the persisted canonical `PriceInterval[]` for one variant in one store.
 */
export async function getPriceIntervalsForVariant(
  db: MakegoodDb,
  storeId: string,
  variantId: string,
): Promise<readonly PriceInterval[]> {
  const rows = await db
    .select()
    .from(priceIntervals)
    .where(and(eq(priceIntervals.storeId, storeId), eq(priceIntervals.variantId, variantId)))
    .orderBy(asc(priceIntervals.validFromLatest), asc(priceIntervals.id));

  return rows.map(hydratePriceInterval);
}

/**
 * Loads persisted `PriceInterval[]` for one store (optionally restricted to specific variants),
 * grouped by `variantId`.
 */
export async function listPriceIntervalsForStore(
  db: MakegoodDb,
  storeId: string,
  variantIds?: readonly string[],
): Promise<ReadonlyMap<string, readonly PriceInterval[]>> {
  if (variantIds !== undefined && variantIds.length === 0) {
    return new Map();
  }

  const conditions = [eq(priceIntervals.storeId, storeId)];
  if (variantIds !== undefined) {
    conditions.push(inArray(priceIntervals.variantId, [...variantIds]));
  }

  const rows = await db
    .select()
    .from(priceIntervals)
    .where(and(...conditions))
    .orderBy(
      asc(priceIntervals.variantId),
      asc(priceIntervals.validFromLatest),
      asc(priceIntervals.id),
    );

  const grouped = new Map<string, PriceInterval[]>();
  for (const row of rows) {
    const hydrated = hydratePriceInterval(row);
    const list = grouped.get(row.variantId);
    if (list !== undefined) {
      list.push(hydrated);
    } else {
      grouped.set(row.variantId, [hydrated]);
    }
  }

  return grouped;
}
