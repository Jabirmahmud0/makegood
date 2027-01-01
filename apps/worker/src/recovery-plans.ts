import { createHash } from "node:crypto";
import { createMoney, type Money } from "@makegood/core";
import {
  auditEvents,
  incidents,
  recoveryActions,
  recoveryPlans,
  stores,
  type AuditActorType,
  type MakegoodDb,
} from "@makegood/db";
import { and, asc, eq } from "drizzle-orm";
import { enqueueJob } from "./job-queue.js";

export type RecoveryPlanRow = typeof recoveryPlans.$inferSelect;
export type RecoveryActionRow = typeof recoveryActions.$inferSelect;

export interface OrderStateSnapshotLine {
  readonly orderLineId: string;
  readonly variantId: string;
  readonly quantity: number;
  readonly removedQuantity: number;
  readonly refundedQuantity: number;
  readonly earlierLineRefundAmount: number;
}

export interface OrderStateSnapshot {
  readonly orderId: string;
  readonly currency: string;
  readonly totalPaidAmount: number;
  readonly unallocatedRefundAmount: number;
  readonly maxRefundableAmount: number;
  readonly lines: readonly OrderStateSnapshotLine[];
}

export interface ProposedPriceRestore {
  readonly variantId: string;
  /** The wrong price expected to still be live when restoring (conflict check, FR-18). */
  readonly expectedWrongPrice: Money;
  readonly intendedPrice: Money;
}

export interface ProposedOrderRefund {
  readonly orderId: string;
  readonly confidence: "confirmed" | "possible";
  readonly includeInPlan: boolean;
  readonly refundAmount: Money;
  /** Frozen SHA-256 fingerprint of the order's refundable state at plan time (FR-17). */
  readonly orderStateFingerprint: string;
  readonly needsReview: boolean;
  readonly reason: string;
}

export interface FrozenRecoveryPlanPayload {
  readonly version: 1;
  readonly currency: string;
  readonly frozenAtMs: number | null;
  readonly approvedBy: string | null;
  readonly secondConfirmationBy: string | null;
  readonly secondConfirmationAtMs: number | null;
  readonly priceRestores: readonly ProposedPriceRestore[];
  readonly orderRefunds: readonly ProposedOrderRefund[];
}

export interface CreateDraftRecoveryPlanInput {
  readonly id: string;
  readonly incidentId: string;
  readonly priceRestores: readonly ProposedPriceRestore[];
  readonly orderRefunds: readonly ProposedOrderRefund[];
  readonly actorType?: AuditActorType;
  readonly actorId?: string;
  readonly nowMs: number;
}

export interface UpdateDraftRecoveryPlanInput {
  readonly priceRestores?: readonly ProposedPriceRestore[];
  readonly orderRefunds?: readonly ProposedOrderRefund[];
  readonly updatedBy: string;
  readonly nowMs: number;
}

export interface ApproveRecoveryPlanInput {
  readonly approvedBy: string;
  readonly approvedAtMs: number;
  readonly secondConfirmationBy?: string;
  readonly secondConfirmationAtMs?: number;
  /** Optional explicit override of the store's second-confirmation payout limit. */
  readonly secondConfirmationLimitAmount?: number;
}

export interface ApproveRecoveryPlanResult {
  readonly plan: RecoveryPlanRow;
  readonly actions: readonly RecoveryActionRow[];
  readonly enqueuedJobIds: readonly string[];
}

export class PlanAlreadyFrozenError extends Error {
  readonly planId: string;
  readonly status: string;

  constructor(planId: string, status: string) {
    super(
      `Recovery plan "${planId}" is already frozen (status: "${status}") and cannot be modified`,
    );
    this.name = "PlanAlreadyFrozenError";
    this.planId = planId;
    this.status = status;
  }
}

export class SecondConfirmationRequiredError extends Error {
  readonly totalRefundAmount: number;
  readonly limitAmount: number;
  readonly currency: string;

