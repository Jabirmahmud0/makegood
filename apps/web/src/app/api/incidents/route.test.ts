import { randomBytes } from "node:crypto";
import { createMoney } from "@makegood/core";
import { createIncident, createStore } from "@makegood/db";
import { createTestDatabase, type TestDatabase } from "@makegood/db/test-db";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSessionPayload, SESSION_COOKIE_NAME, signSessionToken } from "../../../lib/auth";
import { setWebDatabaseOverride } from "../../../lib/db";
import { GET as getIncidents } from "./route";

interface IncidentsApiPayload {
  readonly ok: boolean;
  readonly storeId?: string;
  readonly error?: string;
  readonly incidents?: readonly {
    readonly id: string;
    readonly kind: string;
    readonly status: string;
  }[];
}

describe("GET /api/incidents", () => {
  const originalEnv = { ...process.env };
  let handle: TestDatabase;
  let secret: string;

  beforeAll(async () => {
    handle = await createTestDatabase();
  });

  afterAll(async () => {
    setWebDatabaseOverride(null);
    await handle.close();
  });

  beforeEach(async () => {
    await handle.reset();
    setWebDatabaseOverride(handle.db);
    secret = randomBytes(32).toString("base64url");
    process.env["MAKEGOOD_SESSION_SECRET"] = secret;
    process.env["MAKEGOOD_OPERATOR_PASSCODE"] = randomBytes(16).toString("base64url");
  });

  afterEach(() => {
    setWebDatabaseOverride(null);
    process.env = { ...originalEnv };
  });

  function makeSignedCookie(storeId: string, shopDomain: string): string {
    const payload = createSessionPayload(
      { actorId: "owner", storeId, shopDomain },
      Date.now(),
      60_000,
    );
    const token = signSessionToken(payload, secret);
    return `${SESSION_COOKIE_NAME}=${token}`;
  }

  it("rejects unauthenticated requests with 401", async () => {
    const res = await getIncidents(new NextRequest("http://localhost:3000/api/incidents"));
    expect(res.status).toBe(401);
    const body = (await res.json()) as IncidentsApiPayload;
    expect(body.ok).toBe(false);
  });

  it("returns only the signed-in store's incidents and honors status/kind filters", async () => {
    const nowMs = Date.UTC(2026, 11, 30, 12, 0, 0);
    await createStore(handle.db, {
      id: "store_alpha",
      shopDomain: "alpha.myshopify.com",
      currency: "USD",
      connectedAtMs: nowMs,
    });
    await createStore(handle.db, {
      id: "store_beta",
      shopDomain: "beta.myshopify.com",
      currency: "USD",
      connectedAtMs: nowMs,
    });

    await createIncident(handle.db, "store_alpha", {
      id: "inc_alpha_over",
      kind: "overcharge",
      status: "suggested",
      title: "Alpha +10%",
      currency: "USD",
      intendedPrices: { var_1: createMoney(10_000, "USD") },
    });
    await createIncident(handle.db, "store_alpha", {
      id: "inc_alpha_under",
      kind: "undercharge",
      status: "confirmed",
      title: "Alpha -90%",
      currency: "USD",
      intendedPrices: { var_2: createMoney(10_000, "USD") },
      confirmedBy: "owner",
      confirmedAtMs: nowMs + 1_000,
    });
    await createIncident(handle.db, "store_beta", {
      id: "inc_beta_secret",
      kind: "overcharge",
      status: "suggested",
      title: "Beta incident must never leak",
      currency: "USD",
      intendedPrices: { var_1: createMoney(10_000, "USD") },
    });

    const alphaCookie = makeSignedCookie("store_alpha", "alpha.myshopify.com");

    // All Alpha incidents — zero Beta leakage.
    const resAll = await getIncidents(
      new NextRequest("http://localhost:3000/api/incidents", {
        headers: { cookie: alphaCookie },
      }),
    );
    expect(resAll.status).toBe(200);
    const bodyAll = (await resAll.json()) as IncidentsApiPayload;
    expect(bodyAll.ok).toBe(true);
    expect(bodyAll.storeId).toBe("store_alpha");
    expect(bodyAll.incidents?.map((i) => i.id).sort()).toEqual([
      "inc_alpha_over",
      "inc_alpha_under",
    ]);

    // Filter by status=confirmed&kind=undercharge.
    const resFiltered = await getIncidents(
      new NextRequest("http://localhost:3000/api/incidents?status=confirmed&kind=undercharge", {
        headers: { cookie: alphaCookie },
      }),
    );
    expect(resFiltered.status).toBe(200);
    const bodyFiltered = (await resFiltered.json()) as IncidentsApiPayload;
    expect(bodyFiltered.incidents?.map((i) => i.id)).toEqual(["inc_alpha_under"]);

    // Reject invalid filter values with 400.
    const resInvalid = await getIncidents(
      new NextRequest("http://localhost:3000/api/incidents?status=invalid_status", {
        headers: { cookie: alphaCookie },
      }),
    );
    expect(resInvalid.status).toBe(400);
  });
});
