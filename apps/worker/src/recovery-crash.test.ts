import { createMoney, type Money } from "@makegood/core";
import { createIncident, createStore, recoveryActions } from "@makegood/db";
import { createTestDatabase, type TestDatabase } from "@makegood/db/test-db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { claimNextJob, completeJob, failJob, PermanentJobError, type JobRow } from "./job-queue.js";
import {
  executeRecoveryAction,
  listActionsNeedingReview,
  resolveActionNeedsReview,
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
  type OrderStateSnapshot,
} from "./recovery-plans.js";

const T_BASE = Date.UTC(2026, 11, 30, 12, 0, 0);
const LEASE_MS = 30_000;

interface SeededRng {
  next(): number;
  int(minInclusive: number, maxInclusive: number): number;
}

/** Deterministic Mulberry32 PRNG so any chaos test failure is 100% reproducible. */
function createRng(seed: number): SeededRng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int(minInclusive: number, maxInclusive: number): number {
      return minInclusive + Math.floor(next() * (maxInclusive - minInclusive + 1));
    },
  };
}

interface RecordedStoreRefund {
  readonly refundId: string;
  readonly orderId: string;
  readonly amount: Money;
  readonly idempotencyKey: string | null;
}

type FaultMode =
  | "none"
  | "timeout_not_applied"
  | "timeout_already_applied"
  | "unknown_not_applied"
  | "unknown_already_applied"
  | "retryable_error";

/**
 * In-memory simulated store implementing `RecoveryStoreGateway`.
 * Tracks every actual refund payout in an append-only ledger so tests can prove
 * zero duplicate payouts even under random crashes, timeouts, and overlapping workers.
 */
class SimulatedCrashStore {
  readonly variantPrices = new Map<string, Money>();
  readonly orders = new Map<string, OrderStateSnapshot>();
  readonly refundsByOrder = new Map<string, RecordedStoreRefund[]>();
  readonly refundsByIdempotencyKey = new Map<string, RecordedStoreRefund>();
  private refundSeq = 0;

  /** When false, simulates a store that does NOT deduplicate repeated issueRefund calls on its own. */
  deduplicateOnGateway = true;
  /** When false, omits idempotencyKey from stored refund records (creates ambiguity on crash). */
  echoIdempotencyKey = true;
  nextIssueRefundFault: FaultMode = "none";
  nextPriceRestoreShouldTimeoutAndApply = false;
  nextPriceRestoreShouldTimeoutWithoutApplying = false;

  issueRefundCalls = 0;
  duplicatePayoutAttempts = 0;

  seedVariant(variantId: string, price: Money): void {
    this.variantPrices.set(variantId, price);
  }

  seedOrder(order: OrderStateSnapshot): void {
    this.orders.set(order.orderId, order);
    this.refundsByOrder.set(order.orderId, []);
  }

  /**
   * Simulates the store receiving and committing a refund (optionally while the worker dies
   * before receiving the HTTP response).
   */
  applyRefundToStore(
    orderId: string,
    amount: Money,
    idempotencyKey: string | null,
  ): RecordedStoreRefund {
    if (this.deduplicateOnGateway && idempotencyKey !== null) {
      const existing = this.refundsByIdempotencyKey.get(idempotencyKey);
      if (existing !== undefined) {
        return existing;
      }
    }

    const list = this.refundsByOrder.get(orderId) ?? [];
    if (list.length > 0) {
      this.duplicatePayoutAttempts += 1;
    }

    this.refundSeq += 1;
    const storedKey = this.echoIdempotencyKey ? idempotencyKey : null;
    const record: RecordedStoreRefund = {
      refundId: `ref_${String(this.refundSeq)}`,
      orderId,
      amount,
      idempotencyKey: storedKey,
    };
    list.push(record);
    this.refundsByOrder.set(orderId, list);
    if (idempotencyKey !== null) {
      this.refundsByIdempotencyKey.set(idempotencyKey, record);
    }

    // Mutate order snapshot just like a real store after a refund lands (changes order fingerprint!).
    const existingOrder = this.orders.get(orderId);
    if (existingOrder !== undefined) {
      this.orders.set(orderId, {
        ...existingOrder,
        maxRefundableAmount: Math.max(0, existingOrder.maxRefundableAmount - amount.amount),
      });
    }

    return record;
  }

