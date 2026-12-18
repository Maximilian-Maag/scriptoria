import { loadFrontendConfig } from "@scriptoria/config";
import type { OidcConfigResponse } from "@scriptoria/contracts";
import { LoginForm } from "./LoginForm";

export const dynamic = "force-dynamic";

/**
 * The slugs the control plane appends to `/login?oidc_error=…` when a sign-in
 * attempt fails on the way back from the provider. One sentence each, and no
 * provider-supplied text: the query parameter is caller-controlled.
 */
function oidcErrorMessage(slug: string | undefined): string | null {
  switch (slug) {
    case undefined:
    case "":
      return null;
    case "state":
    case "provider":
    case "token":
    case "sign_in_failed":
      return "Single sign-on did not complete. Please try again.";
    case "unavailable":
    case "disabled":
      return "Single sign-on is not reachable right now. Try again or use your directory account.";
    default:
      return "Single sign-on did not complete. Please try again.";
  }
}

/**
 * FA-01.2 — asks the control plane whether OIDC is configured before rendering,
 * so the button appears only where the deployment actually offers it. A backend
 * that is down renders the password form only; it must not be a blank page.
 */
export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ oidc_error?: string }>;
}) {
  const { oidc_error } = await searchParams;

  let oidc: { label: string } | null = null;
  try {
    const response = await fetch(`${loadFrontendConfig().BACKEND_INTERNAL_URL}/api/auth/oidc/config`, {
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
    });
    if (response.ok) {
      const body = (await response.json()) as OidcConfigResponse;
      if (body.enabled) oidc = { label: body.label };
    }
  } catch {
    // Password login still works without the control plane's config answer
    // only if the control plane is up; a failed lookup simply hides the button.
  }

  return <LoginForm oidc={oidc} initialError={oidcErrorMessage(oidc_error)} />;
}
