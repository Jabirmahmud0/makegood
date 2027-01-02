"use client";

import { useRouter } from "next/navigation";
import { useState, type ReactNode, type SyntheticEvent } from "react";

interface SignInFormProps {
  readonly defaultActorId: string;
  readonly defaultStoreId: string;
  readonly defaultShopDomain: string;
  readonly passcodeRequired: boolean;
  readonly misconfigured: boolean;
}

interface SignInErrorBody {
  readonly error?: unknown;
}

export function SignInForm({
  defaultActorId,
  defaultStoreId,
  defaultShopDomain,
  passcodeRequired,
  misconfigured,
}: SignInFormProps): ReactNode {
  const router = useRouter();
  const [actorId, setActorId] = useState(defaultActorId);
  const [storeId, setStoreId] = useState(defaultStoreId);
  const [shopDomain, setShopDomain] = useState(defaultShopDomain);
  const [passcode, setPasscode] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: SyntheticEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setErrorMessage(null);
    setSubmitting(true);

    try {
      const response = await fetch("/api/auth/sign-in", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          actorId,
          storeId,
          shopDomain,
          ...(passcodeRequired ? { passcode } : {}),
        }),
      });

      if (!response.ok) {
        let message = "Unable to sign in. Check your credentials and try again.";
        try {
          const data = (await response.json()) as SignInErrorBody;
          if (typeof data.error === "string" && data.error.length > 0) {
            message = data.error;
          }
        } catch {
          // Keep generic fallback message if server returned non-JSON.
        }
        setErrorMessage(message);
        return;
      }

      router.push("/");
      router.refresh();
    } catch {
      setErrorMessage("Network error while signing in. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form
      onSubmit={(event) => {
        void handleSubmit(event);
      }}
      className="space-y-5"
      aria-describedby={errorMessage !== null ? "sign-in-error" : undefined}
    >
      {misconfigured ? (
        <div
          role="alert"
          className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950"
        >
          Server authentication environment variables are not configured yet. Set{" "}
          <code className="font-mono text-xs">MAKEGOOD_SESSION_SECRET</code> and{" "}
          <code className="font-mono text-xs">MAKEGOOD_OPERATOR_PASSCODE</code> before signing in.
        </div>
      ) : null}

      {errorMessage !== null ? (
        <div
          id="sign-in-error"
          role="alert"
          className="rounded-lg border border-rose-300 bg-rose-50 px-4 py-3 text-sm font-medium text-rose-900"
        >
          {errorMessage}
        </div>
      ) : null}

      <div>
        <label htmlFor="actor-id" className="block text-sm font-medium text-slate-800">
          Operator handle
        </label>
        <input
          id="actor-id"
          name="actorId"
          type="text"
          autoComplete="username"
          required
          value={actorId}
          onChange={(event) => {
            setActorId(event.target.value);
          }}
          className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 shadow-xs placeholder:text-slate-400"
          placeholder="merchant_owner"
        />
        <p className="mt-1 text-xs text-slate-500">
          Recorded on every price confirmation and recovery approval audit event.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="store-id" className="block text-sm font-medium text-slate-800">
            Store ID
          </label>
          <input
            id="store-id"
            name="storeId"
            type="text"
            required
            value={storeId}
            onChange={(event) => {
              setStoreId(event.target.value);
            }}
            className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 font-mono text-sm text-slate-900 shadow-xs"
            placeholder="store_demo"
          />
        </div>

        <div>
          <label htmlFor="shop-domain" className="block text-sm font-medium text-slate-800">
            Store domain
          </label>
          <input
            id="shop-domain"
            name="shopDomain"
            type="text"
            required
            value={shopDomain}
            onChange={(event) => {
              setShopDomain(event.target.value);
            }}
            className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 font-mono text-sm text-slate-900 shadow-xs"
            placeholder="demo-store.myshopify.com"
          />
        </div>
      </div>

      {passcodeRequired ? (
        <div>
          <label htmlFor="passcode" className="block text-sm font-medium text-slate-800">
            Operator passcode
          </label>
          <input
            id="passcode"
            name="passcode"
            type="password"
            autoComplete="current-password"
            required
            value={passcode}
            onChange={(event) => {
              setPasscode(event.target.value);
            }}
            className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 shadow-xs"
          />
        </div>
      ) : (
        <p className="rounded-lg border border-teal-200 bg-teal-50/70 px-3.5 py-2.5 text-xs text-teal-900">
          Local demo mode is active (no{" "}
          <code className="font-mono">MAKEGOOD_OPERATOR_PASSCODE</code> set). Sessions are still
          HMAC-signed and scoped strictly to the selected store.
        </p>
      )}

      <button
        type="submit"
        disabled={submitting || misconfigured}
        className="w-full rounded-lg bg-teal-800 px-4 py-2.5 text-sm font-semibold text-white shadow-xs transition hover:bg-teal-900 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {submitting ? "Signing in..." : "Sign in to Makegood"}
      </button>
    </form>
  );
}
