import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { resolveAuthConfig } from "../../lib/auth";
import { getCurrentSession } from "../../lib/session";
import { SignInForm } from "./SignInForm";

export const dynamic = "force-dynamic";

export default async function SignInPage(): Promise<ReactNode> {
  const existingSession = await getCurrentSession();
  if (existingSession !== null) {
    redirect("/");
  }

  const config = resolveAuthConfig();

  return (
    <main
      id="main-content"
      className="flex min-h-screen flex-col items-center justify-center px-4 py-12"
    >
      <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-8 shadow-sm">
        <div className="mb-6">
          <p className="text-xs font-semibold tracking-widest text-teal-800 uppercase">Makegood</p>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-slate-950">
            Operator sign-in
          </h1>
          <p className="mt-1.5 text-sm text-slate-600">
            Every price confirmation and refund approval requires a signed-in person. AI agents
            never receive approval access.
          </p>
        </div>

        <SignInForm
          defaultActorId={config.defaultActorId}
          defaultStoreId={config.defaultStoreId}
          defaultShopDomain={config.defaultShopDomain}
          passcodeRequired={config.passcodeRequired}
          misconfigured={config.misconfiguredReason !== null}
        />
      </div>
    </main>
  );
}
