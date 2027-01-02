import type { IncidentKind, IncidentStatus } from "@makegood/db";
import Link from "next/link";
import type { ReactNode } from "react";
import { formatMoney, formatUtcWindow } from "../lib/format";
import {
  VALID_INCIDENT_KINDS,
  VALID_INCIDENT_STATUSES,
  type IncidentListResponse,
} from "../lib/incidents";
import { IncidentKindBadge, IncidentStatusBadge } from "./IncidentBadges";

interface IncidentListViewProps {
  readonly basePath: "/" | "/incidents";
  readonly data: IncidentListResponse;
  readonly activeStatus: IncidentStatus | "all";
  readonly activeKind: IncidentKind | "all";
  readonly isLocalDemo: boolean;
}

const STATUS_LABELS: Readonly<Record<IncidentStatus | "all", string>> = {
  all: "All",
  suggested: "Suggested",
  confirmed: "Confirmed",
  approved: "Approved",
  recovering: "Recovering",
  completed: "Completed",
  dismissed: "Dismissed",
};

const KIND_LABELS: Readonly<Record<IncidentKind | "all", string>> = {
  all: "All kinds",
  overcharge: "Overcharge",
  undercharge: "Undercharge",
  mixed: "Mixed",
};

function buildFilterHref(
  basePath: "/" | "/incidents",
  status: IncidentStatus | "all",
  kind: IncidentKind | "all",
): string {
  const params = new URLSearchParams();
  if (status !== "all") {
    params.set("status", status);
  }
  if (kind !== "all") {
    params.set("kind", kind);
  }
  const query = params.toString();
  return query.length > 0 ? `${basePath}?${query}` : basePath;
}

