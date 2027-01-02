import { createMoney, type Money } from "@makegood/core";
import {
  listAffectedOrdersForIncident,
  listIncidentsForStore,
  type IncidentKind,
  type IncidentRow,
  type IncidentStatus,
  type MakegoodDb,
} from "@makegood/db";

export const VALID_INCIDENT_STATUSES: readonly IncidentStatus[] = [
  "suggested",
  "confirmed",
  "approved",
  "recovering",
  "completed",
  "dismissed",
];

export const VALID_INCIDENT_KINDS: readonly IncidentKind[] = ["overcharge", "undercharge", "mixed"];

export interface IncidentListFilters {
  readonly status?: IncidentStatus;
  readonly kind?: IncidentKind;
}

export interface IncidentListItem {
  readonly id: string;
  readonly storeId: string;
  readonly title: string;
  readonly status: IncidentStatus;
  readonly kind: IncidentKind;
  readonly currency: string;
  readonly affectedVariantCount: number;
  readonly exposureStartMs: number | null;
  readonly exposureEndMs: number | null;
  readonly hasUncertainEdge: boolean;
  readonly confirmedOrderCount: number;
  readonly possibleOnlyOrderCount: number;
  readonly needsReviewOrderCount: number;
  readonly confirmedOwed: Money;
  readonly possibleAdditionalOwed: Money;
  readonly totalMerchantLoss: Money;
  readonly confirmedBy: string | null;
  readonly confirmedAtMs: number | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface IncidentListSummary {
  readonly totalIncidents: number;
  readonly openIncidents: number;
  readonly awaitingConfirmation: number;
  readonly totalConfirmedOrders: number;
  readonly totalPossibleOnlyOrders: number;
  readonly totalNeedsReviewOrders: number;
  readonly currency: string | null;
  readonly hasMixedCurrencies: boolean;
  readonly totalConfirmedOwed: Money | null;
  readonly totalMerchantLoss: Money | null;
}

export interface IncidentListResponse {
  readonly storeId: string;
  readonly filters: IncidentListFilters;
  readonly summary: IncidentListSummary;
  readonly incidents: readonly IncidentListItem[];
}

export function parseIncidentStatusFilter(
  raw: string | null | undefined,
): IncidentStatus | "all" | null {
  if (raw === undefined || raw === null || raw.trim() === "" || raw === "all") {
    return "all";
  }
  const match = VALID_INCIDENT_STATUSES.find((status) => status === raw);
  return match ?? null;
}

export function parseIncidentKindFilter(
  raw: string | null | undefined,
): IncidentKind | "all" | null {
  if (raw === undefined || raw === null || raw.trim() === "" || raw === "all") {
    return "all";
  }
  const match = VALID_INCIDENT_KINDS.find((kind) => kind === raw);
  return match ?? null;
}

function readWindowBounds(incident: IncidentRow): {
  readonly exposureStartMs: number | null;
  readonly exposureEndMs: number | null;
  readonly hasUncertainEdge: boolean;
} {
  let minStart: number | null = null;
  let maxEnd: number | null = null;
  let anyOpen = false;
  let hasUncertainEdge = false;

  for (const rawWindow of incident.exposureWindowsJson) {
    const validFrom = rawWindow["validFrom"] as Record<string, unknown> | undefined;
    const validTo = rawWindow["validTo"] as Record<string, unknown> | null | undefined;
    const uncertainRanges = rawWindow["uncertainRanges"];

    if (Array.isArray(uncertainRanges) && uncertainRanges.length > 0) {
      hasUncertainEdge = true;
    }

    const startCandidate =
      typeof validFrom?.["earliestMs"] === "number" ? validFrom["earliestMs"] : null;
    if (startCandidate !== null && (minStart === null || startCandidate < minStart)) {
      minStart = startCandidate;
    }

    if (validTo === null || validTo === undefined) {
      anyOpen = true;
    } else {
      const endCandidate = typeof validTo["latestMs"] === "number" ? validTo["latestMs"] : null;
      if (endCandidate !== null && (maxEnd === null || endCandidate > maxEnd)) {
        maxEnd = endCandidate;
      }
    }
  }

  return {
    exposureStartMs: minStart,
    exposureEndMs: anyOpen ? null : maxEnd,
    hasUncertainEdge,
  };
}

/**
 * Queries incidents strictly scoped to `storeId` and computes exact integer-money summaries
 * across affected orders for each incident.
 */
export async function listIncidentSummariesForStore(
  db: MakegoodDb,
  storeId: string,
  filters: IncidentListFilters = {},
): Promise<IncidentListResponse> {
  const rows = await listIncidentsForStore(
    db,
    storeId,
    filters.status !== undefined ? { status: filters.status } : {},
  );

  const filteredRows =
    filters.kind !== undefined ? rows.filter((row) => row.kind === filters.kind) : rows;

  const items: IncidentListItem[] = [];

  for (const incident of filteredRows) {
    const orders = await listAffectedOrdersForIncident(db, storeId, incident.id);

    let confirmedOrderCount = 0;
    let possibleOnlyOrderCount = 0;
    let needsReviewOrderCount = 0;
    let confirmedOwedAmount = 0;
    let possibleAdditionalAmount = 0;
    let totalMerchantLossAmount = 0;

    for (const order of orders) {
      if (order.highestConfidence === "confirmed") {
        confirmedOrderCount += 1;
      } else {
        possibleOnlyOrderCount += 1;
      }
      if (order.needsReview) {
        needsReviewOrderCount += 1;
      }
      confirmedOwedAmount += order.confirmedOwed.amount;
      possibleAdditionalAmount += order.possibleAdditionalOwed.amount;
      totalMerchantLossAmount += order.totalMerchantLoss.amount;
    }

    const bounds = readWindowBounds(incident);
    items.push({
      id: incident.id,
      storeId: incident.storeId,
      title: incident.title,
      status: incident.status,
      kind: incident.kind,
      currency: incident.currency,
      affectedVariantCount: Object.keys(incident.intendedPricesJson).length,
      exposureStartMs: bounds.exposureStartMs,
      exposureEndMs: bounds.exposureEndMs,
      hasUncertainEdge: bounds.hasUncertainEdge,
      confirmedOrderCount,
      possibleOnlyOrderCount,
      needsReviewOrderCount,
      confirmedOwed: createMoney(confirmedOwedAmount, incident.currency),
      possibleAdditionalOwed: createMoney(possibleAdditionalAmount, incident.currency),
      totalMerchantLoss: createMoney(totalMerchantLossAmount, incident.currency),
      confirmedBy: incident.confirmedBy,
      confirmedAtMs: incident.confirmedAt?.getTime() ?? null,
      createdAtMs: incident.createdAt.getTime(),
      updatedAtMs: incident.updatedAt.getTime(),
    });
  }

  let openIncidents = 0;
  let awaitingConfirmation = 0;
  let totalConfirmedOrders = 0;
  let totalPossibleOnlyOrders = 0;
  let totalNeedsReviewOrders = 0;

  const currencies = new Set<string>();
  let totalConfirmedOwedAmount = 0;
  let totalMerchantLossAmount = 0;

  for (const item of items) {
    if (item.status !== "completed" && item.status !== "dismissed") {
      openIncidents += 1;
    }
    if (item.status === "suggested") {
      awaitingConfirmation += 1;
    }
    totalConfirmedOrders += item.confirmedOrderCount;
    totalPossibleOnlyOrders += item.possibleOnlyOrderCount;
    totalNeedsReviewOrders += item.needsReviewOrderCount;
    currencies.add(item.currency);
    totalConfirmedOwedAmount += item.confirmedOwed.amount;
    totalMerchantLossAmount += item.totalMerchantLoss.amount;
  }

  const hasMixedCurrencies = currencies.size > 1;
  const singleCurrency = currencies.size === 1 ? ([...currencies][0] ?? null) : null;

  return {
    storeId,
    filters,
    summary: {
      totalIncidents: items.length,
      openIncidents,
      awaitingConfirmation,
      totalConfirmedOrders,
      totalPossibleOnlyOrders,
      totalNeedsReviewOrders,
      currency: singleCurrency,
      hasMixedCurrencies,
      totalConfirmedOwed:
        singleCurrency !== null ? createMoney(totalConfirmedOwedAmount, singleCurrency) : null,
      totalMerchantLoss:
        singleCurrency !== null ? createMoney(totalMerchantLossAmount, singleCurrency) : null,
    },
    incidents: items,
  };
}
