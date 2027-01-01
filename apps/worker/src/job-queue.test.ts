import { createStore } from "@makegood/db";
import { createTestDatabase, type TestDatabase } from "@makegood/db/test-db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  calculateRetryDelayMs,
  claimNextJob,
  completeJob,
  enqueueJob,
  failJob,
  getJobById,
  heartbeatJobLease,
  PermanentJobError,
  runNextJob,
} from "./job-queue.js";

const T_12_00 = Date.UTC(2026, 11, 30, 12, 0, 0);

describe("Postgres job queue with leases and retries", () => {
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
  });

  it("enqueues jobs idempotently per (storeId, dedupeKey) and respects runAfter ordering", async () => {
    const first = await enqueueJob(handle.db, "store_1", {
      id: "job_future",
      jobType: "refund_order",
      dedupeKey: "inc_1:ord_2",
      payload: { orderId: "ord_2" },
      nowMs: T_12_00,
      runAfterMs: T_12_00 + 60_000,
    });
    expect(first).toEqual({ inserted: true, jobId: "job_future" });

    // Duplicate dedupeKey in the same store is safely ignored.
    const dup = await enqueueJob(handle.db, "store_1", {
      id: "job_future_retry",
      jobType: "refund_order",
      dedupeKey: "inc_1:ord_2",
      payload: { orderId: "ord_2" },
      nowMs: T_12_00,
    });
    expect(dup).toEqual({ inserted: false, jobId: "job_future" });

    // Same dedupeKey in a DIFFERENT store is allowed.
    await createStore(handle.db, {
      id: "store_2",
      shopDomain: "store-2.myshopify.com",
      currency: "USD",
      connectedAtMs: T_12_00,
    });
    const otherStore = await enqueueJob(handle.db, "store_2", {
      id: "job_store2",
      jobType: "refund_order",
      dedupeKey: "inc_1:ord_2",
      payload: { orderId: "ord_2" },
      nowMs: T_12_00,
    });
    expect(otherStore).toEqual({ inserted: true, jobId: "job_store2" });

    // Cross-store job ID collision must throw instead of silently no-oping.
    await expect(
      enqueueJob(handle.db, "store_2", {
        id: "job_future",
        jobType: "refund_order",
        payload: {},
        nowMs: T_12_00,
      }),
    ).rejects.toThrow(RangeError);

    // Job scheduled for +60s cannot be claimed at T_12_00 for store_1.
    expect(
      await claimNextJob(handle.db, {
        workerId: "w1",
        storeId: "store_1",
        nowMs: T_12_00,
      }),
    ).toBeUndefined();

    // Once clock reaches runAfter, it is claimed cleanly.
    const claimed = await claimNextJob(handle.db, {
      workerId: "w1",
      storeId: "store_1",
      nowMs: T_12_00 + 60_000,
    });
    expect(claimed?.id).toBe("job_future");
    expect(claimed?.attempts).toBe(1);
    expect(claimed?.status).toBe("leased");
    expect(claimed?.leaseOwner).toBe("w1");
  });

  it("enforces exclusive leases, reclaims expired leases after crashes, and fences stale workers", async () => {
    await enqueueJob(handle.db, "store_1", {
      id: "job_1",
      jobType: "refund_order",
      payload: { orderId: "ord_1" },
      nowMs: T_12_00,
    });

    // Worker 1 claims job_1 with a 30s lease.
    const firstLease = await claimNextJob(handle.db, {
      workerId: "worker_1",
      nowMs: T_12_00,
      leaseDurationMs: 30_000,
    });
    expect(firstLease?.id).toBe("job_1");
    expect(firstLease?.attempts).toBe(1);

    // While lease is active (+15s), worker 2 gets nothing.
    expect(
      await claimNextJob(handle.db, {
        workerId: "worker_2",
        nowMs: T_12_00 + 15_000,
        leaseDurationMs: 30_000,
      }),
    ).toBeUndefined();

    // Worker 1 extends lease at +20s to +50s.
    expect(await heartbeatJobLease(handle.db, "job_1", "worker_1", T_12_00 + 20_000, 30_000)).toBe(
      true,
    );
    expect(
      await claimNextJob(handle.db, {
        workerId: "worker_2",
        nowMs: T_12_00 + 40_000,
        leaseDurationMs: 30_000,
      }),
    ).toBeUndefined();

    // Worker 1 crashes; at +50s its lease expires and worker 2 reclaims job_1!
    const takeover = await claimNextJob(handle.db, {
      workerId: "worker_2",
      nowMs: T_12_00 + 50_000,
      leaseDurationMs: 30_000,
    });
    expect(takeover?.id).toBe("job_1");
    expect(takeover?.leaseOwner).toBe("worker_2");
    expect(takeover?.attempts).toBe(2);

    // Zombie worker_1 wakes up late: its heartbeat, complete, and fail calls MUST all be fenced out.
    expect(await heartbeatJobLease(handle.db, "job_1", "worker_1", T_12_00 + 51_000, 30_000)).toBe(
      false,
    );
    expect(await completeJob(handle.db, "job_1", "worker_1", T_12_00 + 51_000)).toBe(false);
    expect(await failJob(handle.db, "job_1", "worker_1", "stale error", T_12_00 + 51_000)).toEqual({
      updated: false,
      status: null,
      nextRunAfterMs: null,
    });

    // Worker 2 finishes cleanly.
    expect(await completeJob(handle.db, "job_1", "worker_2", T_12_00 + 52_000)).toBe(true);
    const finished = await getJobById(handle.db, "store_1", "job_1");
    expect(finished?.status).toBe("done");
    expect(finished?.leaseOwner).toBeNull();
  });

  it("retries failed jobs with exponential backoff until maxAttempts, then marks them dead", async () => {
    expect(calculateRetryDelayMs(1, 1_000, 60_000)).toBe(1_000);
    expect(calculateRetryDelayMs(2, 1_000, 60_000)).toBe(2_000);
    expect(calculateRetryDelayMs(3, 1_000, 60_000)).toBe(4_000);
    expect(calculateRetryDelayMs(10, 1_000, 60_000)).toBe(60_000);

    await enqueueJob(handle.db, "store_1", {
      id: "job_retry",
      jobType: "refund_order",
      payload: { orderId: "ord_retry" },
      maxAttempts: 3,
      nowMs: T_12_00,
    });

    // Attempt 1 fails -> backoff 1_000ms (runAfter = T_12_00 + 1_000)
    const a1 = await claimNextJob(handle.db, { workerId: "w1", nowMs: T_12_00 });
    expect(a1?.attempts).toBe(1);
    const f1 = await failJob(handle.db, "job_retry", "w1", "503 Service Unavailable", T_12_00, {
      baseDelayMs: 1_000,
    });
    expect(f1).toEqual({ updated: true, status: "failed", nextRunAfterMs: T_12_00 + 1_000 });

    // Too early (+999ms): not eligible yet
    expect(await claimNextJob(handle.db, { workerId: "w1", nowMs: T_12_00 + 999 })).toBeUndefined();

    // Attempt 2 at +1_000ms fails -> backoff 2_000ms (runAfter = T_12_00 + 3_000)
    const a2 = await claimNextJob(handle.db, { workerId: "w1", nowMs: T_12_00 + 1_000 });
    expect(a2?.attempts).toBe(2);
    const f2 = await failJob(handle.db, "job_retry", "w1", "timeout", T_12_00 + 1_000, {
      baseDelayMs: 1_000,
    });
    expect(f2).toEqual({ updated: true, status: "failed", nextRunAfterMs: T_12_00 + 3_000 });

    // Attempt 3 at +3_000ms fails -> reaches maxAttempts (3) -> dead-lettered!
    const a3 = await claimNextJob(handle.db, { workerId: "w1", nowMs: T_12_00 + 3_000 });
    expect(a3?.attempts).toBe(3);
    const f3 = await failJob(handle.db, "job_retry", "w1", "still failing", T_12_00 + 3_000, {
      baseDelayMs: 1_000,
    });
    expect(f3).toEqual({ updated: true, status: "dead", nextRunAfterMs: null });

    // Dead jobs are never claimed again even far in the future.
    expect(
      await claimNextJob(handle.db, { workerId: "w1", nowMs: T_12_00 + 999_999 }),
    ).toBeUndefined();
    const deadRow = await getJobById(handle.db, "store_1", "job_retry");
    expect(deadRow?.status).toBe("dead");
    expect(deadRow?.lastError).toBe("still failing");
  });

  it("executes jobs via runNextJob and dead-letters PermanentJobError immediately", async () => {
    await enqueueJob(handle.db, "store_1", {
      id: "job_ok",
      jobType: "restore_price",
      payload: { variantId: "var_1" },
      nowMs: T_12_00,
    });
    await enqueueJob(handle.db, "store_1", {
      id: "job_perm",
      jobType: "refund_order",
      payload: { orderId: "ord_bad" },
      maxAttempts: 5,
      nowMs: T_12_00 + 1,
    });

    const executed: string[] = [];
    const okRun = await runNextJob(
      handle.db,
      { workerId: "w1", nowMs: T_12_00 + 10, jobTypes: ["restore_price"] },
      (job) => {
        executed.push(job.id);
        return Promise.resolve();
      },
    );
    expect(okRun).toEqual({
      claimed: true,
      jobId: "job_ok",
      outcome: "done",
      errorMessage: null,
    });
    expect(executed).toEqual(["job_ok"]);

    const permRun = await runNextJob(
      handle.db,
      { workerId: "w1", nowMs: T_12_00 + 20, jobTypes: ["refund_order"] },
      () => Promise.reject(new PermanentJobError("Invalid refund currency")),
    );
    expect(permRun).toEqual({
      claimed: true,
      jobId: "job_perm",
      outcome: "dead",
      errorMessage: "Invalid refund currency",
    });

    const idleRun = await runNextJob(handle.db, { workerId: "w1", nowMs: T_12_00 + 30 }, () =>
      Promise.resolve(),
    );
    expect(idleRun).toEqual({ claimed: false, jobId: null, outcome: "idle", errorMessage: null });
  });
});
