import {
  createMoney,
  DEFAULT_GRACE_PERIOD_MS,
  type ExposureWindow,
  type Money,
} from "@makegood/core";
import { and, asc, desc, eq } from "drizzle-orm";
import { type MakegoodDb } from "./client.js";
import {
  affectedLines,
  auditEvents,
  incidents,
  type AffectedLineConfidence,
  type AuditActorType,
  type IncidentKind,
  type IncidentStatus,
  type StoredMoneyRecord,
} from "./schema.js";

export type IncidentRow = typeof incidents.$inferSelect;
export type AffectedLineRow = typeof affectedLines.$inferSelect;
export type AuditEventRow = typeof auditEvents.$inferSelect;

export interface CreateIncidentInput {
  readonly id: string;
  readonly kind: IncidentKind;
  readonly title: string;
  readonly currency: string;
  readonly gracePeriodMs?: number;
  readonly intendedPrices: Readonly<Record<string, Money>>;
  readonly exposureWindows?: readonly ExposureWindow[];
  /** Defaults to "suggested" (FR-9). Pass "confirmed" only with confirmedBy + confirmedAtMs. */
  readonly status?: "suggested" | "confirmed";
  readonly confirmedBy?: string;
  readonly confirmedAtMs?: number;
  readonly actorType?: AuditActorType;
  readonly actorId?: string;
}

export interface ConfirmIncidentInput {
  readonly confirmedBy: string;
  readonly confirmedAtMs: number;
  readonly intendedPrices: Readonly<Record<string, Money>>;
  readonly exposureWindows: readonly ExposureWindow[];
  readonly kind?: IncidentKind;
  readonly title?: string;
  readonly gracePeriodMs?: number;
}

export interface DismissIncidentInput {
  readonly dismissedBy: string;
  readonly dismissedAtMs: number;
  readonly reason?: string;
}

export interface ListIncidentsOptions {
  readonly status?: IncidentStatus;
}

export interface StoreAffectedLineInput {
  readonly id: string;
  readonly orderId: string;
  readonly orderLineId: string;
  readonly variantId: string;
  readonly placedAtMs: number;
  readonly confidence: AffectedLineConfidence;
  readonly reasonCode: string;
  readonly reason: string;
  readonly quantity: number;
  readonly effectiveQuantity: number;
  readonly unitPriceCharged: Money;
  readonly intendedUnitPrice: Money;
  readonly owedToCustomer: Money;
  readonly merchantLoss: Money;
  readonly needsReview: boolean;
  readonly evidence: Record<string, unknown>;
}

export interface ListAffectedLinesOptions {
  readonly confidence?: AffectedLineConfidence;
  readonly orderId?: string;
}

export interface AffectedOrderSummary {
  readonly orderId: string;
  readonly placedAtMs: number;
  readonly currency: string;
  readonly highestConfidence: AffectedLineConfidence;
  readonly confirmedLineCount: number;
  readonly possibleLineCount: number;
  readonly confirmedOwed: Money;
  readonly possibleAdditionalOwed: Money;
  readonly totalMerchantLoss: Money;
  readonly needsReview: boolean;
  readonly lines: readonly AffectedLineRow[];
}

function assertNonEmpty(value: string, label: string): void {
  if (value.trim().length === 0) {
    throw new RangeError(`${label} must be a non-empty string`);
  }
}

function assertValidTimestamp(ms: number, label: string): void {
  if (!Number.isSafeInteger(ms)) {
    throw new RangeError(`${label} (${String(ms)}) must be a safe integer UTC timestamp`);
  }
}

function serializeIntendedPrices(
  intendedPrices: Readonly<Record<string, Money>>,
  expectedCurrency: string,
): Readonly<Record<string, StoredMoneyRecord>> {
  const serialized: Record<string, StoredMoneyRecord> = {};
  for (const [variantId, money] of Object.entries(intendedPrices)) {
    assertNonEmpty(variantId, "intendedPrices variantId");
    const valid = createMoney(money.amount, money.currency);
    if (valid.amount < 0) {
      throw new RangeError(`Intended price for "${variantId}" cannot be negative`);
    }
    if (valid.currency !== expectedCurrency) {
      throw new RangeError(
        `Intended price currency "${valid.currency}" for "${variantId}" does not match incident currency "${expectedCurrency}"`,
      );
    }
    serialized[variantId] = { amount: valid.amount, currency: valid.currency };
  }
  return serialized;
}

