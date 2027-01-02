import { createMoney, isEqualMoney, type Money } from "@makegood/core";
import {
  auditEvents,
  incidents,
  recoveryActions,
  recoveryPlans,
  type MakegoodDb,
  type RecoveryActionStatus,
} from "@makegood/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  enqueueJob,
  PermanentJobError,
  runNextJob,
  type ClaimJobOptions,
  type RetryPolicy,
  type RunNextJobResult,
} from "./job-queue.js";
import {
  computeOrderStateFingerprint,
  type OrderStateSnapshot,
  type RecoveryActionRow,
} from "./recovery-plans.js";

export interface ExternalOrderRefund {
  readonly refundId: string;
  readonly amount: Money;
  readonly idempotencyKey: string | null;
}

export interface IssueRefundRequest {
  readonly storeId: string;
  readonly orderId: string;
  readonly amount: Money;
  readonly idempotencyKey: string;
  readonly note: string;
}

export type IssueRefundResponse =
  | { readonly status: "succeeded"; readonly refundId: string }
  | { readonly status: "failed"; readonly retryable: boolean; readonly reason: string }
  | { readonly status: "unknown"; readonly reason: string };

/**
 * Minimal external store boundary implemented by both test/simulated stores
 * and the Shopify integration (M5).
 */
export interface RecoveryStoreGateway {
  getVariantPrice(storeId: string, variantId: string): Promise<Money | null>;
  setVariantPrice(
    storeId: string,
    variantId: string,
    newPrice: Money,
    idempotencyKey: string,
  ): Promise<{ readonly status: "updated" }>;
  getOrderState(storeId: string, orderId: string): Promise<OrderStateSnapshot | null>;
  listOrderRefunds(storeId: string, orderId: string): Promise<readonly ExternalOrderRefund[]>;
  issueRefund(request: IssueRefundRequest): Promise<IssueRefundResponse>;
}

export interface ExecuteRecoveryActionInput {
  readonly storeId: string;
  readonly actionId: string;
  readonly nowMs: number;
  readonly gateway: RecoveryStoreGateway;
}

export interface ExecuteRecoveryActionResult {
  readonly actionId: string;
  readonly actionType: RecoveryActionRow["actionType"];
  readonly status: RecoveryActionStatus;
  readonly externalRef: string | null;
  readonly calledExternalMutation: boolean;
  readonly message: string;
}

export type ResolveReviewDecision =
  | {
      readonly decision: "mark_done";
      readonly externalRef?: string | null;
      readonly resolvedBy: string;
      readonly resolvedAtMs: number;
      readonly note: string;
    }
  | {
      readonly decision: "skip";
      readonly resolvedBy: string;
      readonly resolvedAtMs: number;
      readonly note: string;
    }
  | {
      readonly decision: "retry";
      readonly resolvedBy: string;
      readonly resolvedAtMs: number;
      readonly note: string;
    };

export interface ResolveReviewResult {
  readonly action: RecoveryActionRow;
  readonly requeuedJobId: string | null;
}

const TERMINAL_ACTION_STATUSES = new Set<RecoveryActionStatus>([
  "done",
  "conflict",
  "skipped",
  "needs_review",
]);

interface RestorePricePayload {
  readonly variantId: string;
  readonly expectedWrongPrice: Money;
  readonly intendedPrice: Money;
}

interface RefundOrderPayload {
  readonly orderId: string;
  readonly refundAmount: Money;
  readonly orderStateFingerprint: string;
  readonly reason: string;
}

type RefundReconciliationOutcome =
  | { readonly state: "confirmed"; readonly refund: ExternalOrderRefund }
  | { readonly state: "ambiguous_unkeyed"; readonly candidates: readonly ExternalOrderRefund[] }
  | { readonly state: "not_found" }
  | { readonly state: "check_failed"; readonly errorMessage: string };

function parseRestorePayload(raw: Record<string, unknown>): RestorePricePayload {
  return raw as unknown as RestorePricePayload;
}

