import { NextResponse, type NextRequest } from "next/server";
import { resolveAuthConfig, SESSION_COOKIE_NAME, verifySessionToken } from "../../../lib/auth";
import { getWebDatabase } from "../../../lib/db";
import { ensureDemoStoreSeeded } from "../../../lib/demo-seed";
import {
  listIncidentSummariesForStore,
  parseIncidentKindFilter,
  parseIncidentStatusFilter,
  type IncidentListFilters,
} from "../../../lib/incidents";

export async function GET(request: NextRequest): Promise<NextResponse> {
  const config = resolveAuthConfig();
  const rawToken = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  const session = verifySessionToken(rawToken, config.sessionSecret, Date.now());

  if (session === null) {
    return NextResponse.json({ ok: false, error: "Authentication required." }, { status: 401 });
  }

  const statusParam = request.nextUrl.searchParams.get("status");
  const kindParam = request.nextUrl.searchParams.get("kind");

  const parsedStatus = parseIncidentStatusFilter(statusParam);
  if (parsedStatus === null) {
    return NextResponse.json(
      { ok: false, error: `Invalid incident status filter: "${statusParam ?? ""}".` },
      { status: 400 },
    );
  }

  const parsedKind = parseIncidentKindFilter(kindParam);
  if (parsedKind === null) {
    return NextResponse.json(
      { ok: false, error: `Invalid incident kind filter: "${kindParam ?? ""}".` },
      { status: 400 },
    );
  }

  const { db, isLocalDemo } = await getWebDatabase();
  if (isLocalDemo) {
    await ensureDemoStoreSeeded(db, session.storeId, session.shopDomain);
  }

  const filters: IncidentListFilters = {
    ...(parsedStatus !== "all" ? { status: parsedStatus } : {}),
    ...(parsedKind !== "all" ? { kind: parsedKind } : {}),
  };

  const payload = await listIncidentSummariesForStore(db, session.storeId, filters);
  return NextResponse.json({ ok: true, ...payload }, { status: 200 });
}