  getTotalRefundedForOrder(orderId: string): number {
    const list = this.refundsByOrder.get(orderId) ?? [];
    return list.reduce((sum, r) => sum + r.amount.amount, 0);
  }

  getRefundCountForOrder(orderId: string): number {
    return (this.refundsByOrder.get(orderId) ?? []).length;
  }

  asGateway(): RecoveryStoreGateway {
    return {
      getVariantPrice: (_storeId, variantId) =>
        Promise.resolve(this.variantPrices.get(variantId) ?? null),
      setVariantPrice: (_storeId, variantId, newPrice) => {
        if (this.nextPriceRestoreShouldTimeoutAndApply) {
          this.nextPriceRestoreShouldTimeoutAndApply = false;
          this.variantPrices.set(variantId, newPrice);
          return Promise.reject(new Error("ETIMEDOUT after price update applied"));
        }
        if (this.nextPriceRestoreShouldTimeoutWithoutApplying) {
          this.nextPriceRestoreShouldTimeoutWithoutApplying = false;
          return Promise.reject(new Error("ECONNRESET before price update applied"));
        }
        this.variantPrices.set(variantId, newPrice);
        return Promise.resolve({ status: "updated" });
      },
      getOrderState: (_storeId, orderId) => Promise.resolve(this.orders.get(orderId) ?? null),
      listOrderRefunds: (_storeId, orderId): Promise<readonly ExternalOrderRefund[]> => {
        const list = this.refundsByOrder.get(orderId) ?? [];
        return Promise.resolve(
          list.map((r) => ({
            refundId: r.refundId,
            amount: r.amount,
            idempotencyKey: r.idempotencyKey,
          })),
        );
      },
      issueRefund: (req: IssueRefundRequest): Promise<IssueRefundResponse> => {
        this.issueRefundCalls += 1;
        const fault = this.nextIssueRefundFault;
        this.nextIssueRefundFault = "none";

        switch (fault) {
          case "timeout_not_applied":
            return Promise.reject(new Error("ETIMEDOUT before store received refund"));
          case "timeout_already_applied":
            this.applyRefundToStore(req.orderId, req.amount, req.idempotencyKey);
            return Promise.reject(new Error("ETIMEDOUT after store committed refund"));
          case "unknown_not_applied":
            return Promise.resolve({ status: "unknown", reason: "502 Bad Gateway (not applied)" });
          case "unknown_already_applied":
            this.applyRefundToStore(req.orderId, req.amount, req.idempotencyKey);
            return Promise.resolve({ status: "unknown", reason: "504 Gateway Timeout (applied)" });
          case "retryable_error":
            return Promise.resolve({
              status: "failed",
              retryable: true,
              reason: "429 Too Many Requests",
            });
          case "none": {
            const record = this.applyRefundToStore(req.orderId, req.amount, req.idempotencyKey);
            return Promise.resolve({ status: "succeeded", refundId: record.refundId });
          }
        }
      },
    };
  }
}

function makeOrder(orderId: string, variantId: string, quantity: number): OrderStateSnapshot {
  const paid = quantity * 11_000;
  return {
    orderId,
    currency: "USD",
    totalPaidAmount: paid,
    unallocatedRefundAmount: 0,
    maxRefundableAmount: paid,
    lines: [
      {
        orderLineId: `${orderId}_l1`,
        variantId,
        quantity,
        removedQuantity: 0,
        refundedQuantity: 0,
        earlierLineRefundAmount: 0,
      },
    ],
  };
}

