import { createMoney } from "@makegood/core";
import {
  createIncident,
  createStore,
  getIncidentById,
  listAuditEventsForStore,
} from "@makegood/db";
import { createTestDatabase, type TestDatabase } from "@makegood/db/test-db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { claimNextJob } from "./job-queue.js";
import {
  approveRecoveryPlan,
  computeOrderStateFingerprint,
  createDraftRecoveryPlan,
  getRecoveryPlanById,
  listRecoveryActionsForPlan,
  PlanAlreadyFrozenError,
  SecondConfirmationRequiredError,
  updateDraftRecoveryPlan,
  type OrderStateSnapshot,
} from "./recovery-plans.js";

const T_12_00 = Date.UTC(2026, 11, 30, 12, 0, 0);
const T_16_00 = Date.UTC(2026, 11, 30, 16, 0, 0);
const T_16_05 = Date.UTC(2026, 11, 30, 16, 5, 0);
const T_16_10 = Date.UTC(2026, 11, 30, 16, 10, 0);

function makeOrderSnapshot(overrides: Partial<OrderStateSnapshot> = {}): OrderStateSnapshot {
  return {
    orderId: "ord_1001",
    currency: "USD",
    totalPaidAmount: 22_000,
    unallocatedRefundAmount: 0,
    maxRefundableAmount: 22_000,
    lines: [
      {
        orderLineId: "line_1",
        variantId: "var_1",
        quantity: 2,
        removedQuantity: 0,
        refundedQuantity: 0,
        earlierLineRefundAmount: 0,
      },
    ],
    ...overrides,
  };
}

