import { sql } from "drizzle-orm";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "./client.js";
import {
  affectedLines,
  auditEvents,
  changes,
  incidents,
  jobs,
  priceIntervals,
  recoveryActions,
  recoveryPlans,
  stores,
} from "./schema.js";
import { createTestDatabase, type TestDatabase } from "./test-db.js";

const EXPECTED_TABLES = [
  "affected_lines",
  "audit_events",
  "changes",
  "incidents",
  "jobs",
  "price_intervals",
  "recovery_actions",
  "recovery_plans",
  "stores",
] as const;

const FORBIDDEN_PII_COLUMN_FRAGMENTS = [
  "customer_name",
  "first_name",
  "last_name",
  "email",
  "phone",
  "address",
  "street",
  "postal",
  "zip",
] as const;

const T_12_00 = new Date("2026-12-30T12:00:00.000Z");
const T_14_00 = new Date("2026-12-30T14:00:00.000Z");
const T_16_00 = new Date("2026-12-30T16:00:00.000Z");

describe("Database schema and SQL migrations", () => {
  const openDbs: TestDatabase[] = [];

  afterEach(async () => {
    while (openDbs.length > 0) {
      const handle = openDbs.pop();
      if (handle !== undefined) {
        await handle.close();
      }
    }
  });

  async function setupDb(): Promise<TestDatabase> {
    const handle = await createTestDatabase();
    openDbs.push(handle);
    return handle;
  }

  async function seedStoreAndIncident(handle: TestDatabase): Promise<void> {
    await handle.db.insert(stores).values({
      id: "store_1",
      shopDomain: "demo-shop.myshopify.com",
      currency: "USD",
      encryptedAccessToken: null,
      settingsJson: {
        gracePeriodMs: 3_600_000,
        bulkVariantThreshold: 20,
        bulkWindowMs: 600_000,
        largePriceMoveBasisPoints: 3_000,
      },
      connectedAt: T_12_00,
    });

    await handle.db.insert(incidents).values({
      id: "inc_1",
      storeId: "store_1",
      status: "confirmed",
      kind: "overcharge",
      title: "Sale-end +10% pricing mistake",
      currency: "USD",
      gracePeriodMs: 3_600_000,
      intendedPricesJson: { var_1: { amount: 10_000, currency: "USD" } },
      exposureWindowsJson: [],
      confirmedBy: "user_owner",
      confirmedAt: T_16_00,
    });
  }

  it("applies generated SQL migrations cleanly, creates all 9 tables, and is idempotent", async () => {
    const handle = await setupDb();

    const tablesResult = await handle.db.execute(sql`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
      ORDER BY table_name
    `);

    const tableNames = tablesResult.rows.map((row) => String(row["table_name"]));
    expect(tableNames).toEqual([...EXPECTED_TABLES]);

    // Re-running migrations on an already-migrated database must be a clean no-op.
    await expect(
      migratePglite(handle.db, { migrationsFolder: MIGRATIONS_FOLDER }),
    ).resolves.toBeUndefined();
  });

  it("stores no customer PII columns anywhere in the schema (AGENTS.md Rule 7)", async () => {
    const handle = await setupDb();

    const columnsResult = await handle.db.execute(sql`
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
    `);

    for (const row of columnsResult.rows) {
      const columnName = String(row["column_name"]).toLowerCase();
      for (const forbidden of FORBIDDEN_PII_COLUMN_FRAGMENTS) {
        expect(columnName).not.toContain(forbidden);
      }
    }
  });

  it("enforces human approval on recovery_plans via database CHECK constraint (Rule 4)", async () => {
    const handle = await setupDb();
    await seedStoreAndIncident(handle);

    // Draft plan without approval succeeds.
    await handle.db.insert(recoveryPlans).values({
      id: "plan_draft",
      storeId: "store_1",
      incidentId: "inc_1",
      status: "draft",
      currency: "USD",
      totalRefundAmount: 2_000,
      actionCount: 1,
      frozenPlanJson: { actions: [] },
      approvedBy: null,
      approvedAt: null,
    });

    // Approved plan WITHOUT approvedBy / approvedAt MUST be rejected by PostgreSQL.
    await expect(
      handle.db.insert(recoveryPlans).values({
        id: "plan_unapproved",
        storeId: "store_1",
        incidentId: "inc_1",
        status: "approved",
        currency: "USD",
        totalRefundAmount: 2_000,
        actionCount: 1,
        frozenPlanJson: { actions: [] },
        approvedBy: null,
        approvedAt: null,
      }),
    ).rejects.toThrow();

    // Approved plan WITH recorded human approver and timestamp succeeds.
    await handle.db.insert(recoveryPlans).values({
      id: "plan_approved",
      storeId: "store_1",
      incidentId: "inc_1",
      status: "approved",
      currency: "USD",
      totalRefundAmount: 2_000,
      actionCount: 1,
      frozenPlanJson: { actions: [] },
      approvedBy: "user_owner",
      approvedAt: T_16_00,
    });
  });

  it("prevents duplicate refunds per order per incident and duplicate idempotency keys (PRD 10.4)", async () => {
    const handle = await setupDb();
    await seedStoreAndIncident(handle);

    await handle.db.insert(recoveryPlans).values({
      id: "plan_1",
      storeId: "store_1",
      incidentId: "inc_1",
      status: "approved",
      currency: "USD",
      totalRefundAmount: 2_000,
      actionCount: 1,
      frozenPlanJson: { actions: [] },
      approvedBy: "user_owner",
      approvedAt: T_16_00,
    });

    await handle.db.insert(recoveryActions).values({
      id: "act_1",
      storeId: "store_1",
      incidentId: "inc_1",
      planId: "plan_1",
      actionType: "refund_order",
      targetId: "ord_1001",
      idempotencyKey: "makegood:inc_1:ord_1001:refund_order",
      status: "pending",
      amount: 2_000,
      currency: "USD",
      payloadJson: { orderId: "ord_1001" },
    });

    // Second refund action for the same (store, incident, order, actionType) must fail
    // even with a different idempotency key.
    await expect(
      handle.db.insert(recoveryActions).values({
        id: "act_2",
        storeId: "store_1",
        incidentId: "inc_1",
        planId: "plan_1",
        actionType: "refund_order",
        targetId: "ord_1001",
        idempotencyKey: "makegood:inc_1:ord_1001:refund_order:dup",
        status: "pending",
        amount: 2_000,
        currency: "USD",
        payloadJson: { orderId: "ord_1001" },
      }),
    ).rejects.toThrow();

    // Reusing an idempotency key on a different order must also fail.
    await expect(
      handle.db.insert(recoveryActions).values({
        id: "act_3",
        storeId: "store_1",
        incidentId: "inc_1",
        planId: "plan_1",
        actionType: "refund_order",
        targetId: "ord_1002",
        idempotencyKey: "makegood:inc_1:ord_1001:refund_order",
        status: "pending",
        amount: 1_500,
        currency: "USD",
        payloadJson: { orderId: "ord_1002" },
      }),
    ).rejects.toThrow();
  });

  it("enforces non-negative integer money, valid time bounds, and unique affected lines", async () => {
    const handle = await setupDb();
    await seedStoreAndIncident(handle);

    // Reject negative prices
    await expect(
      handle.db.insert(changes).values({
        id: "chg_neg",
        storeId: "store_1",
        variantId: "var_1",
        previousPriceAmount: 10_000,
        newPriceAmount: -1,
        currency: "USD",
        earliestChangedAt: T_14_00,
        latestChangedAt: T_14_00,
        source: "webhook:products/update",
      }),
    ).rejects.toThrow();

    // Reject inverted uncertainty bounds (earliest > latest)
    await expect(
      handle.db.insert(changes).values({
        id: "chg_inverted",
        storeId: "store_1",
        variantId: "var_1",
        previousPriceAmount: 10_000,
        newPriceAmount: 11_000,
        currency: "USD",
        earliestChangedAt: T_16_00,
        latestChangedAt: T_14_00,
        source: "scheduled-check",
      }),
    ).rejects.toThrow();

    // Valid change, price interval, affected line, audit event, and job all insert cleanly.
    await handle.db.insert(changes).values({
      id: "chg_1",
      storeId: "store_1",
      variantId: "var_1",
      previousPriceAmount: 10_000,
      newPriceAmount: 11_000,
      currency: "USD",
      earliestChangedAt: T_14_00,
      latestChangedAt: T_14_00,
      source: "webhook:products/update",
      sourceEventId: "evt_1",
    });

    await handle.db.insert(priceIntervals).values({
      id: "pi_1",
      storeId: "store_1",
      variantId: "var_1",
      priceAmount: 11_000,
      currency: "USD",
      validFromEarliest: T_14_00,
      validFromLatest: T_14_00,
      validToEarliest: T_16_00,
      validToLatest: T_16_00,
      sourceChangeId: "chg_1",
    });

    await handle.db.insert(affectedLines).values({
      id: "al_1",
      storeId: "store_1",
      incidentId: "inc_1",
      orderId: "ord_1",
      orderLineId: "line_1",
      variantId: "var_1",
      placedAt: T_14_00,
      confidence: "confirmed",
      reasonCode: "confirmed_within_certain_window",
      reason: "Wrong price was certainly live",
      quantity: 2,
      effectiveQuantity: 2,
      unitPriceChargedAmount: 11_000,
      intendedUnitPriceAmount: 10_000,
      owedAmount: 2_000,
      merchantLossAmount: 0,
      currency: "USD",
      needsReview: false,
      evidenceJson: { windowPosition: "certain" },
    });

    // Duplicate affected line in the same incident must fail.
    await expect(
      handle.db.insert(affectedLines).values({
        id: "al_dup",
        storeId: "store_1",
        incidentId: "inc_1",
        orderId: "ord_1",
        orderLineId: "line_1",
        variantId: "var_1",
        placedAt: T_14_00,
        confidence: "confirmed",
        reasonCode: "confirmed_within_certain_window",
        reason: "Duplicate",
        quantity: 2,
        effectiveQuantity: 2,
        unitPriceChargedAmount: 11_000,
        intendedUnitPriceAmount: 10_000,
        owedAmount: 2_000,
        merchantLossAmount: 0,
        currency: "USD",
        needsReview: false,
        evidenceJson: {},
      }),
    ).rejects.toThrow();

    await handle.db.insert(auditEvents).values({
      id: "aud_1",
      storeId: "store_1",
      incidentId: "inc_1",
      actorType: "human",
      actorId: "user_owner",
      eventType: "incident.confirmed",
      detailsJson: { variantCount: 1 },
    });

    await handle.db.insert(jobs).values({
      id: "job_1",
      storeId: "store_1",
      jobType: "execute_recovery_action",
      dedupeKey: "act_1",
      payloadJson: { actionId: "act_1" },
      status: "queued",
      attempts: 0,
      maxAttempts: 5,
      runAfter: T_16_00,
    });

    // Verify Postgres FOR UPDATE SKIP LOCKED works cleanly on the jobs table.
    const claimed = await handle.db.execute(sql`
      SELECT id FROM jobs
      WHERE status = 'queued'
      ORDER BY run_after ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    `);
    expect(claimed.rows).toHaveLength(1);
    expect(claimed.rows[0]?.["id"]).toBe("job_1");
  });
});