function serializeExposureWindows(
  windows: readonly ExposureWindow[],
): readonly Record<string, unknown>[] {
  return windows.map((win) => ({
    variantId: win.variantId,
    wrongPrice: { amount: win.wrongPrice.amount, currency: win.wrongPrice.currency },
    intendedPrice: { amount: win.intendedPrice.amount, currency: win.intendedPrice.currency },
    sourceChangeId: win.sourceChangeId,
    validFrom: win.validFrom,
    validTo: win.validTo,
    certainRange: win.certainRange,
    uncertainRanges: win.uncertainRanges,
    gracePeriodRange: win.gracePeriodRange,
    isOpen: win.isOpen,
    monitoringEndsAtMs: win.monitoringEndsAtMs,
  }));
}

/**
 * Creates a new incident for one store (defaulting to "suggested" per FR-9)
 * and records an append-only audit event in the same transaction.
 */
export async function createIncident(
  db: MakegoodDb,
  storeId: string,
  input: CreateIncidentInput,
): Promise<IncidentRow> {
  assertNonEmpty(storeId, "storeId");
  assertNonEmpty(input.id, "input.id");
  assertNonEmpty(input.title, "input.title");

  const status = input.status ?? "suggested";
  const gracePeriodMs = input.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS;
  if (!Number.isSafeInteger(gracePeriodMs) || gracePeriodMs < 0) {
    throw new RangeError("gracePeriodMs must be a non-negative safe integer");
  }

  if (status === "confirmed") {
    if (input.confirmedBy === undefined || input.confirmedAtMs === undefined) {
      throw new RangeError(
        'Creating a "confirmed" incident requires confirmedBy and confirmedAtMs (FR-9)',
      );
    }
    assertNonEmpty(input.confirmedBy, "input.confirmedBy");
    assertValidTimestamp(input.confirmedAtMs, "input.confirmedAtMs");
  }

  const intendedPricesJson = serializeIntendedPrices(input.intendedPrices, input.currency);
  const exposureWindowsJson = serializeExposureWindows(input.exposureWindows ?? []);

  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(incidents)
      .values({
        id: input.id,
        storeId,
        status,
        kind: input.kind,
        title: input.title,
        currency: input.currency,
        gracePeriodMs,
        intendedPricesJson,
        exposureWindowsJson,
        confirmedBy: status === "confirmed" ? (input.confirmedBy ?? null) : null,
        confirmedAt:
          status === "confirmed" && input.confirmedAtMs !== undefined
            ? new Date(input.confirmedAtMs)
            : null,
      })
      .returning();

    const created = inserted[0];
    if (created === undefined) {
      throw new Error(`Failed to create incident "${input.id}"`);
    }

    await tx.insert(auditEvents).values({
      id: `aud:${storeId}:${input.id}:created`,
      storeId,
      incidentId: input.id,
      actorType: input.actorType ?? (status === "confirmed" ? "human" : "system"),
      actorId: input.actorId ?? input.confirmedBy ?? "makegood-engine",
      eventType: status === "confirmed" ? "incident.created_confirmed" : "incident.suggested",
      detailsJson: {
        kind: input.kind,
        variantCount: Object.keys(intendedPricesJson).length,
        windowCount: exposureWindowsJson.length,
      },
    });

    return created;
  });
}

/**
 * Confirms an incident's intended prices and exposure windows on behalf of a person (FR-8, FR-9).
 * Returns undefined if the incident does not exist in `storeId`.
 */
export async function confirmIncident(
  db: MakegoodDb,
  storeId: string,
  incidentId: string,
  input: ConfirmIncidentInput,
): Promise<IncidentRow | undefined> {
  assertNonEmpty(storeId, "storeId");
  assertNonEmpty(incidentId, "incidentId");
  assertNonEmpty(input.confirmedBy, "input.confirmedBy");
  assertValidTimestamp(input.confirmedAtMs, "input.confirmedAtMs");

  return db.transaction(async (tx) => {
    const existingRows = await tx
      .select()
      .from(incidents)
      .where(and(eq(incidents.storeId, storeId), eq(incidents.id, incidentId)))
      .limit(1);

    const existing = existingRows[0];
    if (existing === undefined) {
      return undefined;
    }

    if (existing.status !== "suggested" && existing.status !== "confirmed") {
      throw new RangeError(
        `Cannot confirm incident "${incidentId}" while status is "${existing.status}"`,
      );
    }

    const intendedPricesJson = serializeIntendedPrices(input.intendedPrices, existing.currency);
    const exposureWindowsJson = serializeExposureWindows(input.exposureWindows);
    const confirmedDate = new Date(input.confirmedAtMs);

    const updatedRows = await tx
      .update(incidents)
      .set({
        status: "confirmed",
        kind: input.kind ?? existing.kind,
        title: input.title ?? existing.title,
        gracePeriodMs: input.gracePeriodMs ?? existing.gracePeriodMs,
        intendedPricesJson,
        exposureWindowsJson,
        confirmedBy: input.confirmedBy,
        confirmedAt: confirmedDate,
        updatedAt: confirmedDate,
      })
      .where(and(eq(incidents.storeId, storeId), eq(incidents.id, incidentId)))
      .returning();

    const updated = updatedRows[0];
    if (updated === undefined) {
      return undefined;
    }

    await tx.insert(auditEvents).values({
      id: `aud:${storeId}:${incidentId}:confirmed:${String(input.confirmedAtMs)}`,
      storeId,
      incidentId,
      actorType: "human",
      actorId: input.confirmedBy,
      eventType: "incident.confirmed",
      detailsJson: {
        variantCount: Object.keys(intendedPricesJson).length,
        windowCount: exposureWindowsJson.length,
      },
    });

    return updated;
  });
}

