import { NextResponse, type NextRequest } from "next/server";
import { resolveAuthConfig, SESSION_COOKIE_NAME } from "../../../../lib/auth";
import { buildClearSessionCookieOptions } from "../../../../lib/session";

export function POST(request: NextRequest): NextResponse {
  const config = resolveAuthConfig();
  const acceptsHtml = (request.headers.get("accept") ?? "").includes("text/html");

  const response = acceptsHtml
    ? NextResponse.redirect(new URL("/sign-in", request.url), { status: 303 })
    : NextResponse.json({ ok: true }, { status: 200 });

  response.cookies.set(
    SESSION_COOKIE_NAME,
    "",
    buildClearSessionCookieOptions(config.isProduction),
  );
  return response;
}
