import { loadBackendConfig } from "@scriptoria/config";
import {
  buildAuthorizationUrl,
  createFlowState,
  fetchMetadata,
  oidcSettings,
  oidcStateCookie,
} from "@/lib/auth/oidc";

export const dynamic = "force-dynamic";

/** Redirects to the login page with a slug the page can turn into a sentence. */
function toLogin(slug: string, cookie?: string): Response {
  const headers = new Headers();
  headers.set("location", `/login?oidc_error=${encodeURIComponent(slug)}`);
  headers.set("cache-control", "no-store");
  if (cookie) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}

/**
 * FA-01.2 — begins the Authorization Code + PKCE flow.
 *
 * State, nonce and the PKCE verifier go into a short-lived httpOnly cookie and
 * nowhere else; the redirect carries only the state and the S256 challenge.
 */
export async function GET(): Promise<Response> {
  const settings = oidcSettings(loadBackendConfig());
  if (!settings) {
    return Response.json(
      { error: { code: "not_found", message: "Single sign-on is not configured" } },
      { status: 404 },
    );
  }

  try {
    const metadata = await fetchMetadata(settings.issuer);
    const flow = createFlowState();
    const headers = new Headers();
    headers.set("location", buildAuthorizationUrl(settings, metadata, flow));
    headers.set("cache-control", "no-store");
    headers.append("set-cookie", oidcStateCookie(settings, flow));
    return new Response(null, { status: 302, headers });
  } catch (cause) {
    console.error(
      "oidc start failed",
      cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause),
    );
    return toLogin("unavailable");
  }
}
