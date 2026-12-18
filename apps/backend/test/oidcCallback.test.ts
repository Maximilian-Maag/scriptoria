import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * FA-01.2, NFR-02 — the two redirect routes, end to end against a real
 * (local) provider: the start route sets the state cookie and sends state,
 * nonce and the PKCE challenge; the callback checks the cookie's state, redeems
 * the code with the verifier, verifies the signed id_token, and only then calls
 * the directory-backed login. Every refusal leaves the login page with a slug
 * and no session cookie.
 *
 * The auth service is mocked here because what this file is about is the route's
 * own order of checks; `loginWithOidc` itself is covered by the service tests
 * against the database and directory.
 */

const loginWithOidc = vi.fn();
vi.mock("@/lib/services/authService", () => ({ loginWithOidc }));

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KID = "route-test-key";
const jwk = {
  ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
  kid: KID,
  alg: "RS256",
  use: "sig",
};

let provider: Server;
let providerUrl = "";
let expectedChallenge = "";
let tokenRequests: URLSearchParams[] = [];
let tokenBodyOverride: Record<string, unknown> | null = null;

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function signToken(claims: Record<string, unknown>, kid = KID): string {
  const input = `${b64({ alg: "RS256", typ: "JWT", kid })}.${b64(claims)}`;
  return `${input}.${sign("sha256", Buffer.from(input), privateKey).toString("base64url")}`;
}

function tokenFor(nonce: string): string {
  const now = Math.floor(Date.now() / 1000);
  return signToken({
    iss: providerUrl,
    sub: "oidc-subject-1",
    aud: "scriptoria-client",
    exp: now + 300,
    iat: now,
    nonce,
    preferred_username: "admin.branch",
  });
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    request.on("data", (chunk) => (data += chunk));
    request.on("end", () => resolve(data));
  });
}

function json(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(payload)),
  });
  response.end(payload);
}

type RouteHandlers = {
  config: { GET: () => Promise<Response> };
  start: { GET: () => Promise<Response> };
  callback: { GET: (request: Request) => Promise<Response> };
};
let routes: RouteHandlers;

beforeAll(async () => {
  provider = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/.well-known/openid-configuration") {
      json(response, 200, {
        issuer: providerUrl,
        authorization_endpoint: `${providerUrl}/authorize`,
        token_endpoint: `${providerUrl}/token`,
        jwks_uri: `${providerUrl}/jwks`,
      });
      return;
    }
    if (url.pathname === "/jwks") {
      json(response, 200, { keys: [jwk] });
      return;
    }
    if (url.pathname === "/token" && request.method === "POST") {
      const body = new URLSearchParams(await readBody(request));
      tokenRequests.push(body);
      if (tokenBodyOverride) {
        json(response, tokenBodyOverride["status"] === 400 ? 400 : 200, tokenBodyOverride["body"]);
        return;
      }
      const verifier = body.get("code_verifier") ?? "";
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const nonce = (tokenBodyOverride?.["nonce"] as string | undefined) ?? lastNonce;
      if (challenge !== expectedChallenge) {
        json(response, 400, { error: "invalid_grant" });
        return;
      }
      json(response, 200, { id_token: tokenFor(nonce) });
      return;
    }
    json(response, 404, { error: "not_found" });
  });

  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", () => resolve()));
  const address = provider.address();
  const port = typeof address === "object" && address ? address.port : 0;
  providerUrl = `http://127.0.0.1:${port}`;

  process.env["OIDC_ISSUER"] = providerUrl;
  process.env["OIDC_CLIENT_ID"] = "scriptoria-client";
  process.env["OIDC_CLIENT_SECRET"] = "route-secret";
  process.env["OIDC_REDIRECT_URI"] = "http://localhost:3000/api/oidc/callback";
  process.env["OIDC_LABEL"] = "Company SSO";
  process.env["SESSION_COOKIE_NAME"] = "scriptoria.sid";
  process.env["SESSION_COOKIE_SECURE"] = "false";
  process.env["SESSION_IDLE_TIMEOUT_SECONDS"] = "3600";
  process.env["SESSION_ABSOLUTE_TIMEOUT_SECONDS"] = "43200";

  routes = {
    config: await import("../src/app/api/auth/oidc/config/route"),
    start: await import("../src/app/api/auth/oidc/start/route"),
    callback: await import("../src/app/api/auth/oidc/callback/route"),
  };
});

