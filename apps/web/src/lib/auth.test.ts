import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  authenticateOperator,
  constantTimeEqual,
  createSessionPayload,
  resolveAuthConfig,
  signSessionToken,
  verifySessionToken,
} from "./auth";

const T_12_00 = Date.UTC(2026, 11, 30, 12, 0, 0);

function randomTestValue(bytes = 24): string {
  return randomBytes(bytes).toString("base64url");
}

describe("Web operator authentication and signed sessions", () => {
  it("signs and verifies a valid session token and preserves non-PII claims only", () => {
    const signingKey = randomTestValue(32);
    const payload = createSessionPayload(
      {
        actorId: "merchant_owner",
        storeId: "store_alpha",
        shopDomain: "alpha.myshopify.com",
      },
      T_12_00,
      60_000,
    );

    const token = signSessionToken(payload, signingKey);
    const verified = verifySessionToken(token, signingKey, T_12_00 + 30_000);
    expect(verified).toEqual(payload);

    // AGENTS.md Rule 7: session payload contains no customer PII fields.
    expect(Object.keys(verified ?? {}).sort()).toEqual([
      "actorId",
      "expiresAtMs",
      "issuedAtMs",
      "shopDomain",
      "storeId",
    ]);
  });

  it("rejects tampered tokens, wrong secrets, malformed tokens, and expired sessions", () => {
    const signingKey = randomTestValue(32);
    const wrongKey = randomTestValue(32);
    const payload = createSessionPayload(
      {
        actorId: "ops_lead",
        storeId: "store_1",
        shopDomain: "store-1.myshopify.com",
      },
      T_12_00,
      60_000,
    );

    const token = signSessionToken(payload, signingKey);
    const [encodedBody, sig] = token.split(".");
    if (encodedBody === undefined || sig === undefined) {
      throw new Error("Expected two-part token");
    }

    // Tamper payload (attempting cross-store privilege escalation to store_2).
    const forgedBody = Buffer.from(
      JSON.stringify({ ...payload, storeId: "store_2" }),
      "utf8",
    ).toString("base64url");
    expect(verifySessionToken(`${forgedBody}.${sig}`, signingKey, T_12_00 + 1_000)).toBeNull();

    // Wrong signing secret.
    expect(verifySessionToken(token, wrongKey, T_12_00 + 1_000)).toBeNull();

    // Malformed strings.
    expect(verifySessionToken("", signingKey, T_12_00 + 1_000)).toBeNull();
    expect(verifySessionToken("not-a-valid-token", signingKey, T_12_00 + 1_000)).toBeNull();
    expect(verifySessionToken("a.b.c", signingKey, T_12_00 + 1_000)).toBeNull();

    // Half-open UTC validity range [issuedAtMs, expiresAtMs).
    expect(verifySessionToken(token, signingKey, T_12_00 - 1)).toBeNull();
    expect(verifySessionToken(token, signingKey, T_12_00)).toEqual(payload);
    expect(verifySessionToken(token, signingKey, T_12_00 + 59_999)).toEqual(payload);
    expect(verifySessionToken(token, signingKey, T_12_00 + 60_000)).toBeNull();
  });

  it("fails closed in production when session secret or operator passcode is missing", () => {
    const missingBoth = resolveAuthConfig({ NODE_ENV: "production" });
    expect(missingBoth.misconfiguredReason).toContain("MAKEGOOD_SESSION_SECRET");

    const authResult = authenticateOperator(
      { actorId: "owner", storeId: "store_1", passcode: randomTestValue(12) },
      missingBoth,
      T_12_00,
    );
    expect(authResult.ok).toBe(false);
    if (!authResult.ok) {
      expect(authResult.status).toBe(503);
    }

    const shortSecret = resolveAuthConfig({
      NODE_ENV: "production",
      MAKEGOOD_SESSION_SECRET: "too-short",
      MAKEGOOD_OPERATOR_PASSCODE: randomTestValue(12),
    });
    expect(shortSecret.misconfiguredReason).toContain("at least 32 characters");

    const missingPasscode = resolveAuthConfig({
      NODE_ENV: "production",
      MAKEGOOD_SESSION_SECRET: randomTestValue(32),
    });
    expect(missingPasscode.misconfiguredReason).toContain("MAKEGOOD_OPERATOR_PASSCODE");
  });

  it("enforces constant-time passcode and operator checks when configured", () => {
    const configuredSecret = randomTestValue(32);
    const configuredPasscode = randomTestValue(16);
    const config = resolveAuthConfig({
      NODE_ENV: "production",
      MAKEGOOD_SESSION_SECRET: configuredSecret,
      MAKEGOOD_OPERATOR_PASSCODE: configuredPasscode,
      MAKEGOOD_OPERATOR_ID: "ops_owner",
    });

    expect(config.misconfiguredReason).toBeNull();
    expect(constantTimeEqual(configuredPasscode, configuredPasscode)).toBe(true);
    expect(constantTimeEqual(configuredPasscode, `${configuredPasscode}x`)).toBe(false);

    // Wrong passcode rejected with 401.
    const badPass = authenticateOperator(
      { actorId: "ops_owner", storeId: "store_1", passcode: randomTestValue(16) },
      config,
      T_12_00,
    );
    expect(badPass).toEqual({
      ok: false,
      status: 401,
      error: "Invalid operator credentials.",
    });

    // Wrong operator handle rejected with 401.
    const badActor = authenticateOperator(
      { actorId: "other_user", storeId: "store_1", passcode: configuredPasscode },
      config,
      T_12_00,
    );
    expect(badActor.ok).toBe(false);
    if (!badActor.ok) {
      expect(badActor.status).toBe(401);
    }

    // Valid operator + passcode issues a verifiable signed token.
    const ok = authenticateOperator(
      {
        actorId: "ops_owner",
        storeId: "store_prod",
        shopDomain: "prod.myshopify.com",
        passcode: configuredPasscode,
      },
      config,
      T_12_00,
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(verifySessionToken(ok.token, configuredSecret, T_12_00 + 1)).toEqual(ok.session);
    }
  });

  it("supports local demo mode without hardcoded secrets in non-production", () => {
    const devConfig = resolveAuthConfig({ NODE_ENV: "test" });
    const devConfigSecondRead = resolveAuthConfig({ NODE_ENV: "development" });
    expect(devConfig.misconfiguredReason).toBeNull();
    expect(devConfig.passcodeRequired).toBe(false);
    expect(devConfig.sessionSecret).not.toBeNull();
    // Shared across bundles in the same Node process via globalThis Symbol.
    expect(devConfigSecondRead.sessionSecret).toBe(devConfig.sessionSecret);

    const result = authenticateOperator(
      { actorId: "local_owner", storeId: "store_demo" },
      devConfig,
      T_12_00,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.session.actorId).toBe("local_owner");
      expect(result.session.storeId).toBe("store_demo");
      expect(verifySessionToken(result.token, devConfig.sessionSecret, T_12_00)).toEqual(
        result.session,
      );
    }
  });
});
