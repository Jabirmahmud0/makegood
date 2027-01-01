import { createMoney, type Money } from "@makegood/core";
import {
  createIncident,
  createStore,
  getIncidentById,
  recoveryActions,
  recoveryPlans,
} from "@makegood/db";
import { createTestDatabase, type TestDatabase } from "@makegood/db/test-db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  executeRecoveryAction,
  runNextRecoveryJob,
  type ExternalOrderRefund,
  type IssueRefundRequest,
  type IssueRefundResponse,
  type RecoveryStoreGateway,
} from "./recovery-executor.js";
import {
  approveRecoveryPlan,
  computeOrderStateFingerprint,
  createDraftRecoveryPlan,
  getRecoveryPlanById,
  listRecoveryActionsForPlan,
  type OrderStateSnapshot,
} from "./recovery-plans.js";

const T_12_00 = Date.UTC(2026, 11, 30, 12, 0, 0);
const T_16_00 = Date.UTC(2026, 11, 30, 16, 0, 0);
const T_16_10 = Date.UTC(2026, 11, 30, 16, 10, 0);

interface InMemoryStoreHarness {
  readonly gateway: RecoveryStoreGateway;
  readonly prices: Map<string, Money>;
  readonly orders: Map<string, OrderStateSnapshot>;
  readonly refundsByOrder: Map<string, ExternalOrderRefund[]>;
  readonly setPriceCalls: Array<{ variantId: string; newPrice: Money; idempotencyKey: string }>;
  readonly issueRefundCalls: IssueRefundRequest[];
  onBeforeMutation?: (kind: "setVariantPrice" | "issueRefund", targetId: string) => Promise<void>;
}

function createInMemoryStoreHarness(): InMemoryStoreHarness {
  const prices = new Map<string, Money>();
  const orders = new Map<string, OrderStateSnapshot>();
  const refundsByOrder = new Map<string, ExternalOrderRefund[]>();
  const setPriceCalls: Array<{ variantId: string; newPrice: Money; idempotencyKey: string }> = [];
  const issueRefundCalls: IssueRefundRequest[] = [];

  const harness: InMemoryStoreHarness = {
    prices,
    orders,
    refundsByOrder,
    setPriceCalls,
    issueRefundCalls,
    gateway: {
      getVariantPrice(_storeId, variantId) {
        return Promise.resolve(prices.get(variantId) ?? null);
      },
      async setVariantPrice(_storeId, variantId, newPrice, idempotencyKey) {
        if (harness.onBeforeMutation !== undefined) {
          await harness.onBeforeMutation("setVariantPrice", variantId);
        }
        setPriceCalls.push({ variantId, newPrice, idempotencyKey });
        prices.set(variantId, newPrice);
        return { status: "updated" };
      },
      getOrderState(_storeId, orderId) {
        return Promise.resolve(orders.get(orderId) ?? null);
      },
      listOrderRefunds(_storeId, orderId) {
        return Promise.resolve(refundsByOrder.get(orderId) ?? []);
      },
      async issueRefund(request): Promise<IssueRefundResponse> {
        if (harness.onBeforeMutation !== undefined) {
          await harness.onBeforeMutation("issueRefund", request.orderId);
        }
        issueRefundCalls.push(request);
        const existing = refundsByOrder.get(request.orderId) ?? [];
        const duplicate = existing.find((r) => r.idempotencyKey === request.idempotencyKey);
        if (duplicate !== undefined) {
          return { status: "succeeded", refundId: duplicate.refundId };
        }
        const refundId = `ref_${request.orderId}_${String(existing.length + 1)}`;
        existing.push({
          refundId,
          amount: request.amount,
          idempotencyKey: request.idempotencyKey,
        });
        refundsByOrder.set(request.orderId, existing);
        return { status: "succeeded", refundId };
      },
    },
  };

  return harness;
}

function makeOrderSnapshot(
  orderId: string,
  overrides: Partial<OrderStateSnapshot> = {},
): OrderStateSnapshot {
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
    ...overrides,
  };
}