function parseRefundPayload(raw: Record<string, unknown>): RefundOrderPayload {
  return raw as unknown as RefundOrderPayload;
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

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Checks the store's refunds for an order to determine whether our refund already went through.
 * Never guesses: distinguishes exact idempotency-key confirmation, ambiguous unkeyed refunds,
 * clean absence, and check failures.
 */
async function reconcileExistingRefunds(
  gateway: RecoveryStoreGateway,
  storeId: string,
  orderId: string,
  idempotencyKey: string,
  expectedAmount: Money,
): Promise<RefundReconciliationOutcome> {
  let existingRefunds: readonly ExternalOrderRefund[];
  try {
    existingRefunds = await gateway.listOrderRefunds(storeId, orderId);
  } catch (error: unknown) {
    return { state: "check_failed", errorMessage: formatErrorMessage(error) };
  }

  const exactMatch = existingRefunds.find((r) => r.idempotencyKey === idempotencyKey);
  if (exactMatch !== undefined) {
    return { state: "confirmed", refund: exactMatch };
  }

  // If the store contains an unkeyed refund for the same amount and currency, we cannot tell
  // whether it came from an earlier Makegood request or a manual refund — never guess.
  const ambiguousUnkeyed = existingRefunds.filter(
    (r) =>
      r.idempotencyKey === null &&
      r.amount.currency === expectedAmount.currency &&
      isEqualMoney(r.amount, expectedAmount),
  );
  if (ambiguousUnkeyed.length > 0) {
    return { state: "ambiguous_unkeyed", candidates: ambiguousUnkeyed };
  }

  return { state: "not_found" };
}

const CLOSED_TERMINAL_STATUSES = new Set<RecoveryActionStatus>(["done", "conflict", "skipped"]);

async function recordIntentTx(
  db: MakegoodDb,
  action: RecoveryActionRow,
  nowMs: number,
): Promise<
  { readonly recorded: true } | { readonly recorded: false; readonly current: RecoveryActionRow }
> {
  const nowDate = new Date(nowMs);
  return db.transaction(async (tx) => {
    const updated = await tx
      .update(recoveryActions)
      .set({
        status: "in_progress",
        intentRecordedAt: action.intentRecordedAt ?? nowDate,
        updatedAt: nowDate,
      })
      .where(
        and(
          eq(recoveryActions.storeId, action.storeId),
          eq(recoveryActions.id, action.id),
          inArray(recoveryActions.status, ["pending", "in_progress", "failed"]),
        ),
      )
      .returning();

    if (updated.length === 0) {
      const latestRows = await tx
        .select()
        .from(recoveryActions)
        .where(and(eq(recoveryActions.storeId, action.storeId), eq(recoveryActions.id, action.id)))
        .limit(1);
      const current = latestRows[0] ?? action;
      return { recorded: false as const, current };
    }

    await tx
      .update(recoveryPlans)
      .set({ status: "executing", updatedAt: nowDate })
      .where(
        and(
          eq(recoveryPlans.storeId, action.storeId),
          eq(recoveryPlans.id, action.planId),
          eq(recoveryPlans.status, "approved"),
        ),
      );

    await tx
      .update(incidents)
      .set({ status: "recovering", updatedAt: nowDate })
      .where(
        and(
          eq(incidents.storeId, action.storeId),
          eq(incidents.id, action.incidentId),
          eq(incidents.status, "approved"),
        ),
      );

    return { recorded: true as const };
  });
}

async function maybeCompletePlanTx(
  tx: MakegoodDb,
  storeId: string,
  planId: string,
  incidentId: string,
  nowDate: Date,
): Promise<void> {
  const planActions = await tx
    .select({ status: recoveryActions.status })
    .from(recoveryActions)
    .where(and(eq(recoveryActions.storeId, storeId), eq(recoveryActions.planId, planId)));

  const allCleanlyFinished =
    planActions.length > 0 &&
    planActions.every(
      (row) => row.status === "done" || row.status === "conflict" || row.status === "skipped",
    );

  if (allCleanlyFinished) {
    await tx
      .update(recoveryPlans)
      .set({ status: "completed", updatedAt: nowDate })
      .where(and(eq(recoveryPlans.storeId, storeId), eq(recoveryPlans.id, planId)));

    await tx
      .update(incidents)
      .set({ status: "completed", updatedAt: nowDate })
      .where(and(eq(incidents.storeId, storeId), eq(incidents.id, incidentId)));
  }
}

async function finalizeActionStatus(
  db: MakegoodDb,
  action: RecoveryActionRow,
  nextStatus: RecoveryActionStatus,
  nowMs: number,
  options: {
    readonly externalRef?: string | null;
    readonly lastError?: string | null;
    readonly auditEventType: string;
    readonly auditDetails: Record<string, unknown>;
  },
): Promise<void> {
  const nowDate = new Date(nowMs);
  const completedAt = nextStatus === "done" ? nowDate : null;

  await db.transaction(async (tx) => {
    const existingRows = await tx
      .select()
      .from(recoveryActions)
      .where(and(eq(recoveryActions.storeId, action.storeId), eq(recoveryActions.id, action.id)))
      .limit(1)
      .for("update");

    const existing = existingRows[0];
    // Never let a stale worker overwrite a closed terminal outcome (done/conflict/skipped).
    if (existing !== undefined && CLOSED_TERMINAL_STATUSES.has(existing.status)) {
      return;
    }

    await tx
      .update(recoveryActions)
      .set({
        status: nextStatus,
        externalRef: options.externalRef ?? action.externalRef,
        lastError: options.lastError ?? null,
        completedAt,
        updatedAt: nowDate,
      })
      .where(and(eq(recoveryActions.storeId, action.storeId), eq(recoveryActions.id, action.id)));

    await tx
      .insert(auditEvents)
      .values({
        id: `aud:${action.storeId}:${action.id}:${nextStatus}:${String(nowMs)}`,
        storeId: action.storeId,
        incidentId: action.incidentId,
        actorType: "system",
        actorId: "makegood-worker",
        eventType: options.auditEventType,
        detailsJson: {
          actionId: action.id,
          planId: action.planId,
          actionType: action.actionType,
          targetId: action.targetId,
          status: nextStatus,
          ...options.auditDetails,
        },
      })
      .onConflictDoNothing();

    await maybeCompletePlanTx(tx, action.storeId, action.planId, action.incidentId, nowDate);
  });
}

async function sendActionToReview(
  db: MakegoodDb,
  action: RecoveryActionRow,
  nowMs: number,
  reasonCode: string,
  message: string,
  calledExternalMutation: boolean,
  extraDetails: Record<string, unknown> = {},
): Promise<ExecuteRecoveryActionResult> {
  await finalizeActionStatus(db, action, "needs_review", nowMs, {
    lastError: message,
    auditEventType: "recovery_action.needs_review",
    auditDetails: { reason: reasonCode, ...extraDetails },
  });

  return {
    actionId: action.id,
    actionType: action.actionType,
    status: "needs_review",
    externalRef: null,
    calledExternalMutation,
    message,
  };
}

async function executeRestorePriceAction(
  db: MakegoodDb,
  action: RecoveryActionRow,
  nowMs: number,
  gateway: RecoveryStoreGateway,
): Promise<ExecuteRecoveryActionResult> {
  const payload = parseRestorePayload(action.payloadJson);
  const expectedWrong = createMoney(
    payload.expectedWrongPrice.amount,
    payload.expectedWrongPrice.currency,
  );
  const intended = createMoney(payload.intendedPrice.amount, payload.intendedPrice.currency);

  const livePrice = await gateway.getVariantPrice(action.storeId, payload.variantId);
  if (livePrice === null) {
    const message = `Variant "${payload.variantId}" no longer exists in store; cannot restore price.`;
    await finalizeActionStatus(db, action, "conflict", nowMs, {
      lastError: message,
      auditEventType: "recovery_action.price_conflict",
      auditDetails: { reason: "variant_deleted" },
    });
    return {
      actionId: action.id,
      actionType: action.actionType,
      status: "conflict",
      externalRef: null,
      calledExternalMutation: false,
      message,
    };
  }

  // Already at intended price (e.g. merchant fixed it manually or a prior crashed attempt succeeded).
  if (livePrice.currency === intended.currency && isEqualMoney(livePrice, intended)) {
    const message = `Variant "${payload.variantId}" is already at the intended price.`;
    await finalizeActionStatus(db, action, "done", nowMs, {
      auditEventType: "recovery_action.price_already_restored",
      auditDetails: { livePrice },
    });
    return {
      actionId: action.id,
      actionType: action.actionType,
      status: "done",
      externalRef: null,
      calledExternalMutation: false,
      message,
    };
  }

  // FR-18 conflict check: never overwrite a price that someone changed to another value.
  if (livePrice.currency !== expectedWrong.currency || !isEqualMoney(livePrice, expectedWrong)) {
    const message = `Price conflict on variant "${payload.variantId}": live price is ${String(livePrice.amount)} ${livePrice.currency}, expected wrong price ${String(expectedWrong.amount)} ${expectedWrong.currency}.`;
    await finalizeActionStatus(db, action, "conflict", nowMs, {
      lastError: message,
      auditEventType: "recovery_action.price_conflict",
      auditDetails: { livePrice, expectedWrongPrice: expectedWrong },
    });
    return {
      actionId: action.id,
      actionType: action.actionType,
      status: "conflict",
      externalRef: null,
      calledExternalMutation: false,
      message,
    };
  }

  // Rule 5: persist intent BEFORE calling the outside store API.
  const intentResult = await recordIntentTx(db, action, nowMs);
  if (!intentResult.recorded) {
    return {
      actionId: action.id,
      actionType: action.actionType,
      status: intentResult.current.status,
      externalRef: intentResult.current.externalRef,
      calledExternalMutation: false,
      message: `Action "${action.id}" was already moved to "${intentResult.current.status}" by another worker.`,
    };
  }

  try {
    await gateway.setVariantPrice(
      action.storeId,
      payload.variantId,
      intended,
      action.idempotencyKey,
    );
  } catch (error: unknown) {
    // Re-read the live price to check whether the update actually applied before timing out.
    try {
      const afterPrice = await gateway.getVariantPrice(action.storeId, payload.variantId);
      if (
        afterPrice !== null &&
        afterPrice.currency === intended.currency &&
        isEqualMoney(afterPrice, intended)
      ) {
        const message = `Reconciled price restore for variant "${payload.variantId}" after unclear response.`;
        await finalizeActionStatus(db, action, "done", nowMs, {
          auditEventType: "recovery_action.price_reconciled",
          auditDetails: { restoredPrice: intended },
        });
        return {
          actionId: action.id,
          actionType: action.actionType,
          status: "done",
          externalRef: null,
          calledExternalMutation: true,
          message,
        };
      }
    } catch {
      // Fall through to needs_review when verification read also fails.
    }

    return sendActionToReview(
      db,
      action,
      nowMs,
      "unclear_price_restore_result",
      `Price restore for variant "${payload.variantId}" returned an unclear error (${formatErrorMessage(error)}); manual review required.`,
      true,
      { error: formatErrorMessage(error) },
    );
  }

  const message = `Restored variant "${payload.variantId}" to ${String(intended.amount)} ${intended.currency}.`;
  await finalizeActionStatus(db, action, "done", nowMs, {
    auditEventType: "recovery_action.price_restored",
    auditDetails: { restoredPrice: intended },
  });

  return {
    actionId: action.id,
    actionType: action.actionType,
    status: "done",
    externalRef: null,
    calledExternalMutation: true,
    message,
  };
}

async function handleUnclearRefundOutcome(
  db: MakegoodDb,
  action: RecoveryActionRow,
  orderId: string,
  refundAmount: Money,
  nowMs: number,
  gateway: RecoveryStoreGateway,
  initialReason: string,
): Promise<ExecuteRecoveryActionResult> {
  // PRD 10.4 steps 4-5 & Rule 6: check the order's refunds once after an unknown/timed-out call.
  // If confirmed by our idempotency key, mark done; otherwise mark needs_review and never retry blindly.
  const reconciliation = await reconcileExistingRefunds(
    gateway,
    action.storeId,
    orderId,
    action.idempotencyKey,
    refundAmount,
  );

  if (reconciliation.state === "confirmed") {
    const message = `Reconciled refund "${reconciliation.refund.refundId}" for order "${orderId}" after unclear response (${initialReason}).`;
    await finalizeActionStatus(db, action, "done", nowMs, {
      externalRef: reconciliation.refund.refundId,
      auditEventType: "recovery_action.refund_reconciled",
      auditDetails: {
        refundId: reconciliation.refund.refundId,
        idempotencyKey: action.idempotencyKey,
        initialReason,
      },
    });
    return {
      actionId: action.id,
      actionType: action.actionType,
      status: "done",
      externalRef: reconciliation.refund.refundId,
      calledExternalMutation: true,
      message,
    };
  }

  if (reconciliation.state === "ambiguous_unkeyed") {
    return sendActionToReview(
      db,
      action,
      nowMs,
      "ambiguous_unkeyed_refund",
      `Unclear refund result (${initialReason}) and found ${String(reconciliation.candidates.length)} unkeyed refund(s) matching ${String(refundAmount.amount)} ${refundAmount.currency} on order "${orderId}"; manual review required.`,
      true,
      {
        initialReason,
        candidateRefundIds: reconciliation.candidates.map((c) => c.refundId),
      },
    );
  }

  if (reconciliation.state === "check_failed") {
    return sendActionToReview(
      db,
      action,
      nowMs,
      "reconciliation_failed",
      `Unclear refund result (${initialReason}) and failed to check existing refunds on order "${orderId}" (${reconciliation.errorMessage}); manual review required.`,
      true,
      { initialReason, reconciliationError: reconciliation.errorMessage },
    );
  }

  return sendActionToReview(
    db,
    action,
    nowMs,
    "unknown_refund_result",
    `Refund result for order "${orderId}" is unknown (${initialReason}) and could not be confirmed on the store; marked needs_review instead of blindly retrying.`,
    true,
    { initialReason },
  );
}

async function executeRefundOrderAction(
  db: MakegoodDb,
  action: RecoveryActionRow,
  nowMs: number,
  gateway: RecoveryStoreGateway,
): Promise<ExecuteRecoveryActionResult> {
  const payload = parseRefundPayload(action.payloadJson);
  const refundAmount = createMoney(payload.refundAmount.amount, payload.refundAmount.currency);

  // PRD 10.4 step 4: if intent was already recorded on an earlier attempt (e.g. crash/timeout),
  // check the store's refunds BEFORE calling issueRefund again.
  if (action.intentRecordedAt !== null) {
    const reconciliation = await reconcileExistingRefunds(
      gateway,
      action.storeId,
      payload.orderId,
      action.idempotencyKey,
      refundAmount,
    );

    if (reconciliation.state === "confirmed") {
      const message = `Reconciled existing refund "${reconciliation.refund.refundId}" for order "${payload.orderId}" via idempotency key.`;
      await finalizeActionStatus(db, action, "done", nowMs, {
        externalRef: reconciliation.refund.refundId,
        auditEventType: "recovery_action.refund_reconciled",
        auditDetails: {
          refundId: reconciliation.refund.refundId,
          idempotencyKey: action.idempotencyKey,
        },
      });
      return {
        actionId: action.id,
        actionType: action.actionType,
        status: "done",
        externalRef: reconciliation.refund.refundId,
        calledExternalMutation: false,
        message,
      };
    }

    if (reconciliation.state === "ambiguous_unkeyed") {
      return sendActionToReview(
        db,
        action,
        nowMs,
        "ambiguous_unkeyed_refund",
        `Prior intent existed for order "${payload.orderId}" and ${String(reconciliation.candidates.length)} unkeyed refund(s) match ${String(refundAmount.amount)} ${refundAmount.currency}; manual review required.`,
        false,
        { candidateRefundIds: reconciliation.candidates.map((c) => c.refundId) },
      );
    }

    if (reconciliation.state === "check_failed") {
      return sendActionToReview(
        db,
        action,
        nowMs,
        "reconciliation_failed",
        `Prior intent existed for order "${payload.orderId}" but checking existing refunds failed (${reconciliation.errorMessage}); manual review required.`,
        false,
        { reconciliationError: reconciliation.errorMessage },
      );
    }
  }

  // FR-17: verify the order has not changed since the plan was frozen at approval.
  const liveOrder = await gateway.getOrderState(action.storeId, payload.orderId);
  if (liveOrder === null) {
    return sendActionToReview(
      db,
      action,
      nowMs,
      "order_not_found",
      `Order "${payload.orderId}" could not be found in store; halted for manual review.`,
      false,
    );
  }

  const liveFingerprint = computeOrderStateFingerprint(liveOrder);
  if (liveFingerprint !== payload.orderStateFingerprint) {
    return sendActionToReview(
      db,
      action,
      nowMs,
      "order_changed_after_approval",
      `Order "${payload.orderId}" changed after plan approval (fingerprint mismatch); halted for manual review.`,
      false,
      {
        expectedFingerprint: payload.orderStateFingerprint,
        liveFingerprint,
      },
    );
  }

  // Rule 5: persist intent to the database BEFORE calling the outside refund service.
  const intentResult = await recordIntentTx(db, action, nowMs);
  if (!intentResult.recorded) {
    return {
      actionId: action.id,
      actionType: action.actionType,
      status: intentResult.current.status,
      externalRef: intentResult.current.externalRef,
      calledExternalMutation: false,
      message: `Action "${action.id}" was already moved to "${intentResult.current.status}" by another worker.`,
    };
  }

  let response: IssueRefundResponse;
  try {
    response = await gateway.issueRefund({
      storeId: action.storeId,
      orderId: payload.orderId,
      amount: refundAmount,
      idempotencyKey: action.idempotencyKey,
      note: `Makegood incident ${action.incidentId}: ${payload.reason}`,
    });
  } catch (error: unknown) {
    // Transport error / timeout during issueRefund leaves the outcome unknown (Rule 6).
    return handleUnclearRefundOutcome(
      db,
      action,
      payload.orderId,
      refundAmount,
      nowMs,
      gateway,
      formatErrorMessage(error),
    );
  }

  if (response.status === "succeeded") {
    const message = `Issued refund "${response.refundId}" (${String(refundAmount.amount)} ${refundAmount.currency}) for order "${payload.orderId}".`;
    await finalizeActionStatus(db, action, "done", nowMs, {
      externalRef: response.refundId,
      auditEventType: "recovery_action.refund_completed",
      auditDetails: { refundId: response.refundId, amount: refundAmount },
    });
    return {
      actionId: action.id,
      actionType: action.actionType,
      status: "done",
      externalRef: response.refundId,
      calledExternalMutation: true,
      message,
    };
  }

  if (response.status === "unknown") {
    return handleUnclearRefundOutcome(
      db,
      action,
      payload.orderId,
      refundAmount,
      nowMs,
      gateway,
      response.reason,
    );
  }

  // Explicit failure from the gateway: mark failed (retryable throws so job queue backs off; non-retryable dead-letters).
  await finalizeActionStatus(db, action, "failed", nowMs, {
    lastError: response.reason,
    auditEventType: "recovery_action.refund_failed",
    auditDetails: { retryable: response.retryable, reason: response.reason },
  });

  if (!response.retryable) {
    throw new PermanentJobError(response.reason);
  }
  throw new Error(response.reason);
}

/**
 * Executes a single approved `recovery_actions` row at most once:
 * - Enforces recorded human approval on the parent recovery plan (Rule 4).
 * - Saves intent before calling the external gateway (Rule 5).
 * - Reconciles prior intent before retrying, checks price conflicts (FR-18) and
 *   frozen order fingerprints (FR-17), and sends unclear results to `needs_review` (Rule 6).
 */
export async function executeRecoveryAction(
  db: MakegoodDb,
  input: ExecuteRecoveryActionInput,
): Promise<ExecuteRecoveryActionResult> {
  const actionRows = await db
    .select()
    .from(recoveryActions)
    .where(and(eq(recoveryActions.storeId, input.storeId), eq(recoveryActions.id, input.actionId)))
    .limit(1);

  const action = actionRows[0];
  if (action === undefined) {
    throw new PermanentJobError(
      `Recovery action "${input.actionId}" was not found for store "${input.storeId}"`,
    );
  }

  // Rule 4: never execute without a recorded human approval on the parent plan.
  const planRows = await db
    .select()
    .from(recoveryPlans)
    .where(and(eq(recoveryPlans.storeId, input.storeId), eq(recoveryPlans.id, action.planId)))
    .limit(1);

  const plan = planRows[0];
  if (
    plan === undefined ||
    plan.approvedBy === null ||
    plan.approvedAt === null ||
    (plan.status !== "approved" && plan.status !== "executing" && plan.status !== "completed")
  ) {
    throw new PermanentJobError(
      `Refusing to execute action "${action.id}": parent recovery plan "${action.planId}" does not have a recorded human approval`,
    );
  }

  // Already terminal: never execute a second time.
  if (TERMINAL_ACTION_STATUSES.has(action.status)) {
    return {
      actionId: action.id,
      actionType: action.actionType,
      status: action.status,
      externalRef: action.externalRef,
      calledExternalMutation: false,
      message: `Action "${action.id}" is already in terminal status "${action.status}".`,
    };
  }

  if (action.actionType === "restore_price") {
    return executeRestorePriceAction(db, action, input.nowMs, input.gateway);
  }

  return executeRefundOrderAction(db, action, input.nowMs, input.gateway);
}

/**
 * Lists all recovery actions currently awaiting manual review for one store
 * (optionally narrowed to a single plan).
 */
export async function listActionsNeedingReview(
  db: MakegoodDb,
  storeId: string,
  planId?: string,
): Promise<readonly RecoveryActionRow[]> {
  const conditions = [
    eq(recoveryActions.storeId, storeId),
    eq(recoveryActions.status, "needs_review"),
  ];
  if (planId !== undefined) {
    conditions.push(eq(recoveryActions.planId, planId));
  }

  return db
    .select()
    .from(recoveryActions)
    .where(and(...conditions))
    .orderBy(asc(recoveryActions.updatedAt), asc(recoveryActions.id));
}

/**
 * Lets a human operator explicitly resolve an action in `needs_review` status
 * by marking it done, skipping it, or authorizing a fresh retry job.
 */
export async function resolveActionNeedsReview(
  db: MakegoodDb,
  storeId: string,
  actionId: string,
  resolution: ResolveReviewDecision,
): Promise<ResolveReviewResult> {
  assertNonEmpty(storeId, "storeId");
  assertNonEmpty(actionId, "actionId");
  assertNonEmpty(resolution.resolvedBy, "resolution.resolvedBy");
  assertNonEmpty(resolution.note, "resolution.note");
  assertValidTimestamp(resolution.resolvedAtMs, "resolution.resolvedAtMs");

  return db.transaction(async (tx) => {
    const existingRows = await tx
      .select()
      .from(recoveryActions)
      .where(and(eq(recoveryActions.storeId, storeId), eq(recoveryActions.id, actionId)))
      .limit(1)
      .for("update");

    const existing = existingRows[0];
    if (existing === undefined) {
      throw new RangeError(`Recovery action "${actionId}" was not found for store "${storeId}"`);
    }
    if (existing.status !== "needs_review") {
      throw new RangeError(
        `Recovery action "${actionId}" has status "${existing.status}", not "needs_review"`,
      );
    }

    const nowDate = new Date(resolution.resolvedAtMs);
    const nextStatus: RecoveryActionStatus =
      resolution.decision === "mark_done"
        ? "done"
        : resolution.decision === "skip"
          ? "skipped"
          : "pending";

    const updatedRows = await tx
      .update(recoveryActions)
      .set({
        status: nextStatus,
        externalRef:
          resolution.decision === "mark_done"
            ? (resolution.externalRef ?? existing.externalRef)
            : existing.externalRef,
        lastError: resolution.decision === "retry" ? null : existing.lastError,
        completedAt: nextStatus === "done" ? nowDate : null,
        updatedAt: nowDate,
      })
      .where(and(eq(recoveryActions.storeId, storeId), eq(recoveryActions.id, actionId)))
      .returning();

    const updated = updatedRows[0];
    if (updated === undefined) {
      throw new Error(`Failed to update reviewed action "${actionId}"`);
    }

    let requeuedJobId: string | null = null;
    if (resolution.decision === "retry") {
      const enqueued = await enqueueJob(tx, storeId, {
        id: `job:${actionId}:retry:${String(resolution.resolvedAtMs)}`,
        jobType: "execute_recovery_action",
        dedupeKey: `${existing.idempotencyKey}:retry:${String(resolution.resolvedAtMs)}`,
        payload: {
          actionId: existing.id,
          planId: existing.planId,
          incidentId: existing.incidentId,
          actionType: existing.actionType,
          targetId: existing.targetId,
        },
        nowMs: resolution.resolvedAtMs,
      });
      requeuedJobId = enqueued.jobId;
    } else {
      await maybeCompletePlanTx(tx, storeId, existing.planId, existing.incidentId, nowDate);
    }

    await tx.insert(auditEvents).values({
      id: `aud:${storeId}:${actionId}:reviewed:${String(resolution.resolvedAtMs)}`,
      storeId,
      incidentId: existing.incidentId,
      actorType: "human",
      actorId: resolution.resolvedBy,
      eventType: `recovery_action.review_${resolution.decision}`,
      detailsJson: {
        actionId,
        planId: existing.planId,
        decision: resolution.decision,
        note: resolution.note,
        ...(resolution.decision === "mark_done" && resolution.externalRef !== undefined
          ? { externalRef: resolution.externalRef }
          : {}),
        ...(requeuedJobId !== null ? { requeuedJobId } : {}),
      },
    });

    return { action: updated, requeuedJobId };
  });
}

/**
 * Claims and executes the next queued `execute_recovery_action` job using `executeRecoveryAction`.
 */
export async function runNextRecoveryJob(
  db: MakegoodDb,
  options: Omit<ClaimJobOptions, "jobTypes">,
  gateway: RecoveryStoreGateway,
  retryPolicy: RetryPolicy = {},
): Promise<RunNextJobResult> {
  return runNextJob(
    db,
    { ...options, jobTypes: ["execute_recovery_action"] },
    async (job) => {
      const actionId = job.payloadJson["actionId"];
      if (typeof actionId !== "string" || actionId.trim().length === 0) {
        throw new PermanentJobError(`Job "${job.id}" is missing payload.actionId`);
      }
      await executeRecoveryAction(db, {
        storeId: job.storeId,
        actionId,
        nowMs: options.nowMs,
        gateway,
      });
    },
    retryPolicy,
  );
}
