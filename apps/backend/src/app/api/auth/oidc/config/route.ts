import type { OidcConfigResponse } from "@scriptoria/contracts";
import { loadBackendConfig } from "@scriptoria/config";
import { oidcSettings } from "@/lib/auth/oidc";

export const dynamic = "force-dynamic";

/**
 * FA-01.2 — what the login page needs to know before rendering: whether this
 * deployment offers OIDC and what it calls the provider. No provider settings
 * (issuer, client id) are exposed — the browser never talks to the provider
 * directly, only through the control plane's start route.
 */
export async function GET(): Promise<Response> {
  const settings = oidcSettings(loadBackendConfig());
  const body: OidcConfigResponse = settings
    ? { enabled: true, label: settings.label }
    : { enabled: false, label: "" };
  return Response.json(body);
}
