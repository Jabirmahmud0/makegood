import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE_NAME = "makegood_session";
export const DEFAULT_SESSION_TTL_MS = 8 * 60 * 60 * 1_000;
const MIN_PRODUCTION_SECRET_LENGTH = 32;

/**
 * Signed session claims stored in the HTTP-only cookie.
 * Strictly non-PII (AGENTS.md Rule 7): holds an operator handle and tenant store scope only.
 */
export interface SessionPayload {
  readonly actorId: string;
  readonly storeId: string;
  readonly shopDomain: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export interface AuthConfig {
  readonly isProduction: boolean;
  readonly sessionSecret: string | null;
  readonly passcodeRequired: boolean;
  readonly expectedPasscode: string | null;
  readonly expectedActorId: string | null;
  readonly defaultActorId: string;
  readonly defaultStoreId: string;
  readonly defaultShopDomain: string;
  readonly misconfiguredReason: string | null;
}

export interface SignInCredentialsInput {
  readonly actorId: string;
  readonly storeId: string;
  readonly shopDomain?: string;
  readonly passcode?: string;
}

export type AuthenticateResult =
  | {
      readonly ok: true;
      readonly session: SessionPayload;
      readonly token: string;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 503;
      readonly error: string;
    };

// Ephemeral per-process signing key used only in non-production when MAKEGOOD_SESSION_SECRET is unset.
let ephemeralDevSecret: string | null = null;

function getOrCreateEphemeralDevSecret(): string {
  if (ephemeralDevSecret === null) {
    ephemeralDevSecret = randomBytes(32).toString("base64url");
  }
  return ephemeralDevSecret;
}

function sha256Buffer(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Compares two secrets in constant time using fixed-length SHA-256 digests
 * so neither string length nor prefix matches leak via timing.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256Buffer(a), sha256Buffer(b));
}

function isValidIdentifier(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= 128 && /^[a-zA-Z0-9._:@-]+$/.test(trimmed);
}

/**
 * Resolves authentication configuration from environment variables.
 * Fails closed in production if required secrets are missing or too short (AGENTS.md Rule 8).
 */
export function resolveAuthConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AuthConfig {
  const isProduction = env["NODE_ENV"] === "production";
  const rawSecret = env["MAKEGOOD_SESSION_SECRET"]?.trim() ?? "";
  const rawPasscode = env["MAKEGOOD_OPERATOR_PASSCODE"]?.trim() ?? "";
  const expectedActorId = env["MAKEGOOD_OPERATOR_ID"]?.trim() || null;

  const defaultActorId = expectedActorId ?? "merchant_owner";
  const defaultStoreId = env["MAKEGOOD_DEFAULT_STORE_ID"]?.trim() || "store_demo";
  const defaultShopDomain =
    env["MAKEGOOD_DEFAULT_SHOP_DOMAIN"]?.trim() || "demo-store.myshopify.com";

  if (isProduction) {
    if (rawSecret.length < MIN_PRODUCTION_SECRET_LENGTH) {
      return {
        isProduction,
        sessionSecret: null,
        passcodeRequired: true,
        expectedPasscode: null,
        expectedActorId,
        defaultActorId,
        defaultStoreId,
        defaultShopDomain,
        misconfiguredReason:
          "MAKEGOOD_SESSION_SECRET must be set to at least 32 characters in production.",
      };
    }

    if (rawPasscode.length === 0) {
      return {
        isProduction,
        sessionSecret: null,
        passcodeRequired: true,
        expectedPasscode: null,
        expectedActorId,
        defaultActorId,
        defaultStoreId,
        defaultShopDomain,
        misconfiguredReason: "MAKEGOOD_OPERATOR_PASSCODE must be set in production.",
      };
    }

    return {
      isProduction,
      sessionSecret: rawSecret,
      passcodeRequired: true,
      expectedPasscode: rawPasscode,
      expectedActorId,
      defaultActorId,
      defaultStoreId,
      defaultShopDomain,
      misconfiguredReason: null,
    };
  }

  const sessionSecret = rawSecret.length > 0 ? rawSecret : getOrCreateEphemeralDevSecret();
  const passcodeRequired = rawPasscode.length > 0;

  return {
    isProduction,
    sessionSecret,
    passcodeRequired,
    expectedPasscode: passcodeRequired ? rawPasscode : null,
    expectedActorId,
    defaultActorId,
    defaultStoreId,
    defaultShopDomain,
    misconfiguredReason: null,
  };
}

