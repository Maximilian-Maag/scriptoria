import { loadBackendConfig } from "@scriptoria/config";
import { clientIp } from "@/lib/http";
import {
  OidcError,
  clearedOidcStateCookie,
  exchangeCodeForIdentity,
  oidcSettings,
  oidcStateFromCookieHeader,
  secretsMatch,
  type OidcSettings,
} from "@/lib/auth/oidc";
import { sessionCookie } from "@/lib/auth/session";
import { loginWithOidc } from "@/lib/services/authService";

export const dynamic = "force-dynamic";

/**
 * A failure on the way back from the provider always lands on the login page
 * with a short slug and the state cookie cleared — never with the provider's
 * own error text, which is a caller-controlled string on a page that is,
 * by definition, reached by someone who is not signed in yet.
 */
function toLogin(settings: OidcSettings, slug: string): Response {
  const headers = new Headers();
  headers.set("location", `/login?oidc_error=${encodeURIComponent(slug)}`);
  headers.set("cache-control", "no-store");
  headers.append("set-cookie", clearedOidcStateCookie(settings));
  return new Response(null, { status: 302, headers });
}

/**
 * FA-01.2 — the redirect target of the Authorization Code flow.
 *
 * The order is the security: state (cookie vs query, constant-time) before the
 * code is redeemed; `state`/`nonce`/PKCE verifier read from the cookie the
 * start route set, never from the query; the `id_token` verified (signature,
 * `iss`, `aud`, `exp`, `nonce`) before its claims are read; and the username it
 * names resolved against the directory inside `loginWithOidc`. A session is
 * minted only when every one of those holds.
 */
export async function GET(request: Request): Promise<Response> {
  const settings = oidcSettings(loadBackendConfig());
  if (!settings) {
    return Response.json(
      { error: { code: "not_found", message: "Single sign-on is not configured" } },
      { status: 404 },
    );
  }

  const url = new URL(request.url);
  const params = url.searchParams;

  const expected = oidcStateFromCookieHeader(request.headers.get("cookie"), settings);
  const returnedState = params.get("state");
  if (!expected || !returnedState || !secretsMatch(expected.state, returnedState)) {
    console.error("oidc callback refused: state did not match the cookie");
    return toLogin(settings, "state");
  }

  const providerError = params.get("error");
  if (providerError) {
    console.error("oidc callback refused by the provider", { error: providerError });
    return toLogin(settings, "provider");
  }

  const code = params.get("code");
  if (!code) return toLogin(settings, "provider");

  let identity;
  try {
    identity = await exchangeCodeForIdentity({
      settings,
      code,
      codeVerifier: expected.codeVerifier,
      nonce: expected.nonce,
    });
  } catch (cause) {
    console.error(
      "oidc callback: token exchange or verification failed",
      cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause),
    );
    return toLogin(settings, cause instanceof OidcError && cause.code === "claims" ? "token" : "unavailable");
  }

  const result = await loginWithOidc(identity, { sourceIp: clientIp(request) });
  if (!result.ok) {
    return toLogin(settings, result.code === "upstream_unavailable" ? "unavailable" : "sign_in_failed");
  }

  const headers = new Headers();
  headers.set("location", "/");
  headers.set("cache-control", "no-store");
  headers.append("set-cookie", clearedOidcStateCookie(settings));
  // Same cookie and lifetime as the password login: the browser holds an
  // opaque id, never a token.
  headers.append("set-cookie", sessionCookie(result.value.session.id));
  return new Response(null, { status: 302, headers });
}
