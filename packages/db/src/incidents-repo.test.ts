import { buildPriceHistory, calculateExposureWindows, createMoney } from "@makegood/core";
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
import { createStore } from "./stores.js";
import { createTestDatabase, type TestDatabase } from "./test-db.js";

const T_12_00 = Date.UTC(2026, 11, 30, 12, 0, 0);
const T_14_00 = Date.UTC(2026, 11, 30, 14, 0, 0);
const T_14_30 = Date.UTC(2026, 11, 30, 14, 30, 0);
const T_16_00 = Date.UTC(2026, 11, 30, 16, 0, 0);
const T_16_15 = Date.UTC(2026, 11, 30, 16, 15, 0);

describe("Incidents and affected orders repository", () => {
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
      shopDomain: "store-one.myshopify.com",
      currency: "USD",
      connectedAtMs: T_12_00,
    });
  });

  it("creates a suggested incident, confirms intended prices as a human, and logs audit events", async () => {
    const suggested = await createIncident(handle.db, "store_1", {
      id: "inc_1",
      kind: "overcharge",
      title: "Sale-end +10% pricing error",
      currency: "USD",
      intendedPrices: { var_1: createMoney(10_000, "USD") },
    });

    expect(suggested.status).toBe("suggested");
    expect(suggested.confirmedBy).toBeNull();
    expect(suggested.confirmedAt).toBeNull();

    const windows = calculateExposureWindows(
      buildPriceHistory(
        { variantId: "var_1", price: createMoney(10_000, "USD"), capturedAtMs: T_12_00 },
        [
          {
            id: "c1",
            variantId: "var_1",
            newPrice: createMoney(11_000, "USD"),
            changedAtMs: T_14_00,
          },
          {
            id: "c2",
            variantId: "var_1",
            newPrice: createMoney(10_000, "USD"),
            changedAtMs: T_16_00,
          },
        ],
      ),
      { intendedPrice: createMoney(9_500, "USD") },
    );

    const confirmed = await confirmIncident(handle.db, "store_1", "inc_1", {
      confirmedBy: "merchant_owner",
      confirmedAtMs: T_16_15,
      intendedPrices: { var_1: createMoney(9_500, "USD") },
      exposureWindows: windows,
    });

    expect(confirmed?.status).toBe("confirmed");
    expect(confirmed?.confirmedBy).toBe("merchant_owner");
    expect(confirmed?.intendedPricesJson).toEqual({
      var_1: { amount: 9_500, currency: "USD" },
    });
    expect(confirmed?.exposureWindowsJson).toHaveLength(windows.length);

    const audit = await listAuditEventsForStore(handle.db, "store_1", "inc_1");
    expect(audit.map((e) => [e.actorType, e.eventType])).toEqual([
      ["system", "incident.suggested"],
      ["human", "incident.confirmed"],
    ]);
  });

  it("stores affected lines, supports grace-period re-scans, and aggregates affected orders", async () => {
    await createIncident(handle.db, "store_1", {
      id: "inc_1",
      status: "confirmed",
      kind: "overcharge",
      title: "Bulk +10% overcharge",
      currency: "USD",
      intendedPrices: {
        var_1: createMoney(10_000, "USD"),
        var_2: createMoney(5_000, "USD"),
      },
      confirmedBy: "merchant_owner",
      confirmedAtMs: T_16_00,
    });

    // Initial trace during the incident
    const initialCount = await replaceAffectedLinesForIncident(handle.db, "store_1", "inc_1", [
      {
        id: "al_1",
        orderId: "ord_100",
        orderLineId: "ord_100_l1",
        variantId: "var_1",
        placedAtMs: T_14_30,
        confidence: "confirmed",
        reasonCode: "confirmed_within_certain_window",
        reason: "Wrong price was certainly live",
        quantity: 2,
        effectiveQuantity: 2,
        unitPriceCharged: createMoney(11_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        owedToCustomer: createMoney(2_000, "USD"),
        merchantLoss: createMoney(0, "USD"),
        needsReview: false,
        evidence: { windowPosition: "certain" },
      },
    ]);
    expect(initialCount).toBe(1);

    // Follow-up scan during the grace period adds a second line on ord_100 (possible) and a grace-period order ord_101
    const updatedCount = await replaceAffectedLinesForIncident(handle.db, "store_1", "inc_1", [
      {
        id: "al_1",
        orderId: "ord_100",
        orderLineId: "ord_100_l1",
        variantId: "var_1",
        placedAtMs: T_14_30,
        confidence: "confirmed",
        reasonCode: "confirmed_within_certain_window",
        reason: "Wrong price was certainly live",
        quantity: 2,
        effectiveQuantity: 2,
        unitPriceCharged: createMoney(11_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        owedToCustomer: createMoney(1_500, "USD"),
        merchantLoss: createMoney(0, "USD"),
        needsReview: true,
        evidence: { windowPosition: "certain", unallocatedRefund: 500 },
      },
      {
        id: "al_2",
        orderId: "ord_100",
        orderLineId: "ord_100_l2",
        variantId: "var_2",
        placedAtMs: T_14_30,
        confidence: "possible",
        reasonCode: "possible_within_uncertain_edge",
        reason: "Uncertain start edge",
        quantity: 1,
        effectiveQuantity: 1,
        unitPriceCharged: createMoney(5_500, "USD"),
        intendedUnitPrice: createMoney(5_000, "USD"),
        owedToCustomer: createMoney(500, "USD"),
        merchantLoss: createMoney(0, "USD"),
        needsReview: false,
        evidence: { windowPosition: "uncertain" },
      },
      {
        id: "al_3",
        orderId: "ord_101",
        orderLineId: "ord_101_l1",
        variantId: "var_1",
        placedAtMs: T_16_15,
        confidence: "possible",
        reasonCode: "possible_within_grace_period",
        reason: "Placed during post-fix grace period",
        quantity: 1,
        effectiveQuantity: 1,
        unitPriceCharged: createMoney(11_000, "USD"),
        intendedUnitPrice: createMoney(10_000, "USD"),
        owedToCustomer: createMoney(1_000, "USD"),
        merchantLoss: createMoney(0, "USD"),
        needsReview: false,
        evidence: { windowPosition: "grace_period" },
      },
    ]);
    expect(updatedCount).toBe(3);

    const confirmedLines = await listAffectedLinesForIncident(handle.db, "store_1", "inc_1", {
      confidence: "confirmed",
    });
    expect(confirmedLines).toHaveLength(1);
    expect(confirmedLines[0]?.orderLineId).toBe("ord_100_l1");

    const affectedOrders = await listAffectedOrdersForIncident(handle.db, "store_1", "inc_1");
    expect(affectedOrders).toHaveLength(2);
    expect(affectedOrders[0]).toMatchObject({
      orderId: "ord_100",
      highestConfidence: "confirmed",
      confirmedLineCount: 1,
      possibleLineCount: 1,
      confirmedOwed: createMoney(1_500, "USD"),
      possibleAdditionalOwed: createMoney(500, "USD"),
      totalMerchantLoss: createMoney(0, "USD"),
      needsReview: true,
    });
    expect(affectedOrders[1]).toMatchObject({
      orderId: "ord_101",
      highestConfidence: "possible",
      confirmedLineCount: 0,
      possibleLineCount: 1,
      confirmedOwed: createMoney(0, "USD"),
      possibleAdditionalOwed: createMoney(1_000, "USD"),
      needsReview: false,
    });
  });

  it("supports dismissing suggested incidents, filtering by status, and blocks cross-store mutations", async () => {
    await createStore(handle.db, {
      id: "store_2",
      shopDomain: "store-two.myshopify.com",
      currency: "USD",
      connectedAtMs: T_12_00,
    });

    await createIncident(handle.db, "store_1", {
      id: "inc_dismiss",
      kind: "overcharge",
      title: "False alarm",
      currency: "USD",
      intendedPrices: { var_1: createMoney(10_000, "USD") },
    });

    // Store 2 cannot view, confirm, dismiss, or attach lines to Store 1's incident.
    expect(await getIncidentById(handle.db, "store_2", "inc_dismiss")).toBeUndefined();
    expect(
      await confirmIncident(handle.db, "store_2", "inc_dismiss", {
        confirmedBy: "attacker",
        confirmedAtMs: T_16_00,
        intendedPrices: { var_1: createMoney(10_000, "USD") },
        exposureWindows: [],
      }),
    ).toBeUndefined();
    await expect(
      replaceAffectedLinesForIncident(handle.db, "store_2", "inc_dismiss", []),
    ).rejects.toThrow(RangeError);

    // Store 1 dismisses its own incident cleanly.
    const dismissed = await dismissIncident(handle.db, "store_1", "inc_dismiss", {
      dismissedBy: "merchant_owner",
      dismissedAtMs: T_16_00,
      reason: "Planned seasonal price increase",
    });
    expect(dismissed?.status).toBe("dismissed");

    expect(await listIncidentsForStore(handle.db, "store_1", { status: "dismissed" })).toHaveLength(
      1,
    );
    expect(await listIncidentsForStore(handle.db, "store_1", { status: "suggested" })).toHaveLength(
      0,
    );
  });
});
