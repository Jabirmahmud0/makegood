import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { AppHeader } from "../../components/AppHeader";
import { IncidentListView } from "../../components/IncidentListView";
import { getWebDatabase } from "../../lib/db";
import { ensureDemoStoreSeeded } from "../../lib/demo-seed";
import {
  listIncidentSummariesForStore,
  parseIncidentKindFilter,
  parseIncidentStatusFilter,
  type IncidentListFilters,
} from "../../lib/incidents";
import { getCurrentSession } from "../../lib/session";

export const dynamic = "force-dynamic";

interface SearchParamsRecord {
  readonly status?: string | string[];
  readonly kind?: string | string[];
}

function pickFirst(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function IncidentsPage({
  searchParams,
}: {
  readonly searchParams: Promise<SearchParamsRecord>;
}): Promise<ReactNode> {
  const session = await getCurrentSession();
  if (session === null) {
    redirect("/sign-in");
  }

  const resolvedParams = await searchParams;
  const parsedStatus = parseIncidentStatusFilter(pickFirst(resolvedParams.status)) ?? "all";
  const parsedKind = parseIncidentKindFilter(pickFirst(resolvedParams.kind)) ?? "all";

  const { db, isLocalDemo } = await getWebDatabase();
  if (isLocalDemo) {
    await ensureDemoStoreSeeded(db, session.storeId, session.shopDomain);
  }

  const filters: IncidentListFilters = {
    ...(parsedStatus !== "all" ? { status: parsedStatus } : {}),
    ...(parsedKind !== "all" ? { kind: parsedKind } : {}),
  };

  const data = await listIncidentSummariesForStore(db, session.storeId, filters);

  return (
    <div className="min-h-screen bg-slate-50">
      <AppHeader session={session} activeSection="incidents" />
      <IncidentListView
        basePath="/incidents"
        data={data}
        activeStatus={parsedStatus}
        activeKind={parsedKind}
        isLocalDemo={isLocalDemo}
      />
    </div>
  );
}
