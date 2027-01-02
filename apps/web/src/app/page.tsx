import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { getCurrentSession } from "../lib/session";

export const dynamic = "force-dynamic";

export default async function DashboardHomePage(): Promise<ReactNode> {
  const session = await getCurrentSession();
  if (session === null) {
    redirect("/sign-in");
  }

  const expiresIso = new Date(session.expiresAtMs).toISOString();

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-4 px-6 py-4">
          <div className="flex items-center gap-3">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-teal-800 text-sm font-bold text-white">
              M
            </span>
            <div>
              <p className="text-sm font-semibold tracking-tight text-slate-950">Makegood</p>
              <p className="font-mono text-xs text-slate-500">{session.shopDomain}</p>
            </div>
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

      <main id="main-content" className="mx-auto max-w-5xl px-6 py-10">
        <div className="rounded-2xl border border-slate-200 bg-white p-8 shadow-xs">
          <p className="text-xs font-semibold tracking-widest text-teal-800 uppercase">
            Incident Recovery Workspace
          </p>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-slate-950">
            Store dashboard ready
          </h1>
          <p className="mt-2 max-w-2xl text-sm text-slate-600">
            Your session is verified and locked to{" "}
            <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-900">
              {session.storeId}
            </code>
            . All incident views, price confirmations, and recovery plan approvals will be audited
            under{" "}
            <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-900">
              {session.actorId}
            </code>
            .
          </p>

          <dl className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
              <dt className="text-xs font-medium text-slate-500">Tenant isolation</dt>
              <dd className="mt-1 font-mono text-sm font-semibold text-slate-900">
                {session.storeId}
              </dd>
            </div>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
              <dt className="text-xs font-medium text-slate-500">Approval identity</dt>
              <dd className="mt-1 font-mono text-sm font-semibold text-slate-900">
                {session.actorId}
              </dd>
            </div>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
              <dt className="text-xs font-medium text-slate-500">Session expires (UTC)</dt>
              <dd className="mt-1 font-mono text-xs font-medium text-slate-800">{expiresIso}</dd>
            </div>
          </dl>
        </div>
      </main>
    </div>
  );
}
