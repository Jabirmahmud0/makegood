import { buildPriceHistory, calculateExposureWindows, createMoney } from "@makegood/core";
import { eq, sql } from "drizzle-orm";
import * as fc from "fast-check";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  confirmIncident,
  createIncident,
  dismissIncident,
  getIncidentById,
  listAffectedLinesForIncident,
  listAffectedOrdersForIncident,
  listAuditEventsForStore,
  listIncidentsForStore,
  replaceAffectedLinesForIncident,
} from "./incidents-repo.js";
import {
  getPriceIntervalsForVariant,
  listChangesForStore,
  listPriceIntervalsForStore,
  recordPriceChange,
  saveCatalogSnapshot,
} from "./price-history-repo.js";
import { stores } from "./schema.js";
import { createStore } from "./stores.js";
import { createTestDatabase, type TestDatabase } from "./test-db.js";

const T_12_00 = Date.UTC(2026, 11, 30, 12, 0, 0);
const T_14_00 = Date.UTC(2026, 11, 30, 14, 0, 0);
const T_14_30 = Date.UTC(2026, 11, 30, 14, 30, 0);
const T_16_00 = Date.UTC(2026, 11, 30, 16, 0, 0);

describe("Multi-tenant store data isolation (PRD section 11)", () => {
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

  it("enforces a required store_id foreign key to stores(id) on every tenant table", async () => {
    const tablesResult = await handle.db.execute(sql`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name <> 'stores'
      ORDER BY table_name
    `);
    const tenantTables = tablesResult.rows.map((r) => String(r["table_name"]));
    expect(tenantTables.length).toBeGreaterThanOrEqual(8);

    const storeIdCols = await handle.db.execute(sql`
      SELECT table_name, is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = 'store_id'
      ORDER BY table_name
    `);
    const colMap = new Map(
      storeIdCols.rows.map((r) => [String(r["table_name"]), String(r["is_nullable"])]),
    );

    const fkRows = await handle.db.execute(sql`
      SELECT tc.table_name
      FROM information_schema.table_constraints AS tc
      JOIN information_schema.key_column_usage AS kcu
        ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
      JOIN information_schema.constraint_column_usage AS ccu
        ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_schema = 'public'
        AND kcu.column_name = 'store_id'
        AND ccu.table_name = 'stores'
        AND ccu.column_name = 'id'
    `);
    const tablesWithStoreFk = new Set(fkRows.rows.map((r) => String(r["table_name"])));

    for (const table of tenantTables) {
      expect(colMap.get(table)).toBe("NO");
      expect(tablesWithStoreFk.has(table)).toBe(true);
    }
  });

  it("isolates every read and write across two stores sharing identical variant, order, and event IDs", async () => {
    await createStore(handle.db, {
      id: "store_alpha",
      shopDomain: "alpha.myshopify.com",
      currency: "USD",
      connectedAtMs: T_12_00,
    });
    await createStore(handle.db, {
      id: "store_beta",
      shopDomain: "beta.myshopify.com",
      currency: "USD",
      connectedAtMs: T_12_00,
    });

    // Both stores use the exact same variantId ("var_shared") and same webhook sourceEventId ("evt_1")!
    await saveCatalogSnapshot(handle.db, "store_alpha", [
      { variantId: "var_shared", price: createMoney(10_000, "USD"), capturedAtMs: T_12_00 },
    ]);
    await saveCatalogSnapshot(handle.db, "store_beta", [
      { variantId: "var_shared", price: createMoney(50_000, "USD"), capturedAtMs: T_12_00 },
    ]);

    await recordPriceChange(handle.db, "store_alpha", {
      id: "chg_alpha_1",
      variantId: "var_shared",
      previousPrice: createMoney(10_000, "USD"),
      newPrice: createMoney(11_000, "USD"),
      changedAtMs: T_14_00,
      source: "webhook:products/update",
      sourceEventId: "evt_shared_1",
    });
    await recordPriceChange(handle.db, "store_beta", {
      id: "chg_beta_1",
      variantId: "var_shared",
      previousPrice: createMoney(50_000, "USD"),
      newPrice: createMoney(55_000, "USD"),
      changedAtMs: T_14_00,
      source: "webhook:products/update",
      sourceEventId: "evt_shared_1",
    });

    // Cross-store change ID collision must fail loudly instead of silently dropping store_beta's write.
    await expect(
      recordPriceChange(handle.db, "store_beta", {
        id: "chg_alpha_1",
        variantId: "var_shared",
        newPrice: createMoney(60_000, "USD"),
        changedAtMs: T_16_00,
        source: "webhook:products/update",
      }),
    ).rejects.toThrow(RangeError);

    // Create incidents and affected lines with overlapping orderId / orderLineId in both stores.
    const alphaWindows = calculateExposureWindows(
      buildPriceHistory(
        { variantId: "var_shared", price: createMoney(10_000, "USD"), capturedAtMs: T_12_00 },
        [
          {
            id: "chg_alpha_1",
            variantId: "var_shared",
            newPrice: createMoney(11_000, "USD"),
            changedAtMs: T_14_00,
          },
        ],
      ),
      { intendedPrice: createMoney(10_000, "USD") },
    );

    await createIncident(handle.db, "store_alpha", {
      id: "inc_alpha",
      status: "confirmed",
      kind: "overcharge",
      title: "Alpha incident",
      currency: "USD",
      intendedPrices: { var_shared: createMoney(10_000, "USD") },
      exposureWindows: alphaWindows,
      confirmedBy: "alpha_owner",
      confirmedAtMs: T_16_00,
    });
    await createIncident(handle.db, "store_beta", {
      id: "inc_beta",
      status: "suggested",
      kind: "overcharge",
      title: "Beta incident",
      currency: "USD",
      intendedPrices: { var_shared: createMoney(50_000, "USD") },
    });

    await replaceAffectedLinesForIncident(handle.db, "store_alpha", "inc_alpha", [
      {
        id: "al_alpha_1",
        orderId: "ord_shared",
        orderLineId: "line_shared",
        variantId: "var_shared",
        placedAtMs: T_14_30,
        confidence: "confirmed",
        reasonCode: "confirmed_within_certain_window",
        reason: "Alpha wrong price",
        quantity: 2,
        effectiveQuantity: 2,
        unitPriceCharged: createMoney(11_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        owedToCustomer: createMoney(2_000, "USD"),
        merchantLoss: createMoney(0, "USD"),
        needsReview: false,
        evidence: { store: "alpha" },
      },
    ]);
    await replaceAffectedLinesForIncident(handle.db, "store_beta", "inc_beta", [
      {
        id: "al_beta_1",
        orderId: "ord_shared",
        orderLineId: "line_shared",
        variantId: "var_shared",
        placedAtMs: T_14_30,
        confidence: "confirmed",
        reasonCode: "confirmed_within_certain_window",
        reason: "Beta wrong price",
        quantity: 1,
        effectiveQuantity: 1,
        unitPriceCharged: createMoney(55_000, "USD"),
        intendedUnitPrice: createMoney(50_000, "USD"),
        owedToCustomer: createMoney(5_000, "USD"),
        merchantLoss: createMoney(0, "USD"),
        needsReview: true,
        evidence: { store: "beta" },
      },
    ]);

    // 1. Price changes & intervals: each store sees ONLY its own amounts.
    const alphaChanges = await listChangesForStore(handle.db, "store_alpha");
    const betaChanges = await listChangesForStore(handle.db, "store_beta");
    expect(alphaChanges.every((c) => c.storeId === "store_alpha")).toBe(true);
    expect(betaChanges.every((c) => c.storeId === "store_beta")).toBe(true);

    const alphaIntervals = await getPriceIntervalsForVariant(
      handle.db,
      "store_alpha",
      "var_shared",
    );
    const betaIntervals = await getPriceIntervalsForVariant(handle.db, "store_beta", "var_shared");
    expect(alphaIntervals.map((i) => i.price.amount)).toEqual([10_000, 11_000]);
    expect(betaIntervals.map((i) => i.price.amount)).toEqual([50_000, 55_000]);

    const betaAllIntervals = await listPriceIntervalsForStore(handle.db, "store_beta");
    expect(betaAllIntervals.get("var_shared")).toEqual(betaIntervals);

    // 2. Incidents: cross-store lookups by exact foreign incident ID return undefined / empty.
    expect(await getIncidentById(handle.db, "store_alpha", "inc_beta")).toBeUndefined();
    expect(await getIncidentById(handle.db, "store_beta", "inc_alpha")).toBeUndefined();
    expect((await listIncidentsForStore(handle.db, "store_alpha")).map((i) => i.id)).toEqual([
      "inc_alpha",
    ]);
    expect((await listIncidentsForStore(handle.db, "store_beta")).map((i) => i.id)).toEqual([
      "inc_beta",
    ]);

    // 3. Affected lines & orders: passing the other store's incident ID returns empty.
    expect(await listAffectedLinesForIncident(handle.db, "store_alpha", "inc_beta")).toEqual([]);
    expect(await listAffectedLinesForIncident(handle.db, "store_beta", "inc_alpha")).toEqual([]);
    expect(await listAffectedOrdersForIncident(handle.db, "store_alpha", "inc_beta")).toEqual([]);
    expect(await listAffectedOrdersForIncident(handle.db, "store_beta", "inc_alpha")).toEqual([]);

    const alphaOrders = await listAffectedOrdersForIncident(handle.db, "store_alpha", "inc_alpha");
    const betaOrders = await listAffectedOrdersForIncident(handle.db, "store_beta", "inc_beta");
    expect(alphaOrders[0]?.confirmedOwed).toEqual(createMoney(2_000, "USD"));
    expect(betaOrders[0]?.confirmedOwed).toEqual(createMoney(5_000, "USD"));

    // 4. Audit events: strictly isolated per store even when querying by foreign incident ID.
    expect(await listAuditEventsForStore(handle.db, "store_alpha", "inc_beta")).toEqual([]);
    expect(await listAuditEventsForStore(handle.db, "store_beta", "inc_alpha")).toEqual([]);
    expect(
      (await listAuditEventsForStore(handle.db, "store_alpha")).every(
        (e) => e.storeId === "store_alpha",
      ),
    ).toBe(true);
    expect(
      (await listAuditEventsForStore(handle.db, "store_beta")).every(
        (e) => e.storeId === "store_beta",
      ),
    ).toBe(true);

    // 5. Cross-store write attempts must fail or no-op without modifying the victim store.
    expect(
      await confirmIncident(handle.db, "store_alpha", "inc_beta", {
        confirmedBy: "alpha_attacker",
        confirmedAtMs: T_16_00,
        intendedPrices: { var_shared: createMoney(1, "USD") },
        exposureWindows: [],
      }),
    ).toBeUndefined();
    expect(
      await dismissIncident(handle.db, "store_beta", "inc_alpha", {
        dismissedBy: "beta_attacker",
        dismissedAtMs: T_16_00,
      }),
    ).toBeUndefined();
    await expect(
      replaceAffectedLinesForIncident(handle.db, "store_beta", "inc_alpha", []),
    ).rejects.toThrow(RangeError);

    // Verify both victim records remain completely unchanged.
    expect((await getIncidentById(handle.db, "store_alpha", "inc_alpha"))?.status).toBe(
      "confirmed",
    );
    expect((await getIncidentById(handle.db, "store_beta", "inc_beta"))?.status).toBe("suggested");
    expect(await listAffectedLinesForIncident(handle.db, "store_alpha", "inc_alpha")).toHaveLength(
      1,
    );

    // 6. Deleting store_beta cascades only store_beta's rows and leaves store_alpha untouched.
    await handle.db.delete(stores).where(eq(stores.id, "store_beta"));

    expect(await listChangesForStore(handle.db, "store_beta")).toEqual([]);
    expect(await listIncidentsForStore(handle.db, "store_beta")).toEqual([]);
    expect(await listChangesForStore(handle.db, "store_alpha")).toHaveLength(2);
    expect(await listIncidentsForStore(handle.db, "store_alpha")).toHaveLength(1);
    expect(await listAffectedLinesForIncident(handle.db, "store_alpha", "inc_alpha")).toHaveLength(
      1,
    );
  });

  it("preserves complete query isolation across randomized multi-store operations", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1_000, max: 50_000 }),
        fc.integer({ min: 1_000, max: 50_000 }),
        fc.integer({ min: 100, max: 10_000 }),
        fc.integer({ min: 100, max: 10_000 }),
        async (baseA, baseB, bumpA, bumpB) => {
          await handle.reset();

          await createStore(handle.db, {
            id: "s1",
            shopDomain: "s1.myshopify.com",
            currency: "USD",
            connectedAtMs: T_12_00,
          });
          await createStore(handle.db, {
            id: "s2",
            shopDomain: "s2.myshopify.com",
            currency: "USD",
            connectedAtMs: T_12_00,
          });

          // Populate store 1 and snapshot its query outputs BEFORE store 2 writes anything.
          await saveCatalogSnapshot(handle.db, "s1", [
            { variantId: "var_1", price: createMoney(baseA, "USD"), capturedAtMs: T_12_00 },
          ]);
          await recordPriceChange(handle.db, "s1", {
            id: "chg_s1",
            variantId: "var_1",
            previousPrice: createMoney(baseA, "USD"),
            newPrice: createMoney(baseA + bumpA, "USD"),
            changedAtMs: T_14_00,
            source: "webhook:products/update",
            sourceEventId: "evt_same",
          });
          await createIncident(handle.db, "s1", {
            id: "inc_s1",
            status: "confirmed",
            kind: "overcharge",
            title: "S1 incident",
            currency: "USD",
            intendedPrices: { var_1: createMoney(baseA, "USD") },
            confirmedBy: "owner_1",
            confirmedAtMs: T_16_00,
          });
          await replaceAffectedLinesForIncident(handle.db, "s1", "inc_s1", [
            {
              id: "al_s1",
              orderId: "ord_same",
              orderLineId: "line_same",
              variantId: "var_1",
              placedAtMs: T_14_30,
              confidence: "confirmed",
              reasonCode: "confirmed_within_certain_window",
              reason: "S1 overcharge",
              quantity: 1,
              effectiveQuantity: 1,
              unitPriceCharged: createMoney(baseA + bumpA, "USD"),
              intendedUnitPrice: createMoney(baseA, "USD"),
              owedToCustomer: createMoney(bumpA, "USD"),
              merchantLoss: createMoney(0, "USD"),
              needsReview: false,
              evidence: {},
            },
          ]);

          const s1ChangesBefore = await listChangesForStore(handle.db, "s1");
          const s1IntervalsBefore = await getPriceIntervalsForVariant(handle.db, "s1", "var_1");
          const s1IncidentsBefore = await listIncidentsForStore(handle.db, "s1");
          const s1OrdersBefore = await listAffectedOrdersForIncident(handle.db, "s1", "inc_s1");
          const s1AuditBefore = await listAuditEventsForStore(handle.db, "s1");

          // Now store 2 writes colliding variant, event, order, and line data.
          await saveCatalogSnapshot(handle.db, "s2", [
            { variantId: "var_1", price: createMoney(baseB, "USD"), capturedAtMs: T_12_00 },
          ]);
          await recordPriceChange(handle.db, "s2", {
            id: "chg_s2",
            variantId: "var_1",
            previousPrice: createMoney(baseB, "USD"),
            newPrice: createMoney(baseB + bumpB, "USD"),
            changedAtMs: T_14_00,
            source: "webhook:products/update",
            sourceEventId: "evt_same",
          });
          await createIncident(handle.db, "s2", {
            id: "inc_s2",
            status: "confirmed",
            kind: "overcharge",
            title: "S2 incident",
            currency: "USD",
            intendedPrices: { var_1: createMoney(baseB, "USD") },
            confirmedBy: "owner_2",
            confirmedAtMs: T_16_00,
          });
          await replaceAffectedLinesForIncident(handle.db, "s2", "inc_s2", [
            {
              id: "al_s2",
              orderId: "ord_same",
              orderLineId: "line_same",
              variantId: "var_1",
              placedAtMs: T_14_30,
              confidence: "confirmed",
              reasonCode: "confirmed_within_certain_window",
              reason: "S2 overcharge",
              quantity: 1,
              effectiveQuantity: 1,
              unitPriceCharged: createMoney(baseB + bumpB, "USD"),
              intendedUnitPrice: createMoney(baseB, "USD"),
              owedToCustomer: createMoney(bumpB, "USD"),
              merchantLoss: createMoney(0, "USD"),
              needsReview: false,
              evidence: {},
            },
          ]);

          // Store 1's view must be byte-for-byte identical before and after Store 2's writes.
          expect(await listChangesForStore(handle.db, "s1")).toEqual(s1ChangesBefore);
          expect(await getPriceIntervalsForVariant(handle.db, "s1", "var_1")).toEqual(
            s1IntervalsBefore,
          );
          expect(await listIncidentsForStore(handle.db, "s1")).toEqual(s1IncidentsBefore);
          expect(await listAffectedOrdersForIncident(handle.db, "s1", "inc_s1")).toEqual(
            s1OrdersBefore,
          );
          expect(await listAuditEventsForStore(handle.db, "s1")).toEqual(s1AuditBefore);

          // Store 2 sees only its own data and nothing from Store 1.
          expect(await listAffectedOrdersForIncident(handle.db, "s2", "inc_s1")).toEqual([]);
          const s2Orders = await listAffectedOrdersForIncident(handle.db, "s2", "inc_s2");
          expect(s2Orders[0]?.confirmedOwed).toEqual(createMoney(bumpB, "USD"));
        },
      ),
      { numRuns: 15 },
    );
  });
});