  constructor(totalRefundAmount: number, limitAmount: number, currency: string) {
    super(
      `Recovery plan total (${String(totalRefundAmount)} ${currency}) exceeds limit (${String(limitAmount)} ${currency}); second human confirmation is required`,
    );
    this.name = "SecondConfirmationRequiredError";
    this.totalRefundAmount = totalRefundAmount;
    this.limitAmount = limitAmount;
    this.currency = currency;
  }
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

/**
 * Computes a deterministic SHA-256 fingerprint of an order's refundable state so the worker
 * can detect if an order changed after approval (FR-17).
 */
export function computeOrderStateFingerprint(snapshot: OrderStateSnapshot): string {
  const canonicalLines = [...snapshot.lines]
    .sort((a, b) => (a.orderLineId < b.orderLineId ? -1 : a.orderLineId > b.orderLineId ? 1 : 0))
    .map((line) => ({
      orderLineId: line.orderLineId,
      variantId: line.variantId,
      quantity: line.quantity,
      removedQuantity: line.removedQuantity,
      refundedQuantity: line.refundedQuantity,
      earlierLineRefundAmount: line.earlierLineRefundAmount,
    }));

  const canonical = JSON.stringify({
    orderId: snapshot.orderId,
    currency: snapshot.currency,
    totalPaidAmount: snapshot.totalPaidAmount,
    unallocatedRefundAmount: snapshot.unallocatedRefundAmount,
    maxRefundableAmount: snapshot.maxRefundableAmount,
    lines: canonicalLines,
  });

  return createHash("sha256").update(canonical).digest("hex");
}

function validateAndSummarizePlanItems(
  currency: string,
  priceRestores: readonly ProposedPriceRestore[],
  orderRefunds: readonly ProposedOrderRefund[],
): {
  readonly normalizedRestores: readonly ProposedPriceRestore[];
  readonly normalizedRefunds: readonly ProposedOrderRefund[];
  readonly totalRefundAmount: number;
  readonly actionCount: number;
} {
  const seenVariants = new Set<string>();
  const normalizedRestores: ProposedPriceRestore[] = [];

  for (const restore of priceRestores) {
    assertNonEmpty(restore.variantId, "priceRestore.variantId");
    if (seenVariants.has(restore.variantId)) {
      throw new RangeError(`Duplicate priceRestore for variant "${restore.variantId}"`);
    }
    seenVariants.add(restore.variantId);

    const wrong = createMoney(
      restore.expectedWrongPrice.amount,
      restore.expectedWrongPrice.currency,
    );
    const intended = createMoney(restore.intendedPrice.amount, restore.intendedPrice.currency);
    if (wrong.amount < 0 || intended.amount < 0) {
      throw new RangeError(`Prices for variant "${restore.variantId}" cannot be negative`);
    }
    if (wrong.currency !== currency || intended.currency !== currency) {
      throw new RangeError(
        `Price restore currencies for variant "${restore.variantId}" must match "${currency}"`,
      );
    }

    normalizedRestores.push({
      variantId: restore.variantId,
      expectedWrongPrice: wrong,
      intendedPrice: intended,
    });
  }

  const seenOrders = new Set<string>();
  const normalizedRefunds: ProposedOrderRefund[] = [];
  let totalRefundAmount = 0;
  let includedRefundActionCount = 0;

  for (const refund of orderRefunds) {
    assertNonEmpty(refund.orderId, "orderRefund.orderId");
    assertNonEmpty(refund.orderStateFingerprint, "orderRefund.orderStateFingerprint");
    if (seenOrders.has(refund.orderId)) {
      throw new RangeError(`Duplicate orderRefund for order "${refund.orderId}"`);
    }
    seenOrders.add(refund.orderId);

    const amount = createMoney(refund.refundAmount.amount, refund.refundAmount.currency);
    if (amount.amount < 0) {
      throw new RangeError(`Refund amount for order "${refund.orderId}" cannot be negative`);
    }
    if (amount.currency !== currency) {
      throw new RangeError(
        `Refund currency "${amount.currency}" for order "${refund.orderId}" must match "${currency}"`,
      );
    }

    if (refund.includeInPlan && amount.amount > 0) {
      totalRefundAmount += amount.amount;
      includedRefundActionCount += 1;
    }

    normalizedRefunds.push({
      ...refund,
      refundAmount: amount,
    });
  }

  return {
    normalizedRestores,
    normalizedRefunds,
    totalRefundAmount,
    actionCount: normalizedRestores.length + includedRefundActionCount,
  };
}

function parseFrozenPayload(raw: Record<string, unknown>): FrozenRecoveryPlanPayload {
  return raw as unknown as FrozenRecoveryPlanPayload;
}

/**
 * Creates a draft recovery plan (FR-15) without creating any recovery actions or jobs.
 * Safe for both humans and read/draft-only agents (FR-24, FR-25).
 */
export async function createDraftRecoveryPlan(
  db: MakegoodDb,
  storeId: string,
  input: CreateDraftRecoveryPlanInput,
): Promise<RecoveryPlanRow> {
  assertNonEmpty(storeId, "storeId");
  assertNonEmpty(input.id, "input.id");
  assertNonEmpty(input.incidentId, "input.incidentId");
  assertValidTimestamp(input.nowMs, "input.nowMs");

  return db.transaction(async (tx) => {
    const incidentRows = await tx
      .select()
      .from(incidents)
      .where(and(eq(incidents.storeId, storeId), eq(incidents.id, input.incidentId)))
      .limit(1);

    const incident = incidentRows[0];
    if (incident === undefined) {
      throw new RangeError(`Incident "${input.incidentId}" was not found for store "${storeId}"`);
    }
    if (incident.status !== "confirmed") {
      throw new RangeError(
        `Cannot draft a recovery plan while incident "${input.incidentId}" has status "${incident.status}"`,
      );
    }

    const { normalizedRestores, normalizedRefunds, totalRefundAmount, actionCount } =
      validateAndSummarizePlanItems(incident.currency, input.priceRestores, input.orderRefunds);

    const draftPayload: FrozenRecoveryPlanPayload = {
      version: 1,
      currency: incident.currency,
      frozenAtMs: null,
      approvedBy: null,
      secondConfirmationBy: null,
      secondConfirmationAtMs: null,
      priceRestores: normalizedRestores,
      orderRefunds: normalizedRefunds,
    };

    const nowDate = new Date(input.nowMs);
    const inserted = await tx
      .insert(recoveryPlans)
      .values({
        id: input.id,
        storeId,
        incidentId: input.incidentId,
        status: "draft",
        currency: incident.currency,
        totalRefundAmount,
        actionCount,
        frozenPlanJson: draftPayload as unknown as Record<string, unknown>,
        approvedBy: null,
        approvedAt: null,
        createdAt: nowDate,
        updatedAt: nowDate,
      })
      .returning();

    const created = inserted[0];
    if (created === undefined) {
      throw new Error(`Failed to create draft recovery plan "${input.id}"`);
    }

    await tx.insert(auditEvents).values({
      id: `aud:${storeId}:${input.id}:drafted:${String(input.nowMs)}`,
      storeId,
      incidentId: input.incidentId,
      actorType: input.actorType ?? "human",
      actorId: input.actorId ?? "merchant",
      eventType: "recovery_plan.drafted",
      detailsJson: {
        planId: input.id,
        totalRefundAmount,
        actionCount,
      },
    });

    return created;
  });
}

/**
 * Edits a draft recovery plan before approval (FR-16).
 * Throws `PlanAlreadyFrozenError` if the plan has already been approved/frozen.
 */
export async function updateDraftRecoveryPlan(
  db: MakegoodDb,
  storeId: string,
  planId: string,
  input: UpdateDraftRecoveryPlanInput,
): Promise<RecoveryPlanRow | undefined> {
  assertNonEmpty(storeId, "storeId");
  assertNonEmpty(planId, "planId");
  assertNonEmpty(input.updatedBy, "input.updatedBy");
  assertValidTimestamp(input.nowMs, "input.nowMs");

  return db.transaction(async (tx) => {
    const existingRows = await tx
      .select()
      .from(recoveryPlans)
      .where(and(eq(recoveryPlans.storeId, storeId), eq(recoveryPlans.id, planId)))
      .limit(1)
      .for("update");

    const existing = existingRows[0];
    if (existing === undefined) {
      return undefined;
    }

    if (existing.status !== "draft") {
      throw new PlanAlreadyFrozenError(planId, existing.status);
    }

    const currentPayload = parseFrozenPayload(existing.frozenPlanJson);
    const nextRestores = input.priceRestores ?? currentPayload.priceRestores;
    const nextRefunds = input.orderRefunds ?? currentPayload.orderRefunds;

    const { normalizedRestores, normalizedRefunds, totalRefundAmount, actionCount } =
      validateAndSummarizePlanItems(existing.currency, nextRestores, nextRefunds);

    const updatedPayload: FrozenRecoveryPlanPayload = {
      ...currentPayload,
      priceRestores: normalizedRestores,
      orderRefunds: normalizedRefunds,
    };

    const nowDate = new Date(input.nowMs);
    const updatedRows = await tx
      .update(recoveryPlans)
      .set({
        totalRefundAmount,
        actionCount,
        frozenPlanJson: updatedPayload as unknown as Record<string, unknown>,
        updatedAt: nowDate,
      })
      .where(and(eq(recoveryPlans.storeId, storeId), eq(recoveryPlans.id, planId)))
      .returning();

    const updated = updatedRows[0];
    if (updated === undefined) {
      return undefined;
    }

    await tx.insert(auditEvents).values({
      id: `aud:${storeId}:${planId}:updated:${String(input.nowMs)}`,
      storeId,
      incidentId: existing.incidentId,
      actorType: "human",
      actorId: input.updatedBy,
      eventType: "recovery_plan.updated",
      detailsJson: {
        planId,
        totalRefundAmount,
        actionCount,
      },
    });

    return updated;
  });
}

/**
 * Atomically approves and freezes a draft recovery plan (FR-17, Rule 4, PRD 10.4):
 * - Requires a recorded human approver (and second confirmation if above the store's payout limit).
 * - Freezes `frozenPlanJson` so subsequent edits are impossible.
 * - Creates one `recovery_actions` row per variant restore and per included order refund,
 *   each with a deterministic idempotency key.
 * - Enqueues execution jobs with price restores scheduled ahead of refunds.
 */
export async function approveRecoveryPlan(
  db: MakegoodDb,
  storeId: string,
  planId: string,
  input: ApproveRecoveryPlanInput,
): Promise<ApproveRecoveryPlanResult> {
  assertNonEmpty(storeId, "storeId");
  assertNonEmpty(planId, "planId");
  assertNonEmpty(input.approvedBy, "input.approvedBy");
  assertValidTimestamp(input.approvedAtMs, "input.approvedAtMs");

  if (input.secondConfirmationBy !== undefined) {
    assertNonEmpty(input.secondConfirmationBy, "input.secondConfirmationBy");
    if (input.secondConfirmationAtMs === undefined) {
      throw new RangeError(
        "secondConfirmationAtMs is required when secondConfirmationBy is provided",
      );
    }
    assertValidTimestamp(input.secondConfirmationAtMs, "input.secondConfirmationAtMs");
  }

  return db.transaction(async (tx) => {
    const storeRows = await tx.select().from(stores).where(eq(stores.id, storeId)).limit(1);
    const store = storeRows[0];
    if (store === undefined) {
      throw new RangeError(`Store "${storeId}" was not found`);
    }

    const planRows = await tx
      .select()
      .from(recoveryPlans)
      .where(and(eq(recoveryPlans.storeId, storeId), eq(recoveryPlans.id, planId)))
      .limit(1)
      .for("update");

    const plan = planRows[0];
    if (plan === undefined) {
      throw new RangeError(`Recovery plan "${planId}" was not found for store "${storeId}"`);
    }

    if (plan.status !== "draft") {
      throw new PlanAlreadyFrozenError(planId, plan.status);
    }

    const limitAmount =
      input.secondConfirmationLimitAmount ?? store.settingsJson.planSecondConfirmationLimitAmount;
    if (
      limitAmount !== undefined &&
      plan.totalRefundAmount > limitAmount &&
      input.secondConfirmationBy === undefined
    ) {
      throw new SecondConfirmationRequiredError(plan.totalRefundAmount, limitAmount, plan.currency);
    }

    const draftPayload = parseFrozenPayload(plan.frozenPlanJson);
    const frozenPayload: FrozenRecoveryPlanPayload = {
      version: 1,
      currency: plan.currency,
      frozenAtMs: input.approvedAtMs,
      approvedBy: input.approvedBy,
      secondConfirmationBy: input.secondConfirmationBy ?? null,
      secondConfirmationAtMs: input.secondConfirmationAtMs ?? null,
      priceRestores: draftPayload.priceRestores,
      orderRefunds: draftPayload.orderRefunds,
    };

    const approvedDate = new Date(input.approvedAtMs);
    const updatedPlanRows = await tx
      .update(recoveryPlans)
      .set({
        status: "approved",
        approvedBy: input.approvedBy,
        approvedAt: approvedDate,
        frozenPlanJson: frozenPayload as unknown as Record<string, unknown>,
        updatedAt: approvedDate,
      })
      .where(and(eq(recoveryPlans.storeId, storeId), eq(recoveryPlans.id, planId)))
      .returning();

    const approvedPlan = updatedPlanRows[0];
    if (approvedPlan === undefined) {
      throw new Error(`Failed to approve recovery plan "${planId}"`);
    }

    await tx
      .update(incidents)
      .set({
        status: "approved",
        updatedAt: approvedDate,
      })
      .where(and(eq(incidents.storeId, storeId), eq(incidents.id, plan.incidentId)));

    const actionRowsToInsert: Array<typeof recoveryActions.$inferInsert> = [];

    for (const restore of frozenPayload.priceRestores) {
      const idempotencyKey = `makegood:${storeId}:${plan.incidentId}:restore_price:${restore.variantId}`;
      actionRowsToInsert.push({
        id: `act:${planId}:restore:${restore.variantId}`,
        storeId,
        incidentId: plan.incidentId,
        planId,
        actionType: "restore_price",
        targetId: restore.variantId,
        idempotencyKey,
        status: "pending",
        amount: 0,
        currency: plan.currency,
        payloadJson: {
          variantId: restore.variantId,
          expectedWrongPrice: restore.expectedWrongPrice,
          intendedPrice: restore.intendedPrice,
        },
        createdAt: approvedDate,
        updatedAt: approvedDate,
      });
    }

    for (const refund of frozenPayload.orderRefunds) {
      if (!refund.includeInPlan || refund.refundAmount.amount <= 0) {
        continue;
      }
      const idempotencyKey = `makegood:${storeId}:${plan.incidentId}:refund_order:${refund.orderId}`;
      actionRowsToInsert.push({
        id: `act:${planId}:refund:${refund.orderId}`,
        storeId,
        incidentId: plan.incidentId,
        planId,
        actionType: "refund_order",
        targetId: refund.orderId,
        idempotencyKey,
        status: "pending",
        amount: refund.refundAmount.amount,
        currency: plan.currency,
        payloadJson: {
          orderId: refund.orderId,
          confidence: refund.confidence,
          refundAmount: refund.refundAmount,
          orderStateFingerprint: refund.orderStateFingerprint,
          needsReview: refund.needsReview,
          reason: refund.reason,
        },
        createdAt: approvedDate,
        updatedAt: approvedDate,
      });
    }

    const createdActions =
      actionRowsToInsert.length > 0
        ? await tx.insert(recoveryActions).values(actionRowsToInsert).returning()
        : [];

    const enqueuedJobIds: string[] = [];
    for (const action of createdActions) {
      // Schedule price restores at approvedAtMs and refunds 1ms later so price restores
      // are always claimed first (PRD section 7).
      const runAfterMs =
        action.actionType === "restore_price" ? input.approvedAtMs : input.approvedAtMs + 1;

      const enqueued = await enqueueJob(tx, storeId, {
        id: `job:${action.id}`,
        jobType: "execute_recovery_action",
        dedupeKey: action.idempotencyKey,
        payload: {
          actionId: action.id,
          planId,
          incidentId: plan.incidentId,
          actionType: action.actionType,
          targetId: action.targetId,
        },
        runAfterMs,
        nowMs: input.approvedAtMs,
      });
      enqueuedJobIds.push(enqueued.jobId);
    }

    await tx.insert(auditEvents).values({
      id: `aud:${storeId}:${planId}:approved:${String(input.approvedAtMs)}`,
      storeId,
      incidentId: plan.incidentId,
      actorType: "human",
      actorId: input.approvedBy,
      eventType: "recovery_plan.approved",
      detailsJson: {
        planId,
        totalRefundAmount: approvedPlan.totalRefundAmount,
        actionCount: createdActions.length,
        secondConfirmationBy: input.secondConfirmationBy ?? null,
      },
    });

    return {
      plan: approvedPlan,
      actions: createdActions,
      enqueuedJobIds,
    };
  });
}

export async function getRecoveryPlanById(
  db: MakegoodDb,
  storeId: string,
  planId: string,
): Promise<RecoveryPlanRow | undefined> {
  const rows = await db
    .select()
    .from(recoveryPlans)
    .where(and(eq(recoveryPlans.storeId, storeId), eq(recoveryPlans.id, planId)))
    .limit(1);
  return rows[0];
}

export async function listRecoveryActionsForPlan(
  db: MakegoodDb,
  storeId: string,
  planId: string,
): Promise<readonly RecoveryActionRow[]> {
  return db
    .select()
    .from(recoveryActions)
    .where(and(eq(recoveryActions.storeId, storeId), eq(recoveryActions.planId, planId)))
    .orderBy(asc(recoveryActions.actionType), asc(recoveryActions.targetId));
}
