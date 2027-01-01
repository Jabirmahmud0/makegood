import { createMoney } from "@makegood/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  getPriceIntervalsForVariant,
  listChangesForStore,
  listPriceIntervalsForStore,
  recordPriceChange,
  recordPriceChanges,
  saveCatalogSnapshot,
} from "./price-history-repo.js";
import { createStore } from "./stores.js";
import { createTestDatabase, type TestDatabase } from "./test-db.js";

const T_12_00 = Date.UTC(2026, 11, 30, 12, 0, 0);
const T_13_30 = Date.UTC(2026, 11, 30, 13, 30, 0);
const T_14_00 = Date.UTC(2026, 11, 30, 14, 0, 0);
const T_15_30 = Date.UTC(2026, 11, 30, 15, 30, 0);
const T_16_00 = Date.UTC(2026, 11, 30, 16, 0, 0);

describe("Store price history and changes repository", () => {
  const openDbs: TestDatabase[] = [];

  afterEach(async () => {
    while (openDbs.length > 0) {
      const handle = openDbs.pop();
      if (handle !== undefined) {
        await handle.close();
      }
    }
  });

  async function setupDbWithStore(storeId = "store_1"): Promise<TestDatabase> {
    const handle = await createTestDatabase();
    openDbs.push(handle);
    await createStore(handle.db, {
      id: storeId,
      shopDomain: `${storeId}.myshopify.com`,
      currency: "USD",
      connectedAtMs: T_12_00,
    });
    return handle;
  }

  it("saves a catalog snapshot and builds initial open-ended price intervals idempotently", async () => {
    const handle = await setupDbWithStore();

    const first = await saveCatalogSnapshot(handle.db, "store_1", [
      { variantId: "var_1", price: createMoney(10_000, "USD"), capturedAtMs: T_12_00 },
      { variantId: "var_2", price: createMoney(5_000, "USD"), capturedAtMs: T_12_00 },
    ]);

    expect(first).toEqual({
      insertedCount: 2,
      rebuiltVariantIds: ["var_1", "var_2"],
    });

    // Repeating the same snapshot is a clean no-op.
    const duplicate = await saveCatalogSnapshot(handle.db, "store_1", [
      { variantId: "var_1", price: createMoney(10_000, "USD"), capturedAtMs: T_12_00 },
      { variantId: "var_2", price: createMoney(5_000, "USD"), capturedAtMs: T_12_00 },
    ]);
    expect(duplicate).toEqual({ insertedCount: 0, rebuiltVariantIds: [] });

    const intervalsByVariant = await listPriceIntervalsForStore(handle.db, "store_1");
    expect(intervalsByVariant.get("var_1")).toEqual([
      {
        variantId: "var_1",
        price: createMoney(10_000, "USD"),
        validFrom: { earliestMs: T_12_00, latestMs: T_12_00 },
        validTo: null,
        certainRange: { startMs: T_12_00, endMs: null },
        uncertainRanges: [],
        sourceChangeId: null,
      },
    ]);
    expect(intervalsByVariant.get("var_2")?.[0]?.price).toEqual(createMoney(5_000, "USD"));
  });

  it("persists exact and uncertain changes with agent metadata and rehydrates certain/uncertain parts", async () => {
    const handle = await setupDbWithStore();

    await saveCatalogSnapshot(handle.db, "store_1", [
      { variantId: "var_1", price: createMoney(10_000, "USD"), capturedAtMs: T_12_00 },
    ]);

    await recordPriceChange(handle.db, "store_1", {
      id: "chg_wrong",
      variantId: "var_1",
      previousPrice: createMoney(10_000, "USD"),
      newPrice: createMoney(11_000, "USD"),
      earliestChangedAtMs: T_13_30,
      latestChangedAtMs: T_14_00,
      source: "scheduled-check",
      sourceEventId: "check:var_1:1400",
      agentName: "pricing-bot",
      agentSessionId: "sess_abc",
    });

    await recordPriceChange(handle.db, "store_1", {
      id: "chg_fix",
      variantId: "var_1",
      previousPrice: createMoney(11_000, "USD"),
      newPrice: createMoney(10_000, "USD"),
      changedAtMs: T_16_00,
      source: "webhook:products/update",
      sourceEventId: "wh:var_1:1600",
    });

    const storedChanges = await listChangesForStore(handle.db, "store_1", {
      variantId: "var_1",
      fromMs: T_13_30,
      toMs: T_16_00,
    });
    expect(storedChanges).toHaveLength(1);
    expect(storedChanges[0]?.id).toBe("chg_wrong");
    expect(storedChanges[0]?.agentName).toBe("pricing-bot");
    expect(storedChanges[0]?.agentSessionId).toBe("sess_abc");

    const intervals = await getPriceIntervalsForVariant(handle.db, "store_1", "var_1");
    expect(intervals).toEqual([
      {
        variantId: "var_1",
        price: createMoney(10_000, "USD"),
        validFrom: { earliestMs: T_12_00, latestMs: T_12_00 },
        validTo: { earliestMs: T_13_30, latestMs: T_14_00 },
        certainRange: { startMs: T_12_00, endMs: T_13_30 },
        uncertainRanges: [{ startMs: T_13_30, endMs: T_14_00 }],
        sourceChangeId: null,
      },
      {
        variantId: "var_1",
        price: createMoney(11_000, "USD"),
        validFrom: { earliestMs: T_13_30, latestMs: T_14_00 },
        validTo: { earliestMs: T_16_00, latestMs: T_16_00 },
        certainRange: { startMs: T_14_00, endMs: T_16_00 },
        uncertainRanges: [{ startMs: T_13_30, endMs: T_14_00 }],
        sourceChangeId: "chg_wrong",
      },
      {
        variantId: "var_1",
        price: createMoney(10_000, "USD"),
        validFrom: { earliestMs: T_16_00, latestMs: T_16_00 },
        validTo: null,
        certainRange: { startMs: T_16_00, endMs: null },
        uncertainRanges: [],
        sourceChangeId: "chg_fix",
      },
    ]);
  });

  it("converges to identical price intervals when changes arrive out of order and duplicated", async () => {
    const dbOrdered = await setupDbWithStore("store_ordered");
    const dbMessy = await setupDbWithStore("store_messy");

    await saveCatalogSnapshot(dbOrdered.db, "store_ordered", [
      { variantId: "var_1", price: createMoney(10_000, "USD"), capturedAtMs: T_12_00 },
    ]);
    await recordPriceChanges(dbOrdered.db, "store_ordered", [
      {
        id: "c1",
        variantId: "var_1",
        previousPrice: createMoney(10_000, "USD"),
        newPrice: createMoney(11_000, "USD"),
        changedAtMs: T_14_00,
        source: "webhook:products/update",
        sourceEventId: "evt_1",
      },
      {
        id: "c2",
        variantId: "var_1",
        previousPrice: createMoney(11_000, "USD"),
        newPrice: createMoney(10_000, "USD"),
        changedAtMs: T_16_00,
        source: "webhook:products/update",
        sourceEventId: "evt_2",
      },
    ]);

    // Deliver the fix FIRST, then a duplicate fix, then a redundant mid-window check, then the start webhook, then a duplicate start!
    await saveCatalogSnapshot(dbMessy.db, "store_messy", [
      { variantId: "var_1", price: createMoney(10_000, "USD"), capturedAtMs: T_12_00 },
    ]);
    await recordPriceChange(dbMessy.db, "store_messy", {
      id: "c2",
      variantId: "var_1",
      previousPrice: createMoney(11_000, "USD"),
      newPrice: createMoney(10_000, "USD"),
      changedAtMs: T_16_00,
      source: "webhook:products/update",
      sourceEventId: "evt_2",
    });
    const dupResult = await recordPriceChange(dbMessy.db, "store_messy", {
      id: "c2_retry",
      variantId: "var_1",
      previousPrice: createMoney(11_000, "USD"),
      newPrice: createMoney(10_000, "USD"),
      changedAtMs: T_16_00,
      source: "webhook:products/update",
      sourceEventId: "evt_2",
    });
    expect(dupResult.insertedCount).toBe(0);

    await recordPriceChange(dbMessy.db, "store_messy", {
      id: "c_redundant",
      variantId: "var_1",
      previousPrice: createMoney(11_000, "USD"),
      newPrice: createMoney(11_000, "USD"),
      changedAtMs: T_15_30,
      source: "scheduled-check",
      sourceEventId: "evt_redundant",
    });
    await recordPriceChange(dbMessy.db, "store_messy", {
      id: "c1",
      variantId: "var_1",
      previousPrice: createMoney(10_000, "USD"),
      newPrice: createMoney(11_000, "USD"),
      changedAtMs: T_14_00,
      source: "webhook:products/update",
      sourceEventId: "evt_1",
    });

    const orderedIntervals = await getPriceIntervalsForVariant(
      dbOrdered.db,
      "store_ordered",
      "var_1",
    );
    const messyIntervals = await getPriceIntervalsForVariant(dbMessy.db, "store_messy", "var_1");

    expect(messyIntervals).toEqual(orderedIntervals);
  });

  it("keeps changes and price intervals strictly scoped per store", async () => {
    const handle = await setupDbWithStore("store_a");
    await createStore(handle.db, {
      id: "store_b",
      shopDomain: "store-b.myshopify.com",
      currency: "USD",
      connectedAtMs: T_12_00,
    });

    await saveCatalogSnapshot(handle.db, "store_a", [
      { variantId: "var_shared", price: createMoney(10_000, "USD"), capturedAtMs: T_12_00 },
    ]);
    await saveCatalogSnapshot(handle.db, "store_b", [
      { variantId: "var_shared", price: createMoney(25_000, "USD"), capturedAtMs: T_12_00 },
    ]);

    await recordPriceChange(handle.db, "store_a", {
      id: "chg_a",
      variantId: "var_shared",
      newPrice: createMoney(11_000, "USD"),
      changedAtMs: T_14_00,
      source: "webhook:products/update",
    });

    const storeAChanges = await listChangesForStore(handle.db, "store_a");
    const storeBChanges = await listChangesForStore(handle.db, "store_b");
    expect(storeAChanges.every((c) => c.storeId === "store_a")).toBe(true);
    expect(storeBChanges.every((c) => c.storeId === "store_b")).toBe(true);
    expect(storeAChanges).toHaveLength(2);
    expect(storeBChanges).toHaveLength(1);

    const intervalsA = await getPriceIntervalsForVariant(handle.db, "store_a", "var_shared");
    const intervalsB = await getPriceIntervalsForVariant(handle.db, "store_b", "var_shared");
    expect(intervalsA).toHaveLength(2);
    expect(intervalsB).toHaveLength(1);
    expect(intervalsB[0]?.price).toEqual(createMoney(25_000, "USD"));
  });
});
