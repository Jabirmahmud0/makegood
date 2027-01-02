import { NextResponse, type NextRequest } from "next/server";
import {
  authenticateOperator,
  resolveAuthConfig,
  SESSION_COOKIE_NAME,
  type SignInCredentialsInput,
} from "../../../../lib/auth";
import { buildSessionCookieOptions } from "../../../../lib/session";

function readStringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

async function parseSignInRequest(request: NextRequest): Promise<SignInCredentialsInput | null> {
  const contentType = request.headers.get("content-type") ?? "";

  if (contentType.includes("application/json")) {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return null;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return null;
    }
    const record = body as Record<string, unknown>;
    return {
      actorId: readStringField(record, "actorId"),
      storeId: readStringField(record, "storeId"),
      shopDomain: readStringField(record, "shopDomain"),
      passcode: readStringField(record, "passcode"),
    };
  }

  if (
    contentType.includes("application/x-www-form-urlencoded") ||
    contentType.includes("multipart/form-data")
  ) {
    const formData = await request.formData();
    const getField = (name: string): string => {
      const value = formData.get(name);
      return typeof value === "string" ? value : "";
    };
    return {
      actorId: getField("actorId"),
      storeId: getField("storeId"),
      shopDomain: getField("shopDomain"),
      passcode: getField("passcode"),
    };
  }

  return null;
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const config = resolveAuthConfig();
  const credentials = await parseSignInRequest(request);
  if (credentials === null) {
    return NextResponse.json(
      { ok: false, error: "Invalid request payload. Expected JSON or form data." },
      { status: 400 },
    );
  }

  const result = authenticateOperator(credentials, config, Date.now());
  if (!result.ok) {
    return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
  }

  const acceptsHtml = (request.headers.get("accept") ?? "").includes("text/html");
  const response = acceptsHtml
    ? NextResponse.redirect(new URL("/", request.url), { status: 303 })
    : NextResponse.json({ ok: true, session: result.session }, { status: 200 });

  response.cookies.set(
    SESSION_COOKIE_NAME,
    result.token,
    buildSessionCookieOptions(config.isProduction),
  );
  return response;
}