let lastNonce = "";

afterAll(async () => {
  delete process.env["OIDC_ISSUER"];
  delete process.env["OIDC_CLIENT_ID"];
  delete process.env["OIDC_CLIENT_SECRET"];
  delete process.env["OIDC_REDIRECT_URI"];
  await new Promise<void>((resolve) => provider.close(() => resolve()));
});

beforeEach(() => {
  loginWithOidc.mockReset();
  tokenRequests = [];
  tokenBodyOverride = null;
  lastNonce = "";
});

/** Runs start, returning the cookie and the provider URL it redirected to. */
async function begin(): Promise<{ cookie: string; authorize: URL }> {
  const response = await routes.start.GET();
  expect(response.status).toBe(302);
  const cookie = response.headers.getSetCookie()[0] ?? "";
  const authorize = new URL(response.headers.get("location") ?? "");
  lastNonce = authorize.searchParams.get("nonce") ?? "";
  expectedChallenge = authorize.searchParams.get("code_challenge") ?? "";
  return { cookie, authorize };
}

function callbackRequest(query: string, cookie?: string): Request {
  const headers = new Headers();
  if (cookie) headers.set("cookie", cookie.split(";")[0] ?? cookie);
  return new Request(`http://localhost:3001/api/auth/oidc/callback?${query}`, { headers });
}

describe("GET /auth/oidc/config", () => {
  it("reports the label and that OIDC is on, without provider addresses", async () => {
    const response = await routes.config.GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: true, label: "Company SSO" });
  });
});

describe("GET /auth/oidc/start", () => {
  it("redirects to the provider with state, nonce and PKCE, and sets the state cookie", async () => {
    const { cookie, authorize } = await begin();

    expect(authorize.origin + authorize.pathname).toBe(`${providerUrl}/authorize`);
    expect(authorize.searchParams.get("response_type")).toBe("code");
    expect(authorize.searchParams.get("client_id")).toBe("scriptoria-client");
    expect(authorize.searchParams.get("redirect_uri")).toBe("http://localhost:3000/api/oidc/callback");
    expect(authorize.searchParams.get("state")).toBeTruthy();
    expect(authorize.searchParams.get("nonce")).toBeTruthy();
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("code_challenge")).toBeTruthy();
    expect(cookie).toContain("scriptoria.sid.oidc=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Max-Age=600");
  });
});