export function createSessionPayload(
  input: {
    readonly actorId: string;
    readonly storeId: string;
    readonly shopDomain: string;
  },
  nowMs: number,
  ttlMs: number = DEFAULT_SESSION_TTL_MS,
): SessionPayload {
  if (!Number.isSafeInteger(nowMs)) {
    throw new RangeError("nowMs must be a safe integer UTC timestamp");
  }
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new RangeError("ttlMs must be a positive safe integer");
  }
  return {
    actorId: input.actorId.trim(),
    storeId: input.storeId.trim(),
    shopDomain: input.shopDomain.trim(),
    issuedAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
  };
}

function signPayloadEncoded(encodedPayload: string, secret: string): string {
  return createHmac("sha256", secret).update(encodedPayload, "utf8").digest("base64url");
}

/**
 * Signs a session payload into `<base64url(json)>.<base64url(hmac-sha256)>`.
 */
export function signSessionToken(payload: SessionPayload, secret: string): string {
  if (secret.length === 0) {
    throw new RangeError("Session secret must not be empty");
  }
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = signPayloadEncoded(encodedPayload, secret);
  return `${encodedPayload}.${signature}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Verifies signature, structure, and expiration of a session token.
 * Returns null for any invalid, tampered, or expired token.
 */
export function verifySessionToken(
  token: string | undefined | null,
  secret: string | null,
  nowMs: number,
): SessionPayload | null {
  if (token === undefined || token === null || secret === null || secret.length === 0) {
    return null;
  }

  const parts = token.split(".");
  if (parts.length !== 2) {
    return null;
  }

  const [encodedPayload, providedSig] = parts;
  if (
    encodedPayload === undefined ||
    providedSig === undefined ||
    encodedPayload.length === 0 ||
    providedSig.length === 0
  ) {
    return null;
  }

  const expectedSig = signPayloadEncoded(encodedPayload, secret);
  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  } catch {
    return null;
  }

  if (!isRecord(parsed)) {
    return null;
  }

  const { actorId, storeId, shopDomain, issuedAtMs, expiresAtMs } = parsed;
  if (
    typeof actorId !== "string" ||
    typeof storeId !== "string" ||
    typeof shopDomain !== "string" ||
    typeof issuedAtMs !== "number" ||
    typeof expiresAtMs !== "number" ||
    !Number.isSafeInteger(issuedAtMs) ||
    !Number.isSafeInteger(expiresAtMs) ||
    !isValidIdentifier(actorId) ||
    !isValidIdentifier(storeId) ||
    !isValidIdentifier(shopDomain)
  ) {
    return null;
  }

  // Time ranges include start and exclude end: expired once nowMs >= expiresAtMs.
  if (nowMs < issuedAtMs || nowMs >= expiresAtMs) {
    return null;
  }

  return {
    actorId,
    storeId,
    shopDomain,
    issuedAtMs,
    expiresAtMs,
  };
}

/**
 * Authenticates a human operator and returns a signed session token.
 * Never logs or echoes passcodes or signing secrets.
 */
export function authenticateOperator(
  input: SignInCredentialsInput,
  config: AuthConfig,
  nowMs: number,
  ttlMs: number = DEFAULT_SESSION_TTL_MS,
): AuthenticateResult {
  if (config.misconfiguredReason !== null || config.sessionSecret === null) {
    return {
      ok: false,
      status: 503,
      error: "Sign-in is unavailable until server authentication settings are configured.",
    };
  }

  const actorId = input.actorId.trim();
  const storeId = input.storeId.trim();
  const shopDomain = (input.shopDomain?.trim() || config.defaultShopDomain).trim();

  if (!isValidIdentifier(actorId)) {
    return {
      ok: false,
      status: 400,
      error: "Enter a valid operator handle (letters, numbers, ., _, :, @, or -).",
    };
  }

  if (!isValidIdentifier(storeId)) {
    return {
      ok: false,
      status: 400,
      error: "Enter a valid store ID.",
    };
  }

  if (!isValidIdentifier(shopDomain)) {
    return {
      ok: false,
      status: 400,
      error: "Enter a valid store domain.",
    };
  }

  if (config.expectedActorId !== null && !constantTimeEqual(actorId, config.expectedActorId)) {
    return {
      ok: false,
      status: 401,
      error: "Invalid operator credentials.",
    };
  }

  if (config.passcodeRequired) {
    const candidate = input.passcode ?? "";
    if (
      config.expectedPasscode === null ||
      candidate.length === 0 ||
      !constantTimeEqual(candidate, config.expectedPasscode)
    ) {
      return {
        ok: false,
        status: 401,
        error: "Invalid operator credentials.",
      };
    }
  }

  const session = createSessionPayload({ actorId, storeId, shopDomain }, nowMs, ttlMs);
  const token = signSessionToken(session, config.sessionSecret);
  return { ok: true, session, token };
}
