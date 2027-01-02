import Link from "next/link";
import type { ReactNode } from "react";
import type { SessionPayload } from "../lib/auth";

interface AppHeaderProps {
  readonly session: SessionPayload;
  readonly activeSection?: "incidents" | "incident-detail";
}

export function AppHeader({ session, activeSection = "incidents" }: AppHeaderProps): ReactNode {
  return (
    <header className="border-b border-slate-200 bg-white">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-6 py-4">
        <div className="flex items-center gap-6">
          <Link href="/" className="flex items-center gap-3 rounded-lg">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-teal-800 text-sm font-bold text-white">
              M
            </span>
            <div>
              <p className="text-sm font-semibold tracking-tight text-slate-950">Makegood</p>
              <p className="font-mono text-xs text-slate-500">{session.shopDomain}</p>
            </div>
          </Link>

          <nav aria-label="Primary navigation" className="flex items-center gap-1">
            <Link
              href="/incidents"
              aria-current={activeSection === "incidents" ? "page" : undefined}
              className={
                activeSection === "incidents"
                  ? "rounded-lg bg-slate-100 px-3 py-1.5 text-sm font-semibold text-slate-950"
                  : "rounded-lg px-3 py-1.5 text-sm font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-950"
              }
            >
              Incidents
            </Link>
          </nav>
        </div>

        <div className="flex items-center gap-4">
          <div className="text-right text-xs">
            <p className="font-medium text-slate-800">
              Signed in as <span className="font-mono">{session.actorId}</span>
            </p>
            <p className="text-slate-500">
              Store scope: <span className="font-mono">{session.storeId}</span>
            </p>
          </div>

          <form action="/api/auth/sign-out" method="post">
            <button
              type="submit"
              className="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 transition hover:bg-slate-100"
            >
              Sign out
            </button>
          </form>
        </div>
      </div>
    </header>
  );
}