/**
 * Dismisses a suggested incident so it will not be traced or recovered.
 * Returns undefined if the incident does not exist in `storeId`.
 */
export async function dismissIncident(
  db: MakegoodDb,
  storeId: string,
  incidentId: string,
  input: DismissIncidentInput,
): Promise<IncidentRow | undefined> {
  assertNonEmpty(storeId, "storeId");
  assertNonEmpty(incidentId, "incidentId");
  assertNonEmpty(input.dismissedBy, "input.dismissedBy");
  assertValidTimestamp(input.dismissedAtMs, "input.dismissedAtMs");

  return db.transaction(async (tx) => {
    const existingRows = await tx
      .select()
      .from(incidents)
      .where(and(eq(incidents.storeId, storeId), eq(incidents.id, incidentId)))
      .limit(1);

    const existing = existingRows[0];
    if (existing === undefined) {
      return undefined;
    }
    if (existing.status !== "suggested" && existing.status !== "confirmed") {
      throw new RangeError(
        `Cannot dismiss incident "${incidentId}" while status is "${existing.status}"`,
      );
    }

    const updatedRows = await tx
      .update(incidents)
      .set({
        status: "dismissed",
        updatedAt: new Date(input.dismissedAtMs),
      })
      .where(and(eq(incidents.storeId, storeId), eq(incidents.id, incidentId)))
      .returning();

    const updated = updatedRows[0];
    if (updated === undefined) {
      return undefined;
    }

    await tx.insert(auditEvents).values({
      id: `aud:${storeId}:${incidentId}:dismissed:${String(input.dismissedAtMs)}`,
      storeId,
      incidentId,
      actorType: "human",
      actorId: input.dismissedBy,
      eventType: "incident.dismissed",
      detailsJson: {
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      },
    });

    return updated;
  });
}

export async function getIncidentById(
  db: MakegoodDb,
  storeId: string,
  incidentId: string,
): Promise<IncidentRow | undefined> {
  const rows = await db
    .select()
    .from(incidents)
    .where(and(eq(incidents.storeId, storeId), eq(incidents.id, incidentId)))
    .limit(1);
  return rows[0];
}

export async function listIncidentsForStore(
  db: MakegoodDb,
  storeId: string,
  options: ListIncidentsOptions = {},
): Promise<readonly IncidentRow[]> {
  const conditions = [eq(incidents.storeId, storeId)];
  if (options.status !== undefined) {
    conditions.push(eq(incidents.status, options.status));
  }

  return db
    .select()
    .from(incidents)
    .where(and(...conditions))
    .orderBy(desc(incidents.createdAt), asc(incidents.id));
}

/**
 * Atomically replaces the traced affected lines for one incident owned by `storeId`,
 * supporting continuous re-scans until the exposure window and grace period close (FR-14).
 */
export async function replaceAffectedLinesForIncident(
  db: MakegoodDb,
  storeId: string,
  incidentId: string,
  lines: readonly StoreAffectedLineInput[],
): Promise<number> {
  assertNonEmpty(storeId, "storeId");
  assertNonEmpty(incidentId, "incidentId");

  return db.transaction(async (tx) => {
    const owned = await tx
      .select({ id: incidents.id, currency: incidents.currency })
      .from(incidents)
      .where(and(eq(incidents.storeId, storeId), eq(incidents.id, incidentId)))
      .limit(1);

    const incident = owned[0];
    if (incident === undefined) {
      throw new RangeError(`Incident "${incidentId}" was not found for store "${storeId}"`);
    }

    await tx
      .delete(affectedLines)
      .where(and(eq(affectedLines.storeId, storeId), eq(affectedLines.incidentId, incidentId)));

    if (lines.length === 0) {
      return 0;
    }

    await tx.insert(affectedLines).values(
      lines.map((line) => {
        const charged = createMoney(line.unitPriceCharged.amount, line.unitPriceCharged.currency);
        const intended = createMoney(
          line.intendedUnitPrice.amount,
          line.intendedUnitPrice.currency,
        );
        const owed = createMoney(line.owedToCustomer.amount, line.owedToCustomer.currency);
        const loss = createMoney(line.merchantLoss.amount, line.merchantLoss.currency);

        if (
          charged.currency !== incident.currency ||
          intended.currency !== incident.currency ||
          owed.currency !== incident.currency ||
          loss.currency !== incident.currency
        ) {
          throw new RangeError(
            `Affected line "${line.orderLineId}" currency must match incident currency "${incident.currency}"`,
          );
        }

        assertValidTimestamp(line.placedAtMs, "line.placedAtMs");

        return {
          id: line.id,
          storeId,
          incidentId,
          orderId: line.orderId,
          orderLineId: line.orderLineId,
          variantId: line.variantId,
          placedAt: new Date(line.placedAtMs),
          confidence: line.confidence,
          reasonCode: line.reasonCode,
          reason: line.reason,
          quantity: line.quantity,
          effectiveQuantity: line.effectiveQuantity,
          unitPriceChargedAmount: charged.amount,
          intendedUnitPriceAmount: intended.amount,
          owedAmount: owed.amount,
          merchantLossAmount: loss.amount,
          currency: incident.currency,
          needsReview: line.needsReview,
          evidenceJson: line.evidence,
        };
      }),
    );

    return lines.length;
  });
}