export function IncidentListView({
  basePath,
  data,
  activeStatus,
  activeKind,
  isLocalDemo,
}: IncidentListViewProps): ReactNode {
  const { summary, incidents } = data;
  const hasActiveFilters = activeStatus !== "all" || activeKind !== "all";

  const confirmedOwedDisplay = summary.hasMixedCurrencies
    ? "Mixed currencies"
    : summary.totalConfirmedOwed !== null
      ? formatMoney(summary.totalConfirmedOwed)
      : "$0.00";

  return (
    <main id="main-content" className="mx-auto max-w-6xl px-6 py-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-semibold tracking-widest text-teal-800 uppercase">
            Incident Recovery
          </p>
          <h1 className="mt-1.5 text-2xl font-semibold tracking-tight text-slate-950">
            Price incidents
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Review unusual price changes, confirm intended prices, and inspect affected orders
            before approving any refund.
          </p>
        </div>

        {isLocalDemo ? (
          <p className="rounded-lg border border-teal-200 bg-teal-50 px-3 py-1.5 text-xs font-medium text-teal-950">
            Simulated store data running on local PostgreSQL (PGlite)
          </p>
        ) : null}
      </div>

      {/* Summary metrics strip */}
      <dl
        aria-label="Incident summary metrics"
        className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4"
      >
        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs">
          <dt className="text-xs font-medium text-slate-500">Matching incidents</dt>
          <dd className="mt-1.5 text-2xl font-semibold tracking-tight text-slate-950 tabular-nums">
            {summary.totalIncidents}
          </dd>
          <p className="mt-1 text-xs text-slate-500">
            {summary.awaitingConfirmation} awaiting confirmation
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs">
          <dt className="text-xs font-medium text-slate-500">Confirmed affected orders</dt>
          <dd className="mt-1.5 text-2xl font-semibold tracking-tight text-slate-950 tabular-nums">
            {summary.totalConfirmedOrders}
          </dd>
          <p className="mt-1 text-xs text-slate-500">
            {summary.totalPossibleOnlyOrders > 0
              ? `+ ${String(summary.totalPossibleOnlyOrders)} possible (uncertain edge)`
              : "No uncertain-edge orders"}
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs">
          <dt className="text-xs font-medium text-slate-500">Confirmed customer overcharge</dt>
          <dd className="mt-1.5 text-2xl font-semibold tracking-tight text-slate-950 tabular-nums">
            {confirmedOwedDisplay}
          </dd>
          <p className="mt-1 text-xs text-slate-500">Exact integer minor-unit sum</p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs">
          <dt className="text-xs font-medium text-slate-500">Orders flagged for review</dt>
          <dd className="mt-1.5 text-2xl font-semibold tracking-tight text-slate-950 tabular-nums">
            {summary.totalNeedsReviewOrders}
          </dd>
          <p className="mt-1 text-xs text-slate-500">
            Unallocated refunds or order changes require human sign-off
          </p>
        </div>
      </dl>

      {/* Keyboard-accessible URL filter controls */}
      <section
        aria-label="Filter incidents"
        className="mt-6 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white px-4 py-3"
      >
        <div
          className="flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label="Status filter"
        >
          {(["all", ...VALID_INCIDENT_STATUSES] as const).map((statusOption) => {
            const isActive = activeStatus === statusOption;
            return (
              <Link
                key={statusOption}
                href={buildFilterHref(basePath, statusOption, activeKind)}
                aria-current={isActive ? "true" : undefined}
                className={
                  isActive
                    ? "rounded-lg bg-teal-800 px-3 py-1.5 text-xs font-semibold text-white"
                    : "rounded-lg px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100"
                }
              >
                {STATUS_LABELS[statusOption]}
              </Link>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Kind filter">
          {(["all", ...VALID_INCIDENT_KINDS] as const).map((kindOption) => {
            const isActive = activeKind === kindOption;
            return (
              <Link
                key={kindOption}
                href={buildFilterHref(basePath, activeStatus, kindOption)}
                aria-current={isActive ? "true" : undefined}
                className={
                  isActive
                    ? "rounded-lg border border-slate-900 bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white"
                    : "rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50"
                }
              >
                {KIND_LABELS[kindOption]}
              </Link>
            );
          })}
        </div>
      </section>

      {/* Incident table or empty state */}
      <section aria-label="Incidents list" className="mt-6">
        {incidents.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-12 text-center">
            <h2 className="text-base font-semibold text-slate-900">No matching incidents</h2>
            <p className="mt-1.5 text-sm text-slate-600">
              {hasActiveFilters
                ? "Try clearing your status or kind filters to see all incidents for this store."
                : "No unusual price changes have been detected for this store yet."}
            </p>
            {hasActiveFilters ? (
              <div className="mt-4">
                <Link
                  href={basePath}
                  className="inline-flex rounded-lg bg-teal-800 px-4 py-2 text-xs font-semibold text-white transition hover:bg-teal-900"
                >
                  Clear filters
                </Link>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-white shadow-2xs">
            <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold tracking-wide text-slate-600 uppercase">
                <tr>
                  <th scope="col" className="px-5 py-3.5">
                    Incident
                  </th>
                  <th scope="col" className="px-4 py-3.5">
                    Status
                  </th>
                  <th scope="col" className="px-4 py-3.5">
                    Exposure window (UTC)
                  </th>
                  <th scope="col" className="px-4 py-3.5">
                    Affected orders
                  </th>
                  <th scope="col" className="px-4 py-3.5 text-right">
                    Customer owed / Merchant loss
                  </th>
                  <th scope="col" className="px-5 py-3.5 text-right">
                    Action
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 bg-white">
                {incidents.map((incident) => (
                  <tr key={incident.id} className="transition hover:bg-slate-50/70">
                    <td className="px-5 py-4 align-top">
                      <div className="flex flex-wrap items-center gap-2">
                        <IncidentKindBadge kind={incident.kind} />
                        <span className="font-mono text-xs text-slate-500">{incident.id}</span>
                      </div>
                      <p className="mt-1.5 font-medium text-slate-950">{incident.title}</p>
                      <p className="mt-1 text-xs text-slate-500">
                        {incident.affectedVariantCount}{" "}
                        {incident.affectedVariantCount === 1 ? "variant" : "variants"}
                        {incident.confirmedBy !== null
                          ? ` · Confirmed by ${incident.confirmedBy}`
                          : " · Needs human confirmation"}
                      </p>
                    </td>

                    <td className="px-4 py-4 align-top whitespace-nowrap">
                      <IncidentStatusBadge status={incident.status} />
                      {incident.hasUncertainEdge ? (
                        <p className="mt-1.5 text-xs font-medium text-amber-800">
                          Uncertain timing edge
                        </p>
                      ) : null}
                    </td>

                    <td className="px-4 py-4 align-top font-mono text-xs text-slate-700 whitespace-nowrap">
                      {formatUtcWindow(incident.exposureStartMs, incident.exposureEndMs)}
                    </td>

                    <td className="px-4 py-4 align-top whitespace-nowrap">
                      <p className="font-semibold text-slate-900 tabular-nums">
                        {incident.confirmedOrderCount} confirmed
                      </p>
                      {incident.possibleOnlyOrderCount > 0 ? (
                        <p className="mt-0.5 text-xs text-amber-800 tabular-nums">
                          +{incident.possibleOnlyOrderCount} possible
                        </p>
                      ) : null}
                      {incident.needsReviewOrderCount > 0 ? (
                        <p className="mt-0.5 text-xs text-slate-500 tabular-nums">
                          {incident.needsReviewOrderCount} need review
                        </p>
                      ) : null}
                    </td>

                    <td className="px-4 py-4 text-right align-top whitespace-nowrap tabular-nums">
                      {incident.kind === "undercharge" ? (
                        <>
                          <p className="font-semibold text-slate-950">
                            {formatMoney(incident.confirmedOwed)} refund
                          </p>
                          <p className="mt-0.5 text-xs text-slate-600">
                            {formatMoney(incident.totalMerchantLoss)} merchant loss
                          </p>
                        </>
                      ) : (
                        <>
                          <p className="font-semibold text-slate-950">
                            {formatMoney(incident.confirmedOwed)}
                          </p>
                          <p className="mt-0.5 text-xs text-slate-500">
                            {incident.possibleAdditionalOwed.amount > 0
                              ? `+${formatMoney(incident.possibleAdditionalOwed)} possible`
                              : incident.totalMerchantLoss.amount > 0
                                ? `${formatMoney(incident.totalMerchantLoss)} merchant loss`
                                : "Confirmed refund total"}
                          </p>
                        </>
                      )}
                    </td>

                    <td className="px-5 py-4 text-right align-top whitespace-nowrap">
                      <Link
                        href={`/incidents/${encodeURIComponent(incident.id)}`}
                        className="inline-flex rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 transition hover:bg-slate-100"
                      >
                        Inspect
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  );
}