describe("GET /auth/oidc/callback", () => {
  it("completes the flow, calls the directory login and sets the session cookie", async () => {
    const { cookie, authorize } = await begin();
    const state = authorize.searchParams.get("state") ?? "";
    loginWithOidc.mockResolvedValue({
      ok: true,
      value: { session: { id: "minted-session-id" }, user: { username: "admin.branch" } },
    });

    const response = await routes.callback.GET(
      callbackRequest(`code=good-code&state=${encodeURIComponent(state)}`, cookie),
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/");
    const cookies = response.headers.getSetCookie();
    expect(cookies.some((c) => c.startsWith("scriptoria.sid.oidc=;") && c.includes("Max-Age=0"))).toBe(
      true,
    );
    expect(cookies.some((c) => c.startsWith("scriptoria.sid=minted-session-id;"))).toBe(true);
    expect(cookies.some((c) => c.includes("HttpOnly"))).toBe(true);

    // The provider got the verifier that hashes to the challenge from start.
    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0]?.get("code")).toBe("good-code");
    expect(tokenRequests[0]?.get("redirect_uri")).toBe("http://localhost:3000/api/oidc/callback");
    expect(tokenRequests[0]?.get("client_secret")).toBe("route-secret");

    // The verified identity reaches the login, which reads groups from LDAP.
    expect(loginWithOidc).toHaveBeenCalledTimes(1);
    expect(loginWithOidc.mock.calls[0]?.[0]).toEqual({
      subject: "oidc-subject-1",
      username: "admin.branch",
    });
    expect(loginWithOidc.mock.calls[0]?.[1]).toHaveProperty("sourceIp");
  });

  it("refuses a missing state cookie before touching the provider", async () => {
    const { authorize } = await begin();
    const state = authorize.searchParams.get("state") ?? "";

    const response = await routes.callback.GET(callbackRequest(`code=good-code&state=${state}`));

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/login?oidc_error=state");
    expect(tokenRequests).toHaveLength(0);
    expect(loginWithOidc).not.toHaveBeenCalled();
  });

  it("refuses a state that does not match the cookie — a login-CSRF attempt", async () => {
    const { cookie } = await begin();

    const response = await routes.callback.GET(callbackRequest("code=good-code&state=attacker-state", cookie));

    expect(response.headers.get("location")).toBe("/login?oidc_error=state");
    expect(tokenRequests).toHaveLength(0);
    expect(loginWithOidc).not.toHaveBeenCalled();
  });

  it("refuses a provider error and a missing code without calling the provider", async () => {
    const { cookie, authorize } = await begin();
    const state = authorize.searchParams.get("state") ?? "";

    const errored = await routes.callback.GET(
      callbackRequest(`error=access_denied&state=${state}`, cookie),
    );
    expect(errored.headers.get("location")).toBe("/login?oidc_error=provider");

    const noCode = await routes.callback.GET(callbackRequest(`state=${state}`, cookie));
    expect(noCode.headers.get("location")).toBe("/login?oidc_error=provider");
    expect(tokenRequests).toHaveLength(0);
    expect(loginWithOidc).not.toHaveBeenCalled();
  });

  it("refuses a token signed by an unpublished key, with no session cookie", async () => {
    const { cookie, authorize } = await begin();
    const state = authorize.searchParams.get("state") ?? "";
    const { privateKey: attackerKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: providerUrl,
      sub: "attacker",
      aud: "scriptoria-client",
      exp: now + 300,
      nonce: lastNonce,
      preferred_username: "root",
    };
    const input = `${b64({ alg: "RS256", typ: "JWT", kid: KID })}.${b64(claims)}`;
    const forged = `${input}.${sign("sha256", Buffer.from(input), attackerKey).toString("base64url")}`;
    tokenBodyOverride = { body: { id_token: forged } };

    const response = await routes.callback.GET(
      callbackRequest(`code=good-code&state=${encodeURIComponent(state)}`, cookie),
    );

    expect(response.headers.get("location")).toBe("/login?oidc_error=token");
    expect(response.headers.getSetCookie().some((c) => c.startsWith("scriptoria.sid="))).toBe(false);
    expect(loginWithOidc).not.toHaveBeenCalled();
  });

  it("refuses a token for another nonce", async () => {
    const { cookie, authorize } = await begin();
    const state = authorize.searchParams.get("state") ?? "";
    tokenBodyOverride = { body: { id_token: tokenFor("someone-elses-nonce") } };

    const response = await routes.callback.GET(
      callbackRequest(`code=good-code&state=${encodeURIComponent(state)}`, cookie),
    );

    expect(response.headers.get("location")).toBe("/login?oidc_error=token");
    expect(loginWithOidc).not.toHaveBeenCalled();
  });

  it("redirects with sign_in_failed when the directory does not know the account", async () => {
    const { cookie, authorize } = await begin();
    const state = authorize.searchParams.get("state") ?? "";
    loginWithOidc.mockResolvedValue({
      ok: false,
      code: "unauthenticated",
      message: "This account is not in the directory",
    });

    const response = await routes.callback.GET(
      callbackRequest(`code=good-code&state=${encodeURIComponent(state)}`, cookie),
    );

    expect(response.headers.get("location")).toBe("/login?oidc_error=sign_in_failed");
    expect(response.headers.getSetCookie().some((c) => c.startsWith("scriptoria.sid="))).toBe(false);
  });
});
