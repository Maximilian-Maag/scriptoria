import { loadFrontendConfig } from "@scriptoria/config";

/**
 * Forwards one of the OIDC redirects to the control plane, server-side.
 *
 * The browser never talks to the control plane's own origin (NFR-01 and the
 * proxy's whole reason for existing): it hits `/api/oidc/…` on the frontend,
 * and this forwards the request with the cookies attached. Responses are passed
 * back verbatim — including every `Set-Cookie` (there are two on a successful
 * callback: the cleared state cookie and the session cookie) and the `Location`
 * of a 302, which is relative and therefore resolves against *this* origin.
 */
export async function forwardOidc(
  request: Request,
  backendPath: string,
  timeoutMs: number = loadFrontendConfig().PROXY_TIMEOUT_MS,
): Promise<Response> {
  const config = loadFrontendConfig();
  const target = new URL(backendPath, config.BACKEND_INTERNAL_URL);
  target.search = new URL(request.url).search;

  const headers = new Headers();
  const cookie = request.headers.get("cookie");
  if (cookie) headers.set("cookie", cookie);
  headers.set("accept", request.headers.get("accept") ?? "text/html");

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (cause) {
    console.error("oidc forward failed", { path: backendPath, cause });
    return Response.json(
      { error: { code: "upstream_unavailable", message: "The control plane is not reachable" } },
      { status: 502 },
    );
  }

  const responseHeaders = new Headers();
  upstream.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    // Hop-by-hop and fetch-managed headers; `set-cookie` is copied below from
    // the raw list so two cookies do not collapse into one comma-joined value.
    if (["connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding", "set-cookie"].includes(lower)) {
      return;
    }
    responseHeaders.append(key, value);
  });
  for (const cookieValue of upstream.headers.getSetCookie()) {
    responseHeaders.append("set-cookie", cookieValue);
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}
