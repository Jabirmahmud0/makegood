import { createMoney, isEqualMoney, type Money } from "@makegood/core";
import {
  auditEvents,
  incidents,
  recoveryActions,
  recoveryPlans,
  type MakegoodDb,
  type RecoveryActionStatus,
} from "@makegood/db";
import { and, eq } from "drizzle-orm";
import {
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

function parseRestorePayload(raw: Record<string, unknown>): RestorePricePayload {
  return raw as unknown as RestorePricePayload;
}

function parseRefundPayload(raw: Record<string, unknown>): RefundOrderPayload {
  return raw as unknown as RefundOrderPayload;
}

async function recordIntentTx(
  db: MakegoodDb,
  action: RecoveryActionRow,
  nowMs: number,
): Promise<void> {
  const nowDate = new Date(nowMs);
  await db.transaction(async (tx) => {
    await tx
      .update(recoveryActions)
      .set({
        status: "in_progress",
        intentRecordedAt: action.intentRecordedAt ?? nowDate,
        updatedAt: nowDate,
      })
      .where(and(eq(recoveryActions.storeId, action.storeId), eq(recoveryActions.id, action.id)));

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
  });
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

    await tx.insert(auditEvents).values({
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
    });

    // If every action in the plan has reached a clean terminal state (done/conflict/skipped)
    // with no pending, in_progress, failed, or needs_review actions left, mark plan & incident completed.
    const planActions = await tx
      .select({ status: recoveryActions.status })
      .from(recoveryActions)
      .where(
        and(eq(recoveryActions.storeId, action.storeId), eq(recoveryActions.planId, action.planId)),
      );

    const allCleanlyFinished =
      planActions.length > 0 &&
      planActions.every(
        (row) => row.status === "done" || row.status === "conflict" || row.status === "skipped",
      );

    if (allCleanlyFinished) {
      await tx
        .update(recoveryPlans)
        .set({ status: "completed", updatedAt: nowDate })
        .where(and(eq(recoveryPlans.storeId, action.storeId), eq(recoveryPlans.id, action.planId)));

      await tx
        .update(incidents)
        .set({ status: "completed", updatedAt: nowDate })
        .where(and(eq(incidents.storeId, action.storeId), eq(incidents.id, action.incidentId)));
    }
  });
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
  await recordIntentTx(db, action, nowMs);

  await gateway.setVariantPrice(action.storeId, payload.variantId, intended, action.idempotencyKey);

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
    const existingRefunds = await gateway.listOrderRefunds(action.storeId, payload.orderId);
    const matchingByKey = existingRefunds.find((r) => r.idempotencyKey === action.idempotencyKey);

    if (matchingByKey !== undefined) {
      const message = `Reconciled existing refund "${matchingByKey.refundId}" for order "${payload.orderId}" via idempotency key.`;
      await finalizeActionStatus(db, action, "done", nowMs, {
        externalRef: matchingByKey.refundId,
        auditEventType: "recovery_action.refund_reconciled",
        auditDetails: { refundId: matchingByKey.refundId, idempotencyKey: action.idempotencyKey },
      });
      return {
        actionId: action.id,
        actionType: action.actionType,
        status: "done",
        externalRef: matchingByKey.refundId,
        calledExternalMutation: false,
        message,
      };
    }
  }

  // FR-17: verify the order has not changed since the plan was frozen at approval.
  const liveOrder = await gateway.getOrderState(action.storeId, payload.orderId);
  if (liveOrder === null) {
    const message = `Order "${payload.orderId}" could not be found in store; halted for manual review.`;
    await finalizeActionStatus(db, action, "needs_review", nowMs, {
      lastError: message,
      auditEventType: "recovery_action.needs_review",
      auditDetails: { reason: "order_not_found" },
    });
    return {
      actionId: action.id,
      actionType: action.actionType,
      status: "needs_review",
      externalRef: null,
      calledExternalMutation: false,
      message,
    };
  }

  const liveFingerprint = computeOrderStateFingerprint(liveOrder);
  if (liveFingerprint !== payload.orderStateFingerprint) {
    const message = `Order "${payload.orderId}" changed after plan approval (fingerprint mismatch); halted for manual review.`;
    await finalizeActionStatus(db, action, "needs_review", nowMs, {
      lastError: message,
      auditEventType: "recovery_action.needs_review",
      auditDetails: {
        reason: "order_changed_after_approval",
        expectedFingerprint: payload.orderStateFingerprint,
        liveFingerprint,
      },
    });
    return {
      actionId: action.id,
      actionType: action.actionType,
      status: "needs_review",
      externalRef: null,
      calledExternalMutation: false,
      message,
    };
  }

  // Rule 5: persist intent to the database BEFORE calling the outside refund service.
  await recordIntentTx(db, action, nowMs);

  const response = await gateway.issueRefund({
    storeId: action.storeId,
    orderId: payload.orderId,
    amount: refundAmount,
    idempotencyKey: action.idempotencyKey,
    note: `Makegood incident ${action.incidentId}: ${payload.reason}`,
  });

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
    // Rule 6: never guess and never blindly retry an unknown refund result.
    await finalizeActionStatus(db, action, "needs_review", nowMs, {
      lastError: response.reason,
      auditEventType: "recovery_action.needs_review",
      auditDetails: { reason: "unknown_refund_result", detail: response.reason },
    });
    return {
      actionId: action.id,
      actionType: action.actionType,
      status: "needs_review",
      externalRef: null,
      calledExternalMutation: true,
      message: response.reason,
    };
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
 *   frozen order fingerprints (FR-17), and sends unknown results to `needs_review` (Rule 6).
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
