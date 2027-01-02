import { createMoney } from "@makegood/core";
import {
  createIncident,
  createStore,
  getIncidentById,
  listAuditEventsForStore,
  recoveryActions,
} from "@makegood/db";
import { createTestDatabase, type TestDatabase } from "@makegood/db/test-db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  executeRecoveryAction,
  listActionsNeedingReview,
  resolveActionNeedsReview,
  runNextRecoveryJob,
  type ExternalOrderRefund,
  type IssueRefundResponse,
  type RecoveryStoreGateway,
} from "./recovery-executor.js";
import {
  approveRecoveryPlan,
  computeOrderStateFingerprint,
  createDraftRecoveryPlan,
  getRecoveryPlanById,
  type OrderStateSnapshot,
} from "./recovery-plans.js";

const T_12_00 = Date.UTC(2026, 11, 30, 12, 0, 0);
const T_16_00 = Date.UTC(2026, 11, 30, 16, 0, 0);
const T_16_10 = Date.UTC(2026, 11, 30, 16, 10, 0);

function makeOrder(orderId: string): OrderStateSnapshot {
  return {
    orderId,
    currency: "USD",
    totalPaidAmount: 22_000,
    unallocatedRefundAmount: 0,
    maxRefundableAmount: 22_000,
    lines: [
      {
        orderLineId: `${orderId}_l1`,
        variantId: "var_1",
        quantity: 2,
        removedQuantity: 0,
        refundedQuantity: 0,
        earlierLineRefundAmount: 0,
      },
    ],
  };
}

