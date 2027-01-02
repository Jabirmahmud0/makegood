import type { IncidentKind, IncidentStatus } from "@makegood/db";
import type { ReactNode } from "react";

const STATUS_STYLES: Readonly<
  Record<IncidentStatus, { readonly label: string; readonly classes: string }>
> = {
  suggested: {
    label: "Suggested",
    classes: "border-amber-300 bg-amber-50 text-amber-950",
  },
  confirmed: {
    label: "Confirmed",
    classes: "border-teal-300 bg-teal-50 text-teal-950",
  },
  approved: {
    label: "Approved",
    classes: "border-sky-300 bg-sky-50 text-sky-950",
  },
  recovering: {
    label: "Recovering",
    classes: "border-indigo-300 bg-indigo-50 text-indigo-950",
  },
  completed: {
    label: "Completed",
    classes: "border-emerald-300 bg-emerald-50 text-emerald-950",
  },
  dismissed: {
    label: "Dismissed",
    classes: "border-slate-300 bg-slate-100 text-slate-700",
  },
};

const KIND_STYLES: Readonly<
  Record<IncidentKind, { readonly label: string; readonly classes: string }>
> = {
  overcharge: {
    label: "Overcharge",
    classes: "border-rose-200 bg-rose-50 text-rose-900",
  },
  undercharge: {
    label: "Undercharge",
    classes: "border-slate-300 bg-slate-100 text-slate-800",
  },
  mixed: {
    label: "Mixed",
    classes: "border-violet-200 bg-violet-50 text-violet-900",
  },
};

export function IncidentStatusBadge({ status }: { readonly status: IncidentStatus }): ReactNode {
  const style = STATUS_STYLES[status];
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold ${style.classes}`}
    >
      {style.label}
    </span>
  );
}

export function IncidentKindBadge({ kind }: { readonly kind: IncidentKind }): ReactNode {
  const style = KIND_STYLES[kind];
  return (
    <span
      className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium ${style.classes}`}
    >
      {style.label}
    </span>
  );
}