describe("Run recovery actions once", () => {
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

  it("saves intent before calling the external gateway, restores prices first, issues each refund once, and completes the plan", async () => {
    const store = createInMemoryStoreHarness();
    store.prices.set("var_1", createMoney(11_000, "USD"));
    const ord1 = makeOrderSnapshot("ord_1001");
    const ord2 = makeOrderSnapshot("ord_1002");
    store.orders.set("ord_1001", ord1);
    store.orders.set("ord_1002", ord2);

    await createDraftRecoveryPlan(handle.db, "store_1", {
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
          orderStateFingerprint: computeOrderStateFingerprint(ord1),
          needsReview: false,
          reason: "Confirmed overcharge",
        },
        {
          orderId: "ord_1002",
          confidence: "confirmed",
          includeInPlan: true,
          refundAmount: createMoney(2_000, "USD"),
          orderStateFingerprint: computeOrderStateFingerprint(ord2),
          needsReview: false,
          reason: "Confirmed overcharge",
        },
      ],
      nowMs: T_16_00,
    });

    const approved = await approveRecoveryPlan(handle.db, "store_1", "plan_1", {
      approvedBy: "merchant_owner",
      approvedAtMs: T_16_10,
    });

    // Rule 5 proof: assert intentRecordedAt is ALREADY saved in Postgres at the exact moment
    // each external gateway mutation is invoked!
    const intentVerifiedTargets: string[] = [];
    store.onBeforeMutation = async (_kind, targetId) => {
      const rows = await handle.db
        .select()
        .from(recoveryActions)
        .where(and(eq(recoveryActions.storeId, "store_1"), eq(recoveryActions.targetId, targetId)));
      expect(rows[0]?.status).toBe("in_progress");
      expect(rows[0]?.intentRecordedAt).not.toBeNull();
      intentVerifiedTargets.push(targetId);
    };

    // Execute all 3 jobs via the worker queue.
    const r1 = await runNextRecoveryJob(
      handle.db,
      { workerId: "w1", nowMs: T_16_10 },
      store.gateway,
    );
    const r2 = await runNextRecoveryJob(
      handle.db,
      { workerId: "w1", nowMs: T_16_10 + 1 },
      store.gateway,
    );
    const r3 = await runNextRecoveryJob(
      handle.db,
      { workerId: "w1", nowMs: T_16_10 + 2 },
      store.gateway,
    );
    const r4 = await runNextRecoveryJob(
      handle.db,
      { workerId: "w1", nowMs: T_16_10 + 3 },
      store.gateway,
    );

    expect(r1.outcome).toBe("done");
    expect(r2.outcome).toBe("done");
    expect(r3.outcome).toBe("done");
    expect(r4.outcome).toBe("idle");

    // Price restore ran first, then both refunds.
    expect(intentVerifiedTargets[0]).toBe("var_1");
    expect(intentVerifiedTargets.slice(1).sort()).toEqual(["ord_1001", "ord_1002"]);
    expect(store.prices.get("var_1")).toEqual(createMoney(10_000, "USD"));
    expect(store.setPriceCalls).toHaveLength(1);
    expect(store.issueRefundCalls).toHaveLength(2);
    expect(store.refundsByOrder.get("ord_1001")).toHaveLength(1);
    expect(store.refundsByOrder.get("ord_1002")).toHaveLength(1);

    // Plan and incident transitioned cleanly to completed.
    expect((await getRecoveryPlanById(handle.db, "store_1", "plan_1"))?.status).toBe("completed");
    expect((await getIncidentById(handle.db, "store_1", "inc_1"))?.status).toBe("completed");

    // Re-executing every completed action makes ZERO additional external calls!
    for (const action of approved.actions) {
      const replay = await executeRecoveryAction(handle.db, {
        storeId: "store_1",
        actionId: action.id,
        nowMs: T_16_10 + 10_000,
        gateway: store.gateway,
      });
      expect(replay.status).toBe("done");
      expect(replay.calledExternalMutation).toBe(false);
    }
    expect(store.setPriceCalls).toHaveLength(1);
    expect(store.issueRefundCalls).toHaveLength(2);
  });

  it("reconciles an existing store refund after a crash instead of refunding a second time", async () => {
    const store = createInMemoryStoreHarness();
    const ord1 = makeOrderSnapshot("ord_crash");
    store.orders.set("ord_crash", ord1);

    await createDraftRecoveryPlan(handle.db, "store_1", {
      id: "plan_crash",
      incidentId: "inc_1",
      priceRestores: [],
      orderRefunds: [
        {
          orderId: "ord_crash",
          confidence: "confirmed",
          includeInPlan: true,
          refundAmount: createMoney(2_000, "USD"),
          orderStateFingerprint: computeOrderStateFingerprint(ord1),
          needsReview: false,
          reason: "Confirmed overcharge",
        },
      ],
      nowMs: T_16_00,
    });

    const approved = await approveRecoveryPlan(handle.db, "store_1", "plan_crash", {
      approvedBy: "merchant_owner",
      approvedAtMs: T_16_10,
    });
    const refundAction = approved.actions[0];
    if (refundAction === undefined) {
      throw new Error("Expected refund action");
    }

    // Simulate worker 1 saving intent, succeeding at the store, and crashing BEFORE writing "done"!
    await handle.db
      .update(recoveryActions)
      .set({ status: "in_progress", intentRecordedAt: new Date(T_16_10 + 5) })
      .where(eq(recoveryActions.id, refundAction.id));

    store.refundsByOrder.set("ord_crash", [
      {
        refundId: "ref_already_processed",
        amount: createMoney(2_000, "USD"),
        idempotencyKey: refundAction.idempotencyKey,
      },
    ]);

    // Worker 2 retries: must check listOrderRefunds, reconcile to done, and NOT call issueRefund!
    const result = await executeRecoveryAction(handle.db, {
      storeId: "store_1",
      actionId: refundAction.id,
      nowMs: T_16_10 + 30_000,
      gateway: store.gateway,
    });

    expect(result.status).toBe("done");
    expect(result.externalRef).toBe("ref_already_processed");
    expect(result.calledExternalMutation).toBe(false);
    expect(store.issueRefundCalls).toHaveLength(0);
    expect(store.refundsByOrder.get("ord_crash")).toHaveLength(1);
  });

  it("detects price-restore conflicts (FR-18) and post-approval order changes (FR-17) without mutating the store", async () => {
    const store = createInMemoryStoreHarness();
    // Variant 1 was manually changed by someone to $125.00 (not the expected wrong $110.00).
    store.prices.set("var_1", createMoney(12_500, "USD"));
    // Variant 2 is already back at intended $50.00.
    store.prices.set("var_2", createMoney(5_000, "USD"));

    const originalOrd = makeOrderSnapshot("ord_drifted");
    await createDraftRecoveryPlan(handle.db, "store_1", {
      id: "plan_checks",
      incidentId: "inc_1",
      priceRestores: [
        {
          variantId: "var_1",
          expectedWrongPrice: createMoney(11_000, "USD"),
          intendedPrice: createMoney(10_000, "USD"),
        },
        {
          variantId: "var_2",
          expectedWrongPrice: createMoney(5_500, "USD"),
          intendedPrice: createMoney(5_000, "USD"),
        },
      ],
      orderRefunds: [
        {
          orderId: "ord_drifted",
          confidence: "confirmed",
          includeInPlan: true,
          refundAmount: createMoney(2_000, "USD"),
          orderStateFingerprint: computeOrderStateFingerprint(originalOrd),
          needsReview: false,
          reason: "Confirmed overcharge",
        },
      ],
      nowMs: T_16_00,
    });

    await approveRecoveryPlan(handle.db, "store_1", "plan_checks", {
      approvedBy: "merchant_owner",
      approvedAtMs: T_16_10,
    });

    // After approval, a customer returns 1 unit on ord_drifted!
    store.orders.set(
      "ord_drifted",
      makeOrderSnapshot("ord_drifted", {
        maxRefundableAmount: 11_000,
        lines: [
          {
            orderLineId: "ord_drifted_l1",
            variantId: "var_1",
            quantity: 2,
            removedQuantity: 0,
            refundedQuantity: 1,
            earlierLineRefundAmount: 0,
          },
        ],
      }),
    );

    await runNextRecoveryJob(handle.db, { workerId: "w1", nowMs: T_16_10 }, store.gateway);
    await runNextRecoveryJob(handle.db, { workerId: "w1", nowMs: T_16_10 }, store.gateway);
    await runNextRecoveryJob(handle.db, { workerId: "w1", nowMs: T_16_10 + 1 }, store.gateway);

    const actions = await listRecoveryActionsForPlan(handle.db, "store_1", "plan_checks");
    const byTarget = new Map(actions.map((a) => [a.targetId, a]));

    expect(byTarget.get("var_1")?.status).toBe("conflict");
    expect(byTarget.get("var_2")?.status).toBe("done");
    expect(byTarget.get("ord_drifted")?.status).toBe("needs_review");

    // Zero external mutations occurred: $125.00 was NOT overwritten and ord_drifted was NOT refunded.
    expect(store.prices.get("var_1")).toEqual(createMoney(12_500, "USD"));
    expect(store.setPriceCalls).toHaveLength(0);
    expect(store.issueRefundCalls).toHaveLength(0);
  });

  it("refuses to execute any action whose parent plan is not approved (Rule 4)", async () => {
    const store = createInMemoryStoreHarness();

    // Manually insert an unapproved draft plan + action (simulating a rogue caller bypassing approveRecoveryPlan).
    await handle.db.insert(recoveryPlans).values({
      id: "plan_rogue",
      storeId: "store_1",
      incidentId: "inc_1",
      status: "draft",
      currency: "USD",
      totalRefundAmount: 2_000,
      actionCount: 1,
      frozenPlanJson: {},
      approvedBy: null,
      approvedAt: null,
    });
    await handle.db.insert(recoveryActions).values({
      id: "act_rogue",
      storeId: "store_1",
      incidentId: "inc_1",
      planId: "plan_rogue",
      actionType: "refund_order",
      targetId: "ord_rogue",
      idempotencyKey: "makegood:rogue",
      status: "pending",
      amount: 2_000,
      currency: "USD",
      payloadJson: {
        orderId: "ord_rogue",
        refundAmount: createMoney(2_000, "USD"),
        orderStateFingerprint: "abc",
        reason: "Unauthorized",
      },
    });

    await expect(
      executeRecoveryAction(handle.db, {
        storeId: "store_1",
        actionId: "act_rogue",
        nowMs: T_16_10,
        gateway: store.gateway,
      }),
    ).rejects.toThrow(/human approval/i);

    expect(store.issueRefundCalls).toHaveLength(0);
  });
});
