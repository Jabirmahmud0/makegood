import { randomBytes } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE_NAME } from "../../../lib/auth";
import { GET as getSession } from "./session/route";
import { POST as postSignIn } from "./sign-in/route";
import { POST as postSignOut } from "./sign-out/route";

interface SessionApiBody {
  readonly authenticated: boolean;
  readonly session: {
    readonly actorId: string;
    readonly storeId: string;
    readonly shopDomain: string;
  } | null;
}

describe("Auth API route handlers (sign-in, session, sign-out)", () => {
  const originalEnv = { ...process.env };
  let runtimeSecret: string;
  let runtimePasscode: string;

  beforeEach(() => {
    runtimeSecret = randomBytes(32).toString("base64url");
    runtimePasscode = randomBytes(16).toString("base64url");
    process.env["MAKEGOOD_SESSION_SECRET"] = runtimeSecret;
    process.env["MAKEGOOD_OPERATOR_PASSCODE"] = runtimePasscode;
    delete process.env["MAKEGOOD_OPERATOR_ID"];
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("sets an HttpOnly signed cookie on sign-in, validates it on session check, and clears it on sign-out", async () => {
    // 1. Unauthenticated session check returns 401.
    const unauthRes = getSession(new NextRequest("http://localhost:3000/api/auth/session"));
    expect(unauthRes.status).toBe(401);
    const unauthBody = (await unauthRes.json()) as SessionApiBody;
    expect(unauthBody).toEqual({ authenticated: false, session: null });

    // 2. Wrong passcode returns 401 and sets no session cookie.
    const wrongRes = await postSignIn(
      new NextRequest("http://localhost:3000/api/auth/sign-in", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          actorId: "merchant_owner",
          storeId: "store_1",
          shopDomain: "store-1.myshopify.com",
          passcode: randomBytes(16).toString("base64url"),
        }),
      }),
    );
    expect(wrongRes.status).toBe(401);
    expect(wrongRes.cookies.get(SESSION_COOKIE_NAME)).toBeUndefined();

    // 3. Valid sign-in returns 200 and issues an HttpOnly, SameSite=Lax cookie.
    const signInRes = await postSignIn(
      new NextRequest("http://localhost:3000/api/auth/sign-in", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          actorId: "merchant_owner",
          storeId: "store_1",
          shopDomain: "store-1.myshopify.com",
          passcode: runtimePasscode,
        }),
      }),
    );
    expect(signInRes.status).toBe(200);
    const cookie = signInRes.cookies.get(SESSION_COOKIE_NAME);
    expect(cookie).toBeDefined();
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe("lax");
    expect(cookie?.path).toBe("/");

    // 4. Subsequent GET /api/auth/session with that cookie returns the verified session.
    const sessionRes = getSession(
      new NextRequest("http://localhost:3000/api/auth/session", {
        headers: {
          cookie: `${SESSION_COOKIE_NAME}=${cookie?.value ?? ""}`,
        },
      }),
    );
    expect(sessionRes.status).toBe(200);
    const sessionBody = (await sessionRes.json()) as SessionApiBody;
    expect(sessionBody.authenticated).toBe(true);
    expect(sessionBody.session?.actorId).toBe("merchant_owner");
    expect(sessionBody.session?.storeId).toBe("store_1");
    expect(sessionBody.session?.shopDomain).toBe("store-1.myshopify.com");

    // 5. POST /api/auth/sign-out clears the session cookie (maxAge = 0).
    const signOutRes = postSignOut(
      new NextRequest("http://localhost:3000/api/auth/sign-out", {
        method: "POST",
        headers: { accept: "application/json" },
      }),
    );
    expect(signOutRes.status).toBe(200);
    const cleared = signOutRes.cookies.get(SESSION_COOKIE_NAME);
    expect(cleared?.value).toBe("");
    expect(cleared?.maxAge).toBe(0);
  });

  it("redirects HTML form sign-out requests back to /sign-in", () => {
    const res = postSignOut(
      new NextRequest("http://localhost:3000/api/auth/sign-out", {
        method: "POST",
        headers: { accept: "text/html" },
      }),
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("http://localhost:3000/sign-in");
  });
});
