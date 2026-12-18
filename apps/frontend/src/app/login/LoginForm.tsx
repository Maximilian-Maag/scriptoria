"use client";

import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { ApiFailure, api } from "@/lib/api";

/**
 * FA-01 — the two ways in. Password credentials against the directory, and —
 * only when the deployment configured it (FA-01.2) — single sign-on through the
 * configured OIDC provider. Either way the session and its groups are built by
 * the control plane from the directory; this component holds no token.
 */
export function LoginForm({ oidc, initialError }: { oidc: { label: string } | null; initialError: string | null }) {
  const router = useRouter();
  const client = useQueryClient();

  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(initialError);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setError(null);

    try {
      await api.login({ username, password });
      // Everything held about the previous session goes, rather than being
      // merged: FA-02.2 rebuilds the entitlements from the directory at every
      // login, and a cached area list would outlive that.
      client.clear();
      router.replace("/");
    } catch (cause) {
      setError(
        cause instanceof ApiFailure ? cause.message : "Could not sign in. Please try again.",
      );
      setBusy(false);
    }
  };

  return (
    /* The page's main landmark. Without one a reader arriving here — signed
       out, which is everybody's first page — has nothing to skip to and no
       landmark to name; `landmark-one-main` is what NFR-23's gate asks for. */
    <main className="flex h-full items-center justify-center p-6">
      <div className="w-full max-w-sm">
        <div className="mb-7">
          <h1 className="text-lg font-semibold tracking-tight text-ink">Scriptoria</h1>
          <p className="mt-1 text-[13px] text-ink-muted">
            Sign in with your directory account.
          </p>
        </div>

        <form
          onSubmit={(event) => void submit(event)}
          className="rounded-[var(--radius-panel)] border border-line bg-surface p-6"
        >
          <label className="block">
            <span className="text-xs font-medium text-ink">Username</span>
            <input
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              autoComplete="username"
              /* The one field on the page, and the reason somebody is here.
                 `no-autofocus` is right in general and wrong here. */
              // eslint-disable-next-line jsx-a11y/no-autofocus
              autoFocus
              required
              className="mt-1.5 w-full rounded-[var(--radius-control)] border border-line bg-canvas px-3 py-2 text-[13px] text-ink placeholder:text-ink-faint"
            />
          </label>

          <label className="mt-4 block">
            <span className="text-xs font-medium text-ink">Password</span>
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              required
              className="mt-1.5 w-full rounded-[var(--radius-control)] border border-line bg-canvas px-3 py-2 text-[13px] text-ink"
            />
          </label>

          {error ? (
            <p
              role="alert"
              className="mt-4 rounded-[var(--radius-control)] bg-modifies-quiet px-3 py-2 text-xs text-modifies"
            >
              {error}
            </p>
          ) : null}

          <button
            type="submit"
            disabled={busy}
            className="mt-5 w-full rounded-[var(--radius-control)] bg-accent px-3 py-2 text-[13px] font-medium text-ink-inverse hover:bg-accent-hover disabled:opacity-60"
          >
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </form>

        {oidc ? (
          <div className="mt-4">
            <a
              href="/api/oidc/start"
              className="block w-full rounded-[var(--radius-control)] border border-line bg-surface px-3 py-2 text-center text-[13px] font-medium text-ink hover:border-accent"
            >
              Sign in with {oidc.label}
            </a>
          </div>
        ) : null}
      </div>
    </main>
  );
}
