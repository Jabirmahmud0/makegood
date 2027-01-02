import { createMoney } from "@makegood/core";
import { createIncident, createStore } from "@makegood/db";
import { createTestDatabase, type TestDatabase } from "@makegood/db/test-db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { seedDemoIncidentsForStore } from "./demo-seed";
import { formatMoney, formatUtcTimestamp, formatUtcWindow } from "./format";
import {
  listIncidentSummariesForStore,
  parseIncidentKindFilter,
  parseIncidentStatusFilter,
} from "./incidents";

describe("Money & UTC formatting helpers", () => {
  it("formats integer minor units accurately across 2-decimal, 0-decimal, and 3-decimal currencies", () => {
    expect(formatMoney(createMoney(61_240, "USD"))).toBe("$612.40");
    expect(formatMoney(createMoney(0, "USD"))).toBe("$0.00");
    expect(formatMoney(createMoney(5, "USD"))).toBe("$0.05");
    expect(formatMoney(createMoney(-1_250, "EUR"))).toBe("-€12.50");
    expect(formatMoney(createMoney(1_100, "JPY"))).toBe("¥1,100");
    expect(formatMoney(createMoney(1_250, "KWD"))).toBe("1.250 KWD");
  });

  it("formats UTC timestamps and same-day/multi-day exposure windows", () => {
    const t1 = Date.UTC(2026, 11, 30, 14, 0, 0);
    const t2 = Date.UTC(2026, 11, 30, 16, 0, 0);
    const t3 = Date.UTC(2026, 11, 31, 9, 30, 0);
    expect(formatUtcTimestamp(t1)).toBe("2026-12-30 14:00 UTC");
    expect(formatUtcWindow(t1, t2)).toBe("2026-12-30 14:00–16:00 UTC");
    expect(formatUtcWindow(t1, t3)).toBe("2026-12-30 14:00 – 2026-12-31 09:30 UTC");
    expect(formatUtcWindow(t1, null)).toBe("2026-12-30 14:00 UTC – Ongoing");
    expect(formatUtcWindow(null, null)).toBe("No window recorded");
  });
});

describe("Tenant-scoped incident list queries", () => {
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

  it("seeds realistic overcharge, messy, and undercharge incidents and computes exact integer summaries", async () => {
    await seedDemoIncidentsForStore(handle.db, "store_demo", "demo-store.myshopify.com");
    // Second call is idempotent and does not duplicate incidents.
    await seedDemoIncidentsForStore(handle.db, "store_demo", "demo-store.myshopify.com");

    const all = await listIncidentSummariesForStore(handle.db, "store_demo");
    expect(all.incidents).toHaveLength(3);
    expect(all.summary.totalIncidents).toBe(3);
    expect(all.summary.awaitingConfirmation).toBe(2);
    expect(all.summary.currency).toBe("USD");
    expect(all.summary.hasMixedCurrencies).toBe(false);

    const overcharge = all.incidents.find((i) => i.id === "store_demo_inc_overcharge_01");
    const messy = all.incidents.find((i) => i.id === "store_demo_inc_messy_02");
    const undercharge = all.incidents.find((i) => i.id === "store_demo_inc_undercharge_03");

    expect(overcharge?.kind).toBe("overcharge");
    expect(overcharge?.status).toBe("suggested");
    expect(overcharge?.confirmedOrderCount).toBeGreaterThan(0);
    expect(overcharge?.confirmedOwed.amount).toBeGreaterThan(0);

    expect(messy?.kind).toBe("overcharge");
    expect(messy?.status).toBe("confirmed");
    expect(messy?.confirmedBy).toBe("merchant_owner");

    // Undercharge incidents owe customers $0.00 and track merchant loss instead.
    expect(undercharge?.kind).toBe("undercharge");
    expect(undercharge?.confirmedOwed.amount).toBe(0);
    expect(undercharge?.totalMerchantLoss.amount).toBeGreaterThan(0);

    // Filter by status and kind.
    const confirmedOnly = await listIncidentSummariesForStore(handle.db, "store_demo", {
      status: "confirmed",
    });
    expect(confirmedOnly.incidents.map((i) => i.id)).toEqual(["store_demo_inc_messy_02"]);

    const underchargeOnly = await listIncidentSummariesForStore(handle.db, "store_demo", {
      kind: "undercharge",
    });
    expect(underchargeOnly.incidents.map((i) => i.id)).toEqual(["store_demo_inc_undercharge_03"]);
  });

  it("strictly isolates incident lists across stores (PRD section 11)", async () => {
    const nowMs = Date.UTC(2026, 11, 30, 12, 0, 0);
    await createStore(handle.db, {
      id: "store_a",
      shopDomain: "a.myshopify.com",
      currency: "USD",
      connectedAtMs: nowMs,
    });
    await createStore(handle.db, {
      id: "store_b",
      shopDomain: "b.myshopify.com",
      currency: "USD",
      connectedAtMs: nowMs,
    });

    await createIncident(handle.db, "store_a", {
      id: "inc_a_only",
      kind: "overcharge",
      title: "Store A price spike",
      currency: "USD",
      intendedPrices: { var_1: createMoney(5_000, "USD") },
    });
    await createIncident(handle.db, "store_b", {
      id: "inc_b_only",
      kind: "undercharge",
      title: "Store B price drop",
      currency: "USD",
      intendedPrices: { var_1: createMoney(5_000, "USD") },
    });

    const listA = await listIncidentSummariesForStore(handle.db, "store_a");
    const listB = await listIncidentSummariesForStore(handle.db, "store_b");

    expect(listA.incidents.map((i) => i.id)).toEqual(["inc_a_only"]);
    expect(listB.incidents.map((i) => i.id)).toEqual(["inc_b_only"]);
  });

  it("parses valid and invalid status and kind filter query values", () => {
    expect(parseIncidentStatusFilter(null)).toBe("all");
    expect(parseIncidentStatusFilter("suggested")).toBe("suggested");
    expect(parseIncidentStatusFilter("bogus")).toBeNull();

    expect(parseIncidentKindFilter(undefined)).toBe("all");
    expect(parseIncidentKindFilter("overcharge")).toBe("overcharge");
    expect(parseIncidentKindFilter("discount")).toBeNull();
  });
});
