import { NextResponse, type NextRequest } from "next/server";
import { resolveAuthConfig, SESSION_COOKIE_NAME, verifySessionToken } from "../../../../lib/auth";

export function GET(request: NextRequest): NextResponse {
  const config = resolveAuthConfig();
  const rawToken = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  const session = verifySessionToken(rawToken, config.sessionSecret, Date.now());

  if (session === null) {
    return NextResponse.json({ authenticated: false, session: null }, { status: 401 });
  }

  return NextResponse.json({ authenticated: true, session }, { status: 200 });
}
