import { cookies } from "next/headers";
import {
  DEFAULT_SESSION_TTL_MS,
  resolveAuthConfig,
  SESSION_COOKIE_NAME,
  verifySessionToken,
  type SessionPayload,
} from "./auth";

export interface SessionCookieOptions {
  readonly httpOnly: true;
  readonly sameSite: "lax";
  readonly secure: boolean;
  readonly path: "/";
  readonly maxAge: number;
}

export function buildSessionCookieOptions(
  isProduction: boolean,
  ttlMs: number = DEFAULT_SESSION_TTL_MS,
): SessionCookieOptions {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: isProduction,
    path: "/",
    maxAge: Math.floor(ttlMs / 1_000),
  };
}

export function buildClearSessionCookieOptions(isProduction: boolean): SessionCookieOptions {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: isProduction,
    path: "/",
    maxAge: 0,
  };
}

/**
 * Reads and verifies the current signed operator session from Next.js request cookies.
 * Returns null if the cookie is missing, malformed, tampered with, or expired.
 */
export async function getCurrentSession(
  nowMs: number = Date.now(),
): Promise<SessionPayload | null> {
  // Read cookies unconditionally so Next.js always treats session-checked routes as dynamic.
  const cookieStore = await cookies();
  const config = resolveAuthConfig();
  if (config.misconfiguredReason !== null || config.sessionSecret === null) {
    return null;
  }

  const rawToken = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  return verifySessionToken(rawToken, config.sessionSecret, nowMs);
}