export async function listAffectedLinesForIncident(
  db: MakegoodDb,
  storeId: string,
  incidentId: string,
  options: ListAffectedLinesOptions = {},
): Promise<readonly AffectedLineRow[]> {
  const conditions = [eq(affectedLines.storeId, storeId), eq(affectedLines.incidentId, incidentId)];
  if (options.confidence !== undefined) {
    conditions.push(eq(affectedLines.confidence, options.confidence));
  }
  if (options.orderId !== undefined) {
    conditions.push(eq(affectedLines.orderId, options.orderId));
  }

  return db
    .select()
    .from(affectedLines)
    .where(and(...conditions))
    .orderBy(
      asc(affectedLines.placedAt),
      asc(affectedLines.orderId),
      asc(affectedLines.orderLineId),
    );
}

/**
 * Aggregates stored affected lines for one incident into per-order summaries,
 * keeping confirmed and possible amounts distinct.
 */
export async function listAffectedOrdersForIncident(
  db: MakegoodDb,
  storeId: string,
  incidentId: string,
): Promise<readonly AffectedOrderSummary[]> {
  const rows = await listAffectedLinesForIncident(db, storeId, incidentId);
  const byOrder = new Map<string, AffectedLineRow[]>();

  for (const row of rows) {
    const existing = byOrder.get(row.orderId);
    if (existing !== undefined) {
      existing.push(row);
    } else {
      byOrder.set(row.orderId, [row]);
    }
  }

  const summaries: AffectedOrderSummary[] = [];
  for (const [orderId, orderLines] of byOrder) {
    const first = orderLines[0];
    if (first === undefined) {
      continue;
    }

    let confirmedLineCount = 0;
    let possibleLineCount = 0;
    let confirmedOwedAmount = 0;
    let possibleAdditionalOwedAmount = 0;
    let totalMerchantLossAmount = 0;
    let needsReview = false;

    for (const line of orderLines) {
      if (line.confidence === "confirmed") {
        confirmedLineCount += 1;
        confirmedOwedAmount += line.owedAmount;
      } else {
        possibleLineCount += 1;
        possibleAdditionalOwedAmount += line.owedAmount;
      }
      totalMerchantLossAmount += line.merchantLossAmount;
      if (line.needsReview) {
        needsReview = true;
      }
    }

    summaries.push({
      orderId,
      placedAtMs: first.placedAt.getTime(),
      currency: first.currency,
      highestConfidence: confirmedLineCount > 0 ? "confirmed" : "possible",
      confirmedLineCount,
      possibleLineCount,
      confirmedOwed: createMoney(confirmedOwedAmount, first.currency),
      possibleAdditionalOwed: createMoney(possibleAdditionalOwedAmount, first.currency),
      totalMerchantLoss: createMoney(totalMerchantLossAmount, first.currency),
      needsReview,
      lines: orderLines,
    });
  }

  return summaries.sort((left, right) => {
    if (left.placedAtMs !== right.placedAtMs) {
      return left.placedAtMs - right.placedAtMs;
    }
    return left.orderId < right.orderId ? -1 : left.orderId > right.orderId ? 1 : 0;
  });
}

export async function listAuditEventsForStore(
  db: MakegoodDb,
  storeId: string,
  incidentId?: string,
): Promise<readonly AuditEventRow[]> {
  const conditions = [eq(auditEvents.storeId, storeId)];
  if (incidentId !== undefined) {
    conditions.push(eq(auditEvents.incidentId, incidentId));
  }

  return db
    .select()
    .from(auditEvents)
    .where(and(...conditions))
    .orderBy(asc(auditEvents.createdAt), asc(auditEvents.id));
}