describe("Send unclear recovery results to review (Rule 6 & PRD 10.4)", () => {
  let handle: TestDatabase;

  beforeAll(async () => {
    handle = await createTestDatabase();
  });

  afterAll(async () => {
    await handle.close();
  });

  beforeEach(async () => {
    await handle.reset();
    await createStore(handle.db, {
      id: "store_1",
      shopDomain: "store-1.myshopify.com",
      currency: "USD",
      connectedAtMs: T_12_00,
    });
    await createIncident(handle.db, "store_1", {
      id: "inc_1",
      status: "confirmed",
      kind: "overcharge",
      title: "+10% overcharge",
      currency: "USD",
      intendedPrices: { var_1: createMoney(10_000, "USD") },
      confirmedBy: "merchant_owner",
      confirmedAtMs: T_16_00,
    });
  });

  async function createApprovedSingleRefundPlan(
    planId: string,
    orderId: string,
    incidentId = "inc_1",
  ): Promise<{ actionId: string; idempotencyKey: string; order: OrderStateSnapshot }> {
    const order = makeOrder(orderId);
    await createDraftRecoveryPlan(handle.db, "store_1", {
      id: planId,
      incidentId,
      priceRestores: [],
      orderRefunds: [
        {
          orderId,
          confidence: "confirmed",
          includeInPlan: true,
          refundAmount: createMoney(2_000, "USD"),
          orderStateFingerprint: computeOrderStateFingerprint(order),
          needsReview: false,
          reason: "Confirmed overcharge",
        },
      ],
      nowMs: T_16_00,
    });

    const approved = await approveRecoveryPlan(handle.db, "store_1", planId, {
      approvedBy: "merchant_owner",
      approvedAtMs: T_16_10,
    });
    const action = approved.actions[0];
    if (action === undefined) {
      throw new Error("Expected refund action");
    }
    return { actionId: action.id, idempotencyKey: action.idempotencyKey, order };
  }

  it("marks needs_review without blindly retrying when issueRefund times out and refund is not visible", async () => {
    const { actionId, order } = await createApprovedSingleRefundPlan("plan_timeout", "ord_timeout");
    let issueCalls = 0;

    const gateway: RecoveryStoreGateway = {
      getVariantPrice: () => Promise.resolve(null),
      setVariantPrice: () => Promise.resolve({ status: "updated" }),
      getOrderState: () => Promise.resolve(order),
      listOrderRefunds: () => Promise.resolve([]),
      issueRefund: () => {
        issueCalls += 1;
        return Promise.reject(new Error("ETIMEDOUT: socket hang up after sending request"));
      },
    };

    const run = await runNextRecoveryJob(
      handle.db,
      { workerId: "w1", nowMs: T_16_10 + 1 },
      gateway,
    );

    // Job finishes cleanly (NOT retried blindly) and action is in needs_review!
    expect(run.outcome).toBe("done");
    expect(issueCalls).toBe(1);

    const reviewQueue = await listActionsNeedingReview(handle.db, "store_1", "plan_timeout");
    expect(reviewQueue).toHaveLength(1);
    expect(reviewQueue[0]?.id).toBe(actionId);
    expect(reviewQueue[0]?.lastError).toContain("ETIMEDOUT");

    // Plan stays executing (not completed) until a human resolves the review item.
    expect((await getRecoveryPlanById(handle.db, "store_1", "plan_timeout"))?.status).toBe(
      "executing",
    );

    // No further jobs are pending or retried.
    const nextRun = await runNextRecoveryJob(
      handle.db,
      { workerId: "w1", nowMs: T_16_10 + 60_000 },
      gateway,
    );
    expect(nextRun.outcome).toBe("idle");
    expect(issueCalls).toBe(1);
  });

  it("reconciles to done immediately when issueRefund times out but the store DID record our idempotency key", async () => {
    const { actionId, idempotencyKey, order } = await createApprovedSingleRefundPlan(
      "plan_timeout_ok",
      "ord_timeout_ok",
    );
    const refunds: ExternalOrderRefund[] = [];

    const gateway: RecoveryStoreGateway = {
      getVariantPrice: () => Promise.resolve(null),
      setVariantPrice: () => Promise.resolve({ status: "updated" }),
      getOrderState: () => Promise.resolve(order),
      listOrderRefunds: () => Promise.resolve(refunds),
      issueRefund: (req) => {
        // Store actually processes the refund, then the HTTP response drops!
        refunds.push({
          refundId: "ref_dropped_resp",
          amount: req.amount,
          idempotencyKey: req.idempotencyKey,
        });
        return Promise.reject(new Error("504 Gateway Timeout"));
      },
    };

    const result = await executeRecoveryAction(handle.db, {
      storeId: "store_1",
      actionId,
      nowMs: T_16_10 + 1,
      gateway,
    });

    expect(result.status).toBe("done");
    expect(result.externalRef).toBe("ref_dropped_resp");
    expect(idempotencyKey).toContain("ord_timeout_ok");
    expect(await listActionsNeedingReview(handle.db, "store_1")).toEqual([]);
    expect((await getRecoveryPlanById(handle.db, "store_1", "plan_timeout_ok"))?.status).toBe(
      "completed",
    );
  });

  it("marks needs_review on ambiguous unkeyed refunds or when checking existing refunds fails", async () => {
    // Subcase 1: prior intent + unkeyed refund of the exact same amount -> cannot tell if ours!
    const { actionId: unkeyedActionId, order: unkeyedOrder } = await createApprovedSingleRefundPlan(
      "plan_unkeyed",
      "ord_unkeyed",
    );
    await handle.db
      .update(recoveryActions)
      .set({ status: "in_progress", intentRecordedAt: new Date(T_16_10 + 1) })
      .where(eq(recoveryActions.id, unkeyedActionId));

    let unkeyedIssueCalls = 0;
    const unkeyedGateway: RecoveryStoreGateway = {
      getVariantPrice: () => Promise.resolve(null),
      setVariantPrice: () => Promise.resolve({ status: "updated" }),
      getOrderState: () => Promise.resolve(unkeyedOrder),
      listOrderRefunds: () =>
        Promise.resolve([
          {
            refundId: "ref_manual_or_ours",
            amount: createMoney(2_000, "USD"),
            idempotencyKey: null,
          },
        ]),
      issueRefund: (): Promise<IssueRefundResponse> => {
        unkeyedIssueCalls += 1;
        return Promise.resolve({ status: "succeeded", refundId: "should_not_run" });
      },
    };

    const unkeyedResult = await executeRecoveryAction(handle.db, {
      storeId: "store_1",
      actionId: unkeyedActionId,
      nowMs: T_16_10 + 5_000,
      gateway: unkeyedGateway,
    });
    expect(unkeyedResult.status).toBe("needs_review");
    expect(unkeyedResult.calledExternalMutation).toBe(false);
    expect(unkeyedIssueCalls).toBe(0);

    // Subcase 2: prior intent + listOrderRefunds fails -> cannot tell, must NOT call issueRefund!
    await createIncident(handle.db, "store_1", {
      id: "inc_2",
      status: "confirmed",
      kind: "overcharge",
      title: "+10% overcharge (second incident)",
      currency: "USD",
      intendedPrices: { var_1: createMoney(10_000, "USD") },
      confirmedBy: "merchant_owner",
      confirmedAtMs: T_16_00,
    });
    const { actionId: checkFailId, order: checkFailOrder } = await createApprovedSingleRefundPlan(
      "plan_check_fail",
      "ord_check_fail",
      "inc_2",
    );
    await handle.db
      .update(recoveryActions)
      .set({ status: "in_progress", intentRecordedAt: new Date(T_16_10 + 1) })
      .where(eq(recoveryActions.id, checkFailId));

    let checkFailIssueCalls = 0;
    const failingCheckGateway: RecoveryStoreGateway = {
      getVariantPrice: () => Promise.resolve(null),
      setVariantPrice: () => Promise.resolve({ status: "updated" }),
      getOrderState: () => Promise.resolve(checkFailOrder),
      listOrderRefunds: () => Promise.reject(new Error("Shopify API 503")),
      issueRefund: (): Promise<IssueRefundResponse> => {
        checkFailIssueCalls += 1;
        return Promise.resolve({ status: "succeeded", refundId: "should_not_run" });
      },
    };

    const checkFailResult = await executeRecoveryAction(handle.db, {
      storeId: "store_1",
      actionId: checkFailId,
      nowMs: T_16_10 + 5_000,
      gateway: failingCheckGateway,
    });
    expect(checkFailResult.status).toBe("needs_review");
    expect(checkFailIssueCalls).toBe(0);
  });

  it("handles unclear setVariantPrice errors by reconciling or sending to review", async () => {
    await createDraftRecoveryPlan(handle.db, "store_1", {
      id: "plan_price_unclear",
      incidentId: "inc_1",
      priceRestores: [
        {
          variantId: "var_1",
          expectedWrongPrice: createMoney(11_000, "USD"),
          intendedPrice: createMoney(10_000, "USD"),
        },
      ],
      orderRefunds: [],
      nowMs: T_16_00,
    });
    const approved = await approveRecoveryPlan(handle.db, "store_1", "plan_price_unclear", {
      approvedBy: "merchant_owner",
      approvedAtMs: T_16_10,
    });
    const restoreAction = approved.actions[0];
    if (restoreAction === undefined) {
      throw new Error("Expected restore action");
    }

    const livePrice = createMoney(11_000, "USD");
    const gateway: RecoveryStoreGateway = {
      getVariantPrice: () => Promise.resolve(livePrice),
      setVariantPrice: () => Promise.reject(new Error("Network reset during price update")),
      getOrderState: () => Promise.resolve(null),
      listOrderRefunds: () => Promise.resolve([]),
      issueRefund: () => Promise.resolve({ status: "unknown", reason: "unused" }),
    };

    const result = await executeRecoveryAction(handle.db, {
      storeId: "store_1",
      actionId: restoreAction.id,
      nowMs: T_16_10 + 1,
      gateway,
    });
    expect(result.status).toBe("needs_review");
    expect(result.message).toContain("Network reset");
  });

  it("allows a human to resolve needs_review actions via mark_done, skip, or retry with audit trail", async () => {
    const { actionId, order } = await createApprovedSingleRefundPlan("plan_resolve", "ord_res");

    // Put action into needs_review via an explicit unknown gateway response.
    const unknownGateway: RecoveryStoreGateway = {
      getVariantPrice: () => Promise.resolve(null),
      setVariantPrice: () => Promise.resolve({ status: "updated" }),
      getOrderState: () => Promise.resolve(order),
      listOrderRefunds: () => Promise.resolve([]),
      issueRefund: () =>
        Promise.resolve({ status: "unknown", reason: "Ambiguous 502 from gateway" }),
    };
    await executeRecoveryAction(handle.db, {
      storeId: "store_1",
      actionId,
      nowMs: T_16_10 + 1,
      gateway: unknownGateway,
    });

    // Human confirms in Shopify no refund happened and authorizes a fresh retry.
    const retried = await resolveActionNeedsReview(handle.db, "store_1", actionId, {
      decision: "retry",
      resolvedBy: "merchant_owner",
      resolvedAtMs: T_16_10 + 10_000,
      note: "Checked Shopify admin; no refund was created.",
    });
    expect(retried.action.status).toBe("pending");
    expect(retried.requeuedJobId).not.toBeNull();

    // Put it back in needs_review, then test mark_done completing the plan and incident!
    await executeRecoveryAction(handle.db, {
      storeId: "store_1",
      actionId,
      nowMs: T_16_10 + 20_000,
      gateway: unknownGateway,
    });

    const resolved = await resolveActionNeedsReview(handle.db, "store_1", actionId, {
      decision: "mark_done",
      externalRef: "shopify_ref_verified_123",
      resolvedBy: "merchant_owner",
      resolvedAtMs: T_16_10 + 30_000,
      note: "Confirmed refund shopify_ref_verified_123 in Shopify admin.",
    });
    expect(resolved.action.status).toBe("done");
    expect(resolved.action.externalRef).toBe("shopify_ref_verified_123");
    expect((await getRecoveryPlanById(handle.db, "store_1", "plan_resolve"))?.status).toBe(
      "completed",
    );
    expect((await getIncidentById(handle.db, "store_1", "inc_1"))?.status).toBe("completed");

    const audit = await listAuditEventsForStore(handle.db, "store_1", "inc_1");
    expect(audit.map((e) => e.eventType)).toContain("recovery_action.review_retry");
    expect(audit.map((e) => e.eventType)).toContain("recovery_action.review_mark_done");
  });
});