function extractActionId(job: JobRow): string {
  const value = job.payloadJson["actionId"];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Missing actionId on job ${job.id}`);
  }
  return value;
}

describe("Worker crash resilience and 1,000-run fault injection (PRD section 12)", () => {
  let handle: TestDatabase;

  beforeAll(async () => {
    handle = await createTestDatabase();
  });

  afterAll(async () => {
    await handle.close();
  });

  beforeEach(async () => {
    await handle.reset();
  });

  it("never double-refunds across every explicit crash boundary (even on a non-idempotent store)", async () => {
    await createStore(handle.db, {
      id: "store_boundaries",
      shopDomain: "boundaries.myshopify.com",
      currency: "USD",
      connectedAtMs: T_BASE,
    });
    await createIncident(handle.db, "store_boundaries", {
      id: "inc_b",
      status: "confirmed",
      kind: "overcharge",
      title: "Boundary crash test",
      currency: "USD",
      intendedPrices: { var_1: createMoney(10_000, "USD") },
      confirmedBy: "owner",
      confirmedAtMs: T_BASE + 1_000,
    });

    const store = new SimulatedCrashStore();
    // Adversarially turn OFF gateway-level deduplication for single-worker crashes to prove
    // Makegood's own intent + reconciliation prevents duplicate calls on its own.
    store.deduplicateOnGateway = false;
    store.seedVariant("var_1", createMoney(11_000, "USD"));

    const orderIds = [
      "ord_1_crash_after_claim",
      "ord_2_crash_after_intent",
      "ord_3_crash_after_store_keyed",
      "ord_4_crash_after_store_unkeyed",
      "ord_5_crash_after_finalize",
    ];
    for (const orderId of orderIds) {
      store.seedOrder(makeOrder(orderId, "var_1", 2));
    }

    await createDraftRecoveryPlan(handle.db, "store_boundaries", {
      id: "plan_b",
      incidentId: "inc_b",
      priceRestores: [
        {
          variantId: "var_1",
          expectedWrongPrice: createMoney(11_000, "USD"),
          intendedPrice: createMoney(10_000, "USD"),
        },
      ],
      orderRefunds: orderIds.map((orderId) => {
        const snap = store.orders.get(orderId);
        if (snap === undefined) {
          throw new Error(`Missing order ${orderId}`);
        }
        return {
          orderId,
          confidence: "confirmed" as const,
          includeInPlan: true,
          refundAmount: createMoney(2_000, "USD"),
          orderStateFingerprint: computeOrderStateFingerprint(snap),
          needsReview: false,
          reason: "Confirmed overcharge",
        };
      }),
      nowMs: T_BASE + 1_000,
    });

    const approved = await approveRecoveryPlan(handle.db, "store_boundaries", "plan_b", {
      approvedBy: "owner",
      approvedAtMs: T_BASE + 2_000,
    });
    const actionByTarget = new Map(approved.actions.map((a) => [a.targetId, a]));

    let nowMs = T_BASE + 3_000;

    // 0. Price restore finishes cleanly first.
    const priceStep = await runNextRecoveryJob(
      handle.db,
      { workerId: "w_price", nowMs, leaseDurationMs: LEASE_MS },
      store.asGateway(),
    );
    expect(priceStep.outcome).toBe("done");
    expect(store.variantPrices.get("var_1")).toEqual(createMoney(10_000, "USD"));

    // 1. Crash right after claimNextJob (job stays leased until lease expires, then w2 finishes).
    nowMs += 1_000;
    const job1 = await claimNextJob(handle.db, {
      workerId: "w1_crashed",
      nowMs,
      leaseDurationMs: LEASE_MS,
      jobTypes: ["execute_recovery_action"],
    });
    expect(job1).toBeDefined();
    nowMs += LEASE_MS + 1_000;
    const rec1 = await runNextRecoveryJob(
      handle.db,
      { workerId: "w2_takeover", nowMs, leaseDurationMs: LEASE_MS },
      store.asGateway(),
    );
    expect(rec1.outcome).toBe("done");
    expect(store.getRefundCountForOrder("ord_1_crash_after_claim")).toBe(1);

    // 2. Crash right after intent is written in Postgres, BEFORE the store receives the refund.
    nowMs += 1_000;
    const job2 = await claimNextJob(handle.db, {
      workerId: "w1_crashed",
      nowMs,
      leaseDurationMs: LEASE_MS,
      jobTypes: ["execute_recovery_action"],
    });
    if (job2 === undefined) {
      throw new Error("Expected job2");
    }
    const action2Id = extractActionId(job2);
    await handle.db
      .update(recoveryActions)
      .set({ status: "in_progress", intentRecordedAt: new Date(nowMs) })
      .where(eq(recoveryActions.id, action2Id));
    // Worker dies here; lease expires; w2 checks listOrderRefunds (empty) and issues refund once.
    nowMs += LEASE_MS + 1_000;
    const rec2 = await runNextRecoveryJob(
      handle.db,
      { workerId: "w2_takeover", nowMs, leaseDurationMs: LEASE_MS },
      store.asGateway(),
    );
    expect(rec2.outcome).toBe("done");
    expect(store.getRefundCountForOrder("ord_2_crash_after_intent")).toBe(1);

    // 3. Crash AFTER store commits refund WITH idempotencyKey, BEFORE finalizeActionStatus commits.
    nowMs += 1_000;
    const job3 = await claimNextJob(handle.db, {
      workerId: "w1_crashed",
      nowMs,
      leaseDurationMs: LEASE_MS,
      jobTypes: ["execute_recovery_action"],
    });
    if (job3 === undefined) {
      throw new Error("Expected job3");
    }
    const action3 = actionByTarget.get("ord_3_crash_after_store_keyed");
    if (action3 === undefined) {
      throw new Error("Missing action3");
    }
    await handle.db
      .update(recoveryActions)
      .set({ status: "in_progress", intentRecordedAt: new Date(nowMs) })
      .where(eq(recoveryActions.id, action3.id));
    store.applyRefundToStore(
      "ord_3_crash_after_store_keyed",
      createMoney(2_000, "USD"),
      action3.idempotencyKey,
    );
    // Worker dies before DB finalize; lease expires; w2 reconciles via idempotencyKey WITHOUT calling issueRefund.
    const callsBefore3 = store.issueRefundCalls;
    nowMs += LEASE_MS + 1_000;
    const rec3 = await runNextRecoveryJob(
      handle.db,
      { workerId: "w2_takeover", nowMs, leaseDurationMs: LEASE_MS },
      store.asGateway(),
    );
    expect(rec3.outcome).toBe("done");
    expect(store.issueRefundCalls).toBe(callsBefore3);
    expect(store.getRefundCountForOrder("ord_3_crash_after_store_keyed")).toBe(1);

    // 4. Crash AFTER store commits refund WITHOUT idempotencyKey -> next worker must mark needs_review, NEVER double-refund.
    nowMs += 1_000;
    const job4 = await claimNextJob(handle.db, {
      workerId: "w1_crashed",
      nowMs,
      leaseDurationMs: LEASE_MS,
      jobTypes: ["execute_recovery_action"],
    });
    if (job4 === undefined) {
      throw new Error("Expected job4");
    }
    const action4 = actionByTarget.get("ord_4_crash_after_store_unkeyed");
    if (action4 === undefined) {
      throw new Error("Missing action4");
    }
    await handle.db
      .update(recoveryActions)
      .set({ status: "in_progress", intentRecordedAt: new Date(nowMs) })
      .where(eq(recoveryActions.id, action4.id));
    store.echoIdempotencyKey = false;
    store.applyRefundToStore("ord_4_crash_after_store_unkeyed", createMoney(2_000, "USD"), null);
    store.echoIdempotencyKey = true;

    const callsBefore4 = store.issueRefundCalls;
    nowMs += LEASE_MS + 1_000;
    const rec4 = await runNextRecoveryJob(
      handle.db,
      { workerId: "w2_takeover", nowMs, leaseDurationMs: LEASE_MS },
      store.asGateway(),
    );
    expect(rec4.outcome).toBe("done");
    expect(store.issueRefundCalls).toBe(callsBefore4);
    expect(store.getRefundCountForOrder("ord_4_crash_after_store_unkeyed")).toBe(1);
    const reviewItems = await listActionsNeedingReview(handle.db, "store_boundaries", "plan_b");
    expect(reviewItems.map((r) => r.targetId)).toEqual(["ord_4_crash_after_store_unkeyed"]);

    // 5. Crash AFTER finalizeActionStatus commits done, BEFORE completeJob runs.
    nowMs += 1_000;
    const job5 = await claimNextJob(handle.db, {
      workerId: "w1_crashed",
      nowMs,
      leaseDurationMs: LEASE_MS,
      jobTypes: ["execute_recovery_action"],
    });
    if (job5 === undefined) {
      throw new Error("Expected job5");
    }
    const exec5 = await executeRecoveryAction(handle.db, {
      storeId: "store_boundaries",
      actionId: extractActionId(job5),
      nowMs,
      gateway: store.asGateway(),
    });
    expect(exec5.status).toBe("done");
    // Worker dies before completeJob! Lease expires; w2 reclaims job and sees action already done.
    const callsBefore5 = store.issueRefundCalls;
    nowMs += LEASE_MS + 1_000;
    const rec5 = await runNextRecoveryJob(
      handle.db,
      { workerId: "w2_takeover", nowMs, leaseDurationMs: LEASE_MS },
      store.asGateway(),
    );
    expect(rec5.outcome).toBe("done");
    expect(store.issueRefundCalls).toBe(callsBefore5);
    expect(store.getRefundCountForOrder("ord_5_crash_after_finalize")).toBe(1);

    // Zero duplicate refunds across the entire suite.
    expect(store.duplicatePayoutAttempts).toBe(0);
    for (const orderId of orderIds) {
      expect(store.getRefundCountForOrder(orderId)).toBe(1);
      expect(store.getTotalRefundedForOrder(orderId)).toBe(2_000);
    }
  });

  it("prevents a stale slow worker from clobbering a completed action or issuing a duplicate refund", async () => {
    await createStore(handle.db, {
      id: "store_race",
      shopDomain: "race.myshopify.com",
      currency: "USD",
      connectedAtMs: T_BASE,
    });
    await createIncident(handle.db, "store_race", {
      id: "inc_race",
      status: "confirmed",
      kind: "overcharge",
      title: "Lease expiry race",
      currency: "USD",
      intendedPrices: { var_1: createMoney(10_000, "USD") },
      confirmedBy: "owner",
      confirmedAtMs: T_BASE + 1_000,
    });

    const store = new SimulatedCrashStore();
    store.seedOrder(makeOrder("ord_race", "var_1", 2));
    const snap = store.orders.get("ord_race");
    if (snap === undefined) {
      throw new Error("Missing ord_race");
    }

    await createDraftRecoveryPlan(handle.db, "store_race", {
      id: "plan_race",
      incidentId: "inc_race",
      priceRestores: [],
      orderRefunds: [
        {
          orderId: "ord_race",
          confidence: "confirmed",
          includeInPlan: true,
          refundAmount: createMoney(2_000, "USD"),
          orderStateFingerprint: computeOrderStateFingerprint(snap),
          needsReview: false,
          reason: "Confirmed overcharge",
        },
      ],
      nowMs: T_BASE + 1_000,
    });
    const approved = await approveRecoveryPlan(handle.db, "store_race", "plan_race", {
      approvedBy: "owner",
      approvedAtMs: T_BASE + 2_000,
    });
    const action = approved.actions[0];
    if (action === undefined) {
      throw new Error("Missing action");
    }

    // Worker 1 stalls inside issueRefund; meanwhile its lease expires and Worker 2 completes the action.
    let releaseSlowWorker: (() => void) | null = null;
    const slowWorkerEnteredGateway = new Promise<void>((resolve) => {
      const slowGateway: RecoveryStoreGateway = {
        ...store.asGateway(),
        issueRefund: async () => {
          resolve();
          await new Promise<void>((done) => {
            releaseSlowWorker = done;
          });
          // Simulate Worker 1's request timing out after Worker 2 already succeeded.
          return { status: "unknown", reason: "stale socket timeout" };
        },
        listOrderRefunds: () => Promise.reject(new Error("stale worker lost network")),
      };

      void executeRecoveryAction(handle.db, {
        storeId: "store_race",
        actionId: action.id,
        nowMs: T_BASE + 3_000,
        gateway: slowGateway,
      });
    });

    await slowWorkerEnteredGateway;

    // Worker 2 takes over cleanly and finishes the refund + completes the plan.
    const w2Result = await executeRecoveryAction(handle.db, {
      storeId: "store_race",
      actionId: action.id,
      nowMs: T_BASE + 40_000,
      gateway: store.asGateway(),
    });
    expect(w2Result.status).toBe("done");
    expect(store.getRefundCountForOrder("ord_race")).toBe(1);

    // Now release stale Worker 1, whose timeout + failed reconciliation would otherwise overwrite `done`.
    const release = releaseSlowWorker as (() => void) | null;
    if (release !== null) {
      release();
    }
    // Give microtasks/transactions a moment to settle.
    await new Promise<void>((r) => setTimeout(r, 50));

    const persistedRows = await handle.db
      .select()
      .from(recoveryActions)
      .where(and(eq(recoveryActions.storeId, "store_race"), eq(recoveryActions.id, action.id)));
    expect(persistedRows[0]?.status).toBe("done");
    expect((await getRecoveryPlanById(handle.db, "store_race", "plan_race"))?.status).toBe(
      "completed",
    );
    expect(store.getRefundCountForOrder("ord_race")).toBe(1);
    expect(store.duplicatePayoutAttempts).toBe(0);
  });

  it("produces ZERO duplicate refunds across 1,000 randomized runs with crashes at every step", async () => {
    const TOTAL_RUNS = 1_000;
    const RESET_INTERVAL = 100;
    const rng = createRng(20261230);

    let totalDuplicateRefunds = 0;
    let totalOrdersRefunded = 0;
    const faultCounts = {
      crashAfterClaim: 0,
      crashAfterIntentBeforeStore: 0,
      crashAfterStoreKeyedBeforeFinalize: 0,
      crashAfterFinalizeBeforeCompleteJob: 0,
      timeoutNotApplied: 0,
      timeoutAlreadyApplied: 0,
      unknownNotApplied: 0,
      unknownAlreadyApplied: 0,
      retryableError: 0,
      priceTimeoutApplied: 0,
      priceTimeoutNotApplied: 0,
      humanReviewResolved: 0,
      cleanRun: 0,
    };

    for (let run = 0; run < TOTAL_RUNS; run += 1) {
      if (run > 0 && run % RESET_INTERVAL === 0) {
        await handle.reset();
      }

      const storeId = `store_r${String(run)}`;
      const incidentId = `inc_r${String(run)}`;
      const planId = `plan_r${String(run)}`;
      let nowMs = T_BASE + run * 1_000_000;

      await createStore(handle.db, {
        id: storeId,
        shopDomain: `r${String(run)}.myshopify.com`,
        currency: "USD",
        connectedAtMs: nowMs,
      });

      const store = new SimulatedCrashStore();
      const variantId = `var_r${String(run)}`;
      store.seedVariant(variantId, createMoney(11_000, "USD"));

      const orderCount = rng.int(2, 3);
      const expectedRefundByOrder = new Map<string, number>();
      const orderRefundInputs = [];

      for (let idx = 0; idx < orderCount; idx += 1) {
        const orderId = `ord_r${String(run)}_${String(idx)}`;
        const qty = rng.int(1, 3);
        const snap = makeOrder(orderId, variantId, qty);
        store.seedOrder(snap);
        const refundAmount = qty * 1_000;
        expectedRefundByOrder.set(orderId, refundAmount);
        orderRefundInputs.push({
          orderId,
          confidence: "confirmed" as const,
          includeInPlan: true,
          refundAmount: createMoney(refundAmount, "USD"),
          orderStateFingerprint: computeOrderStateFingerprint(snap),
          needsReview: false,
          reason: "Confirmed overcharge",
        });
      }

      await createIncident(handle.db, storeId, {
        id: incidentId,
        status: "confirmed",
        kind: "overcharge",
        title: `Chaos run ${String(run)}`,
        currency: "USD",
        intendedPrices: { [variantId]: createMoney(10_000, "USD") },
        confirmedBy: "owner",
        confirmedAtMs: nowMs + 100,
      });

      await createDraftRecoveryPlan(handle.db, storeId, {
        id: planId,
        incidentId,
        priceRestores: [
          {
            variantId,
            expectedWrongPrice: createMoney(11_000, "USD"),
            intendedPrice: createMoney(10_000, "USD"),
          },
        ],
        orderRefunds: orderRefundInputs,
        nowMs: nowMs + 200,
      });

      const approved = await approveRecoveryPlan(handle.db, storeId, planId, {
        approvedBy: "owner",
        approvedAtMs: nowMs + 300,
      });
      const actionById = new Map(approved.actions.map((a) => [a.id, a]));

      let workerSeq = 0;
      let safetySteps = 0;
      const MAX_STEPS_PER_RUN = 40;

      // Drive the worker loop until the plan completes, injecting random crashes on every tick.
      while (safetySteps < MAX_STEPS_PER_RUN) {
        safetySteps += 1;
        workerSeq += 1;
        nowMs += 2_000;
        // Clear any unconsumed fault flags from a prior reconciled tick so each tick is isolated.
        store.nextIssueRefundFault = "none";
        store.nextPriceRestoreShouldTimeoutAndApply = false;
        store.nextPriceRestoreShouldTimeoutWithoutApplying = false;
        const workerId = `w_${String(run)}_${String(workerSeq)}`;

        const job = await claimNextJob(handle.db, {
          workerId,
          nowMs,
          leaseDurationMs: LEASE_MS,
          storeId,
          jobTypes: ["execute_recovery_action"],
        });

        if (job === undefined) {
          // Check if any action is waiting in `needs_review` and resolve it like a human operator.
          const pendingReview = await listActionsNeedingReview(handle.db, storeId, planId);
          if (pendingReview.length > 0) {
            for (const item of pendingReview) {
              faultCounts.humanReviewResolved += 1;
              nowMs += 1_000;
              const alreadyRefunded =
                item.actionType === "refund_order" &&
                store.getRefundCountForOrder(item.targetId) > 0;
              const alreadyRestored =
                item.actionType === "restore_price" &&
                store.variantPrices.get(item.targetId)?.amount === 10_000;

              if (alreadyRefunded || alreadyRestored) {
                await resolveActionNeedsReview(handle.db, storeId, item.id, {
                  decision: "mark_done",
                  resolvedBy: "owner",
                  resolvedAtMs: nowMs,
                  note: "Verified in store ledger",
                });
              } else {
                await resolveActionNeedsReview(handle.db, storeId, item.id, {
                  decision: "retry",
                  resolvedBy: "owner",
                  resolvedAtMs: nowMs,
                  note: "Verified not applied in store; authorized retry",
                });
              }
            }
            continue;
          }

          // Advance clock to wake up any backoff-delayed failed jobs or expired leases.
          const planNow = await getRecoveryPlanById(handle.db, storeId, planId);
          if (planNow?.status === "completed") {
            break;
          }
          nowMs += LEASE_MS + 60_000;
          const retryClaim = await claimNextJob(handle.db, {
            workerId: `${workerId}_wake`,
            nowMs,
            leaseDurationMs: LEASE_MS,
            storeId,
            jobTypes: ["execute_recovery_action"],
          });
          if (retryClaim === undefined) {
            break;
          }
          // Execute the awakened job cleanly so retries can finish within maxAttempts.
          const wakeActionId = extractActionId(retryClaim);
          await executeRecoveryAction(handle.db, {
            storeId,
            actionId: wakeActionId,
            nowMs,
            gateway: store.asGateway(),
          });
          await completeJob(handle.db, retryClaim.id, `${workerId}_wake`, nowMs);
          continue;
        }

        const actionId = extractActionId(job);
        const actionMeta = actionById.get(actionId);
        if (actionMeta === undefined) {
          throw new Error(`Unknown actionId ${actionId}`);
        }

        // Only inject crashes while attempts remain (< 3) so jobs don't dead-letter every single time;
        // still exercises multiple consecutive crashes on the same action!
        const roll = job.attempts >= 3 ? 0.99 : rng.next();

        if (roll < 0.08) {
          // Crash 1: SIGKILL right after claimNextJob before touching action or store.
          faultCounts.crashAfterClaim += 1;
          nowMs += LEASE_MS + 1_000;
          continue;
        }

        if (actionMeta.actionType === "restore_price") {
          if (roll < 0.16) {
            faultCounts.priceTimeoutApplied += 1;
            store.nextPriceRestoreShouldTimeoutAndApply = true;
          } else if (roll < 0.22) {
            faultCounts.priceTimeoutNotApplied += 1;
            store.nextPriceRestoreShouldTimeoutWithoutApplying = true;
          } else {
            faultCounts.cleanRun += 1;
          }

          await executeRecoveryAction(handle.db, {
            storeId,
            actionId,
            nowMs,
            gateway: store.asGateway(),
          });
          await completeJob(handle.db, job.id, workerId, nowMs);
          continue;
        }

        // Refund action crash matrix
        if (roll < 0.16) {
          // Crash 2: SIGKILL right after intent recorded in Postgres, before calling store.
          faultCounts.crashAfterIntentBeforeStore += 1;
          await handle.db
            .update(recoveryActions)
            .set({ status: "in_progress", intentRecordedAt: new Date(nowMs) })
            .where(
              and(
                eq(recoveryActions.storeId, storeId),
                eq(recoveryActions.id, actionId),
                eq(recoveryActions.status, "pending"),
              ),
            );
          nowMs += LEASE_MS + 1_000;
          continue;
        }

        if (roll < 0.26) {
          // Crash 3: SIGKILL after intent recorded AND store committed refund, before DB finalize.
          faultCounts.crashAfterStoreKeyedBeforeFinalize += 1;
          const currentRows = await handle.db
            .select({ status: recoveryActions.status })
            .from(recoveryActions)
            .where(and(eq(recoveryActions.storeId, storeId), eq(recoveryActions.id, actionId)))
            .limit(1);
          if (currentRows[0]?.status !== "done") {
            await handle.db
              .update(recoveryActions)
              .set({ status: "in_progress", intentRecordedAt: new Date(nowMs) })
              .where(and(eq(recoveryActions.storeId, storeId), eq(recoveryActions.id, actionId)));
            const refundCents = expectedRefundByOrder.get(actionMeta.targetId) ?? 0;
            store.applyRefundToStore(
              actionMeta.targetId,
              createMoney(refundCents, "USD"),
              actionMeta.idempotencyKey,
            );
          }
          nowMs += LEASE_MS + 1_000;
          continue;
        }

        if (roll < 0.34) {
          // Crash 4: SIGKILL right after DB finalize commits `done`, BEFORE completeJob runs.
          faultCounts.crashAfterFinalizeBeforeCompleteJob += 1;
          await executeRecoveryAction(handle.db, {
            storeId,
            actionId,
            nowMs,
            gateway: store.asGateway(),
          });
          // Intentionally skip completeJob so lease expires and another worker reclaims!
          nowMs += LEASE_MS + 1_000;
          continue;
        }

        if (roll < 0.42) {
          faultCounts.timeoutNotApplied += 1;
          store.nextIssueRefundFault = "timeout_not_applied";
        } else if (roll < 0.5) {
          faultCounts.timeoutAlreadyApplied += 1;
          store.nextIssueRefundFault = "timeout_already_applied";
        } else if (roll < 0.56) {
          faultCounts.unknownNotApplied += 1;
          store.nextIssueRefundFault = "unknown_not_applied";
        } else if (roll < 0.62) {
          faultCounts.unknownAlreadyApplied += 1;
          store.nextIssueRefundFault = "unknown_already_applied";
        } else if (roll < 0.7) {
          faultCounts.retryableError += 1;
          store.nextIssueRefundFault = "retryable_error";
        } else {
          faultCounts.cleanRun += 1;
        }

        try {
          await executeRecoveryAction(handle.db, {
            storeId,
            actionId,
            nowMs,
            gateway: store.asGateway(),
          });
          await completeJob(handle.db, job.id, workerId, nowMs);
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          await failJob(handle.db, job.id, workerId, msg, nowMs, {
            permanent: error instanceof PermanentJobError,
            baseDelayMs: 500,
            maxDelayMs: 2_000,
          });
        }
      }

      // Strict per-run invariants:
      totalDuplicateRefunds += store.duplicatePayoutAttempts;
      expect(store.duplicatePayoutAttempts).toBe(0);

      const finalPlan = await getRecoveryPlanById(handle.db, storeId, planId);
      expect(finalPlan?.status).toBe("completed");
      expect(store.variantPrices.get(variantId)).toEqual(createMoney(10_000, "USD"));

      for (const [orderId, expectedAmount] of expectedRefundByOrder.entries()) {
        expect(store.getRefundCountForOrder(orderId)).toBe(1);
        expect(store.getTotalRefundedForOrder(orderId)).toBe(expectedAmount);
        totalOrdersRefunded += 1;
      }
    }

    // Headline PRD section 12 invariant: ZERO duplicate refunds in 1,000 runs with random crashes.
    expect(totalDuplicateRefunds).toBe(0);
    expect(totalOrdersRefunded).toBeGreaterThanOrEqual(2_000);

    // Verify every single crash/fault category actually ran many times across the 1,000 runs.
    expect(faultCounts.crashAfterClaim).toBeGreaterThan(50);
    expect(faultCounts.crashAfterIntentBeforeStore).toBeGreaterThan(50);
    expect(faultCounts.crashAfterStoreKeyedBeforeFinalize).toBeGreaterThan(50);
    expect(faultCounts.crashAfterFinalizeBeforeCompleteJob).toBeGreaterThan(50);
    expect(faultCounts.timeoutNotApplied).toBeGreaterThan(50);
    expect(faultCounts.timeoutAlreadyApplied).toBeGreaterThan(50);
    expect(faultCounts.unknownNotApplied).toBeGreaterThan(50);
    expect(faultCounts.unknownAlreadyApplied).toBeGreaterThan(50);
    expect(faultCounts.retryableError).toBeGreaterThan(50);
    expect(faultCounts.priceTimeoutApplied).toBeGreaterThan(20);
    expect(faultCounts.priceTimeoutNotApplied).toBeGreaterThan(20);
    expect(faultCounts.humanReviewResolved).toBeGreaterThan(100);
  }, 180_000);
});