describe("Freeze recovery plans at approval", () => {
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
      settings: {
        planSecondConfirmationLimitAmount: 5_000,
      },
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

  it("drafts and edits a plan without side effects, then freezes actions and jobs atomically at approval", async () => {
    const fp1 = computeOrderStateFingerprint(makeOrderSnapshot({ orderId: "ord_1001" }));
    const fp2 = computeOrderStateFingerprint(makeOrderSnapshot({ orderId: "ord_1002" }));

    const draft = await createDraftRecoveryPlan(handle.db, "store_1", {
      id: "plan_1",
      incidentId: "inc_1",
      priceRestores: [
        {
          variantId: "var_1",
          expectedWrongPrice: createMoney(11_000, "USD"),
          intendedPrice: createMoney(10_000, "USD"),
        },
      ],
      orderRefunds: [
        {
          orderId: "ord_1001",
          confidence: "confirmed",
          includeInPlan: true,
          refundAmount: createMoney(2_000, "USD"),
          orderStateFingerprint: fp1,
          needsReview: false,
          reason: "Confirmed overcharge",
        },
        {
          orderId: "ord_1002",
          confidence: "possible",
          includeInPlan: false,
          refundAmount: createMoney(1_000, "USD"),
          orderStateFingerprint: fp2,
          needsReview: false,
          reason: "Grace period match",
        },
      ],
      nowMs: T_16_00,
    });

    expect(draft.status).toBe("draft");
    expect(draft.totalRefundAmount).toBe(2_000);
    expect(draft.actionCount).toBe(2); // 1 restore + 1 included refund
    expect(draft.approvedBy).toBeNull();
    expect(await listRecoveryActionsForPlan(handle.db, "store_1", "plan_1")).toEqual([]);
    expect(await claimNextJob(handle.db, { workerId: "w1", nowMs: T_16_00 })).toBeUndefined();

    // Merchant opts in the possible order before approving (FR-16).
    const edited = await updateDraftRecoveryPlan(handle.db, "store_1", "plan_1", {
      orderRefunds: [
        {
          orderId: "ord_1001",
          confidence: "confirmed",
          includeInPlan: true,
          refundAmount: createMoney(2_000, "USD"),
          orderStateFingerprint: fp1,
          needsReview: false,
          reason: "Confirmed overcharge",
        },
        {
          orderId: "ord_1002",
          confidence: "possible",
          includeInPlan: true,
          refundAmount: createMoney(1_000, "USD"),
          orderStateFingerprint: fp2,
          needsReview: false,
          reason: "Merchant opted in grace period match",
        },
      ],
      updatedBy: "merchant_owner",
      nowMs: T_16_05,
    });
    expect(edited?.totalRefundAmount).toBe(3_000);
    expect(edited?.actionCount).toBe(3);

    // Merchant approves: freezes the plan, creates 3 actions, and schedules price restore FIRST!
    const approved = await approveRecoveryPlan(handle.db, "store_1", "plan_1", {
      approvedBy: "merchant_owner",
      approvedAtMs: T_16_10,
    });

    expect(approved.plan.status).toBe("approved");
    expect(approved.plan.approvedBy).toBe("merchant_owner");
    expect(approved.actions).toHaveLength(3);
    expect(approved.enqueuedJobIds).toHaveLength(3);

    const incidentAfter = await getIncidentById(handle.db, "store_1", "inc_1");
    expect(incidentAfter?.status).toBe("approved");

    // First job claimed at T_16_10 MUST be the price restore, followed by refunds at T_16_10 + 1!
    const firstJob = await claimNextJob(handle.db, { workerId: "w1", nowMs: T_16_10 });
    expect(firstJob?.payloadJson["actionType"]).toBe("restore_price");
    expect(await claimNextJob(handle.db, { workerId: "w1", nowMs: T_16_10 })).toBeUndefined();

    const secondJob = await claimNextJob(handle.db, { workerId: "w1", nowMs: T_16_10 + 1 });
    const thirdJob = await claimNextJob(handle.db, { workerId: "w1", nowMs: T_16_10 + 1 });
    expect(secondJob?.payloadJson["actionType"]).toBe("refund_order");
    expect(thirdJob?.payloadJson["actionType"]).toBe("refund_order");

    // Frozen plan cannot be edited or approved a second time.
    await expect(
      updateDraftRecoveryPlan(handle.db, "store_1", "plan_1", {
        orderRefunds: [],
        updatedBy: "merchant_owner",
        nowMs: T_16_10 + 5_000,
      }),
    ).rejects.toThrow(PlanAlreadyFrozenError);

    await expect(
      approveRecoveryPlan(handle.db, "store_1", "plan_1", {
        approvedBy: "merchant_owner",
        approvedAtMs: T_16_10 + 5_000,
      }),
    ).rejects.toThrow(PlanAlreadyFrozenError);

    const audit = await listAuditEventsForStore(handle.db, "store_1", "inc_1");
    expect(audit.map((e) => e.eventType)).toContain("recovery_plan.approved");
  });

  it("enforces second human confirmation when total refund exceeds the store payout limit", async () => {
    const fp = computeOrderStateFingerprint(makeOrderSnapshot({ orderId: "ord_big" }));

    await createDraftRecoveryPlan(handle.db, "store_1", {
      id: "plan_big",
      incidentId: "inc_1",
      priceRestores: [],
      orderRefunds: [
        {
          orderId: "ord_big",
          confidence: "confirmed",
          includeInPlan: true,
          refundAmount: createMoney(7_500, "USD"), // exceeds store limit of 5_000
          orderStateFingerprint: fp,
          needsReview: false,
          reason: "Large overcharge",
        },
      ],
      nowMs: T_16_00,
    });

    // Single approval is blocked and leaves the plan in draft with zero actions created.
    await expect(
      approveRecoveryPlan(handle.db, "store_1", "plan_big", {
        approvedBy: "merchant_owner",
        approvedAtMs: T_16_10,
      }),
    ).rejects.toThrow(SecondConfirmationRequiredError);

    expect((await getRecoveryPlanById(handle.db, "store_1", "plan_big"))?.status).toBe("draft");
    expect(await listRecoveryActionsForPlan(handle.db, "store_1", "plan_big")).toEqual([]);

    // With second confirmation, approval succeeds cleanly.
    const approved = await approveRecoveryPlan(handle.db, "store_1", "plan_big", {
      approvedBy: "merchant_owner",
      approvedAtMs: T_16_10,
      secondConfirmationBy: "finance_lead",
      secondConfirmationAtMs: T_16_10,
    });
    expect(approved.plan.status).toBe("approved");
    expect(approved.actions).toHaveLength(1);
  });

  it("detects any change to an order's refundable state via computeOrderStateFingerprint", () => {
    const base = makeOrderSnapshot();
    const fpBase = computeOrderStateFingerprint(base);
    const fpSame = computeOrderStateFingerprint(makeOrderSnapshot());
    expect(fpSame).toBe(fpBase);

    const fpPartialRefund = computeOrderStateFingerprint(
      makeOrderSnapshot({ unallocatedRefundAmount: 500, maxRefundableAmount: 21_500 }),
    );
    const fpRemovedUnit = computeOrderStateFingerprint(
      makeOrderSnapshot({
        lines: [
          {
            orderLineId: "line_1",
            variantId: "var_1",
            quantity: 2,
            removedQuantity: 1,
            refundedQuantity: 0,
            earlierLineRefundAmount: 0,
          },
        ],
      }),
    );

    expect(fpPartialRefund).not.toBe(fpBase);
    expect(fpRemovedUnit).not.toBe(fpBase);
  });

  it("isolates recovery plans across stores", async () => {
    await createStore(handle.db, {
      id: "store_2",
      shopDomain: "store-2.myshopify.com",
      currency: "USD",
      connectedAtMs: T_12_00,
    });

    await createDraftRecoveryPlan(handle.db, "store_1", {
      id: "plan_s1",
      incidentId: "inc_1",
      priceRestores: [],
      orderRefunds: [],
      nowMs: T_16_00,
    });

    expect(await getRecoveryPlanById(handle.db, "store_2", "plan_s1")).toBeUndefined();
    expect(
      await updateDraftRecoveryPlan(handle.db, "store_2", "plan_s1", {
        orderRefunds: [],
        updatedBy: "attacker",
        nowMs: T_16_05,
      }),
    ).toBeUndefined();
    await expect(
      approveRecoveryPlan(handle.db, "store_2", "plan_s1", {
        approvedBy: "attacker",
        approvedAtMs: T_16_10,
      }),
    ).rejects.toThrow(RangeError);
  });
});
