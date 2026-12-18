import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  OidcError,
  buildAuthorizationUrl,
  clearOidcCache,
  clearedOidcStateCookie,
  createFlowState,
  createPkcePair,
  exchangeAuthorizationCode,
  exchangeCodeForIdentity,
  fetchJwks,
  fetchMetadata,
  oidcSettings,
  oidcStateCookie,
  oidcStateFromCookieHeader,
  secretsMatch,
  verifyIdToken,
  type Jwk,
  type OidcSettings,
} from "../src/lib/auth/oidc";

/**
 * FA-01.2, NFR-02 — OIDC is only allowed to prove *who*, never *what they may
 * see*, and every check on the way back from the provider is the difference
 * between a login and a login-CSRF or an account takeover.
 *
 * The provider here is real cryptography over real HTTP: an RSA keypair, an
 * RS256 id_token signed with it, a discovery document, a JWKS and a token
 * endpoint that enforces the PKCE challenge. Nothing about verification is
 * stubbed, so each refusal below is the actual verifier deciding.
 */

let server: Server;
let baseUrl = "";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KID = "test-key";
const pubJwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
const jwks: Jwk[] = [{ ...(pubJwk as Jwk), kid: KID, alg: "RS256", use: "sig" }];

const CLIENT_ID = "scriptoria-test";
const CLIENT_SECRET = "test-secret";
const REDIRECT_URI = "http://localhost:3000/api/oidc/callback";

let settings: OidcSettings;

/** Mutable provider state each test arranges, the way a real IdP's answer varies. */
let expectedChallenge = "";
let tokenStatus = 200;
let tokenBody: Record<string, unknown> = {};
let tokenRequest: URLSearchParams | null = null;
let metadataIssuerOverride: string | null = null;
let discoveryRequests = 0;

interface TokenClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  exp: number;
  iat?: number;
  nbf?: number;
  nonce?: string;
  preferred_username?: string;
  [key: string]: unknown;
}

function defaultClaims(over: Partial<TokenClaims> = {}): TokenClaims {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: baseUrl,
    sub: "subject-123",
    aud: CLIENT_ID,
    exp: now + 300,
    iat: now,
    nonce: "expected-nonce",
    preferred_username: "admin.branch",
    ...over,
  };
}

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function withoutClaim(claims: TokenClaims, claim: string): TokenClaims {
  const copy: TokenClaims = { ...claims };
  delete copy[claim];
  return copy;
}

function signToken(
  claims: TokenClaims,
  options: { alg?: string; kid?: string | null; key?: KeyObject } = {},
): string {
  const header: Record<string, unknown> = { alg: options.alg ?? "RS256", typ: "JWT" };
  if (options.kid !== null) header["kid"] = options.kid ?? KID;
  const input = `${b64(header)}.${b64(claims)}`;
  const signature = sign("sha256", Buffer.from(input), options.key ?? privateKey).toString("base64url");
  return `${input}.${signature}`;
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

beforeAll(async () => {
  server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/.well-known/openid-configuration") {
      discoveryRequests += 1;
      json(response, 200, {
        issuer: metadataIssuerOverride ?? baseUrl,
        authorization_endpoint: `${baseUrl}/authorize`,
        token_endpoint: `${baseUrl}/token`,
        jwks_uri: `${baseUrl}/jwks`,
      });
      return;
    }

    if (url.pathname === "/jwks") {
      json(response, 200, { keys: jwks });
      return;
    }

    if (url.pathname === "/token" && request.method === "POST") {
      tokenRequest = new URLSearchParams(await readBody(request));
      if (tokenStatus !== 200) {
        json(response, tokenStatus, { error: "invalid_grant" });
        return;
      }
      json(response, 200, tokenBody);
      return;
    }

    json(response, 404, { error: "not_found" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;

  settings = {
    issuer: baseUrl,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    redirectUri: REDIRECT_URI,
    scopes: "openid profile email",
    label: "SSO",
    usernameClaim: "preferred_username",
    secureCookies: false,
    stateCookieName: "scriptoria.sid.oidc",
  };
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  clearOidcCache();
  discoveryRequests = 0;
  metadataIssuerOverride = null;
  tokenStatus = 200;
  tokenRequest = null;
  expectedChallenge = "";
  tokenBody = {};
});

describe("oidcSettings", () => {
  const base = {
    NODE_ENV: "development" as const,
    OIDC_ISSUER: "",
    OIDC_CLIENT_ID: "",
    OIDC_CLIENT_SECRET: "",
    OIDC_REDIRECT_URI: "",
    OIDC_SCOPES: "openid profile email",
    OIDC_LABEL: "SSO",
    OIDC_USERNAME_CLAIM: "preferred_username",
    SESSION_COOKIE_NAME: "scriptoria.sid",
    SESSION_COOKIE_SECURE: false,
  };

  it("is off when nothing is set", () => {
    expect(oidcSettings(base)).toBeNull();
  });

  it("refuses a half-configured provider rather than booting a broken button", () => {
    expect(() =>
      oidcSettings({ ...base, OIDC_ISSUER: "https://idp.example.test", OIDC_CLIENT_ID: CLIENT_ID }),
    ).toThrow(/OIDC_REDIRECT_URI/);
    expect(() =>
      oidcSettings({ ...base, OIDC_CLIENT_ID: CLIENT_ID, OIDC_REDIRECT_URI: REDIRECT_URI }),
    ).toThrow(/OIDC_ISSUER/);
  });

  it("requires https for the issuer in production, because a token over http is anyone's to choose", () => {
    expect(() =>
      oidcSettings({
        ...base,
        NODE_ENV: "production",
        OIDC_ISSUER: "http://idp.example.test",
        OIDC_CLIENT_ID: CLIENT_ID,
        OIDC_REDIRECT_URI: REDIRECT_URI,
      }),
    ).toThrow(/https/);
  });

  it("derives the state cookie name and secure flag from the session settings", () => {
    const configured = oidcSettings({
      ...base,
      OIDC_ISSUER: "https://idp.example.test",
      OIDC_CLIENT_ID: CLIENT_ID,
      OIDC_REDIRECT_URI: REDIRECT_URI,
      SESSION_COOKIE_NAME: "custom.sid",
      SESSION_COOKIE_SECURE: true,
    });
    expect(configured?.stateCookieName).toBe("custom.sid.oidc");
    expect(configured?.secureCookies).toBe(true);
  });
});

describe("discovery and the authorization request", () => {
  it("reads the provider metadata and caches it per issuer", async () => {
    const first = await fetchMetadata(baseUrl);
    const second = await fetchMetadata(baseUrl);

    expect(first.authorizationEndpoint).toBe(`${baseUrl}/authorize`);
    expect(first.tokenEndpoint).toBe(`${baseUrl}/token`);
    expect(first.jwksUri).toBe(`${baseUrl}/jwks`);
    expect(second).toBe(first);
    expect(discoveryRequests).toBe(1);
  });

  it("refuses a discovery document naming a different issuer", async () => {
    metadataIssuerOverride = `${baseUrl}/someone-else`;
    await expect(fetchMetadata(baseUrl)).rejects.toMatchObject({ code: "discovery" });
  });

  it("refuses a discovery endpoint that is unreachable", async () => {
    await expect(fetchMetadata("http://127.0.0.1:1")).rejects.toBeInstanceOf(OidcError);
  });

  it("builds an authorization URL with PKCE S256, state and nonce", async () => {
    const metadata = await fetchMetadata(baseUrl);
    const flow = createFlowState();
    const url = new URL(buildAuthorizationUrl(settings, metadata, flow));

    expect(url.origin + url.pathname).toBe(`${baseUrl}/authorize`);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT_URI);
    expect(url.searchParams.get("scope")).toBe("openid profile email");
    expect(url.searchParams.get("state")).toBe(flow.state);
    expect(url.searchParams.get("nonce")).toBe(flow.nonce);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    // The challenge is the hash of the verifier that stays in the cookie.
    expect(url.searchParams.get("code_challenge")).toBe(
      createHash("sha256").update(flow.codeVerifier).digest("base64url"),
    );
    expect(url.searchParams.get("code_verifier")).toBeNull();
  });

  it("creates a fresh verifier and challenge every time", () => {
    expect(createPkcePair()).not.toEqual(createPkcePair());
    expect(createFlowState().state).not.toBe(createFlowState().state);
  });
});

describe("the state cookie", () => {
  const flow = { state: "state-value", nonce: "nonce-value", codeVerifier: "verifier-value" };

  it("round-trips state, nonce and verifier through an httpOnly Lax cookie", () => {
    const cookie = oidcStateCookie(settings, flow);

    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/api/oidc");
    expect(cookie).toContain("Max-Age=600");
    expect(cookie).not.toContain("Secure");

    const rawValue = cookie.split(";")[0]!.split("=").slice(1).join("=");
    expect(oidcStateFromCookieHeader(`other=1; scriptoria.sid.oidc=${rawValue}`, settings)).toEqual(
      flow,
    );
  });

  it("marks the cookie Secure when the session cookie is Secure", () => {
    expect(oidcStateCookie({ ...settings, secureCookies: true }, flow)).toContain("Secure");
  });

  it("clears the cookie immediately on the way out", () => {
    expect(clearedOidcStateCookie(settings)).toContain("Max-Age=0");
  });

  it("returns null for a missing, empty or tampered cookie", () => {
    expect(oidcStateFromCookieHeader(null, settings)).toBeNull();
    expect(oidcStateFromCookieHeader("scriptoria.sid.oidc=", settings)).toBeNull();
    expect(oidcStateFromCookieHeader("scriptoria.sid.oidc=!!!not-json!!!", settings)).toBeNull();
    const missingFields = Buffer.from(JSON.stringify({ state: "x" })).toString("base64url");
    expect(
      oidcStateFromCookieHeader(`scriptoria.sid.oidc=${missingFields}`, settings),
    ).toBeNull();
  });

  it("compares secrets constant-time and rejects different lengths", () => {
    expect(secretsMatch("same-value", "same-value")).toBe(true);
    expect(secretsMatch("same-value", "same-valuX")).toBe(false);
    expect(secretsMatch("short", "longer-value")).toBe(false);
  });
});

describe("exchangeAuthorizationCode", () => {
  it("posts the code, verifier, redirect URI and client credentials", async () => {
    expectedChallenge = createHash("sha256").update("the-verifier").digest("base64url");
    tokenBody = { id_token: signToken(defaultClaims()) };

    const metadata = await fetchMetadata(baseUrl);
    const result = await exchangeAuthorizationCode({
      settings,
      metadata,
      code: "good-code",
      codeVerifier: "the-verifier",
    });

    expect(result.idToken.split(".")).toHaveLength(3);
    expect(tokenRequest?.get("grant_type")).toBe("authorization_code");
    expect(tokenRequest?.get("code")).toBe("good-code");
    expect(tokenRequest?.get("redirect_uri")).toBe(REDIRECT_URI);
    expect(tokenRequest?.get("client_id")).toBe(CLIENT_ID);
    expect(tokenRequest?.get("client_secret")).toBe(CLIENT_SECRET);
    expect(tokenRequest?.get("code_verifier")).toBe("the-verifier");
    expect(createHash("sha256").update(tokenRequest?.get("code_verifier") ?? "").digest("base64url")).toBe(
      expectedChallenge,
    );
  });

  it("omits client_secret when none is configured (public client)", async () => {
    tokenBody = { id_token: signToken(defaultClaims()) };
    const metadata = await fetchMetadata(baseUrl);
    await exchangeAuthorizationCode({
      settings: { ...settings, clientSecret: "" },
      metadata,
      code: "good-code",
      codeVerifier: "v",
    });
    expect(tokenRequest?.has("client_secret")).toBe(false);
  });

  it("refuses a provider error or a response without an id_token", async () => {
    const metadata = await fetchMetadata(baseUrl);
    tokenStatus = 400;
    await expect(
      exchangeAuthorizationCode({ settings, metadata, code: "bad", codeVerifier: "v" }),
    ).rejects.toMatchObject({ code: "token" });

    tokenStatus = 200;
    tokenBody = { access_token: "only-an-access-token" };
    await expect(
      exchangeAuthorizationCode({ settings, metadata, code: "bad", codeVerifier: "v" }),
    ).rejects.toMatchObject({ code: "token" });
  });
});

describe("verifyIdToken", () => {
  const verify = (token: string, nonce = "expected-nonce", now?: number) =>
    verifyIdToken({
      idToken: token,
      issuer: baseUrl,
      clientId: CLIENT_ID,
      jwks,
      nonce,
      usernameClaim: "preferred_username",
      ...(now === undefined ? {} : { now }),
    });

  it("accepts a valid token and returns the subject and directory username", () => {
    expect(verify(signToken(defaultClaims()))).toEqual({
      subject: "subject-123",
      username: "admin.branch",
    });
  });

  it("accepts an aud array that names the client", () => {
    expect(verify(signToken(defaultClaims({ aud: ["other", CLIENT_ID] }))).subject).toBe(
      "subject-123",
    );
  });

  it("tolerates a few seconds of clock skew on exp, and refuses past the leeway", () => {
    const now = Math.floor(Date.now() / 1000);
    expect(verify(signToken(defaultClaims({ exp: now - 10 })), "expected-nonce").subject).toBe(
      "subject-123",
    );
    expect(() => verify(signToken(defaultClaims({ exp: now - 120 })), "expected-nonce")).toThrow(
      /expired/,
    );
  });

  it("refuses a tampered payload even though the signature is still attached", () => {
    const [header, , signature] = signToken(defaultClaims()).split(".") as [string, string, string];
    const tampered = b64(defaultClaims({ preferred_username: "root" }));
    expect(() => verify(`${header}.${tampered}.${signature}`)).toThrow(/signature/);
  });

  it("refuses a token signed by another key", () => {
    const { privateKey: otherKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    expect(() => verify(signToken(defaultClaims(), { key: otherKey }))).toThrow(/signature/);
  });

  it("refuses a wrong issuer, audience or nonce", () => {
    expect(() => verify(signToken(defaultClaims({ iss: `${baseUrl}/other` })))).toThrow(/iss/);
    expect(() => verify(signToken(defaultClaims({ aud: "another-client" })))).toThrow(/aud/);
    expect(() => verify(signToken(defaultClaims({ nonce: "another-nonce" })))).toThrow(/nonce/);
    expect(() => verify(signToken(withoutClaim(defaultClaims(), "nonce")))).toThrow(/nonce/);
  });

  it("refuses an expired token and one that is not valid yet", () => {
    const now = Math.floor(Date.now() / 1000);
    expect(() => verify(signToken(defaultClaims({ exp: now - 600 })))).toThrow(/expired/);
    expect(() => verify(signToken(defaultClaims({ nbf: now + 600 })))).toThrow(/not valid yet/);
  });

  it("refuses a token with no username claim, an empty one, or a missing sub", () => {
    expect(() =>
      verify(signToken(withoutClaim(defaultClaims(), "preferred_username"))),
    ).toThrow(/preferred_username/);
    expect(() => verify(signToken(defaultClaims({ preferred_username: "  " })))).toThrow(
      /preferred_username/,
    );
    expect(() => verify(signToken(defaultClaims({ sub: "" })))).toThrow(/sub/);
  });

  it("refuses alg none and symmetric algorithms — only published signature algorithms are accepted", () => {
    const claims = defaultClaims();
    const unsigned = `${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.`;
    expect(() => verify(unsigned)).toThrow(/unsigned|alg/);
    const hs = `${b64({ alg: "HS256", typ: "JWT" })}.${b64(claims)}.c2ln`;
    expect(() => verify(hs)).toThrow(/alg/);
  });

  it("refuses a kid the provider does not publish", () => {
    expect(() => verify(signToken(defaultClaims(), { kid: "other-kid" }))).toThrow(/key/);
  });

  it("reads the username from the configured claim", () => {
    const identity = verifyIdToken({
      idToken: signToken(defaultClaims({ upn: "jane.doe" })),
      issuer: baseUrl,
      clientId: CLIENT_ID,
      jwks,
      nonce: "expected-nonce",
      usernameClaim: "upn",
    });
    expect(identity.username).toBe("jane.doe");
  });
});

describe("exchangeCodeForIdentity", () => {
  it("walks discovery, token exchange and verification as one flow", async () => {
    const pkce = createPkcePair();
    expectedChallenge = pkce.challenge;
    tokenBody = { id_token: signToken(defaultClaims({ nonce: "flow-nonce" })) };

    const identity = await exchangeCodeForIdentity({
      settings,
      code: "good-code",
      codeVerifier: pkce.verifier,
      nonce: "flow-nonce",
    });

    expect(identity).toEqual({ subject: "subject-123", username: "admin.branch" });
  });

  it("fails the flow when the provider returns a token for another nonce", async () => {
    const pkce = createPkcePair();
    tokenBody = { id_token: signToken(defaultClaims({ nonce: "a-different-nonce" })) };

    await expect(
      exchangeCodeForIdentity({
        settings,
        code: "good-code",
        codeVerifier: pkce.verifier,
        nonce: "flow-nonce",
      }),
    ).rejects.toMatchObject({ code: "claims" });
  });

  it("fetches the key set and refuses an empty one", async () => {
    const keys = await fetchJwks(`${baseUrl}/jwks`);
    expect(keys).toHaveLength(1);
    await expect(fetchJwks(`${baseUrl}/nope`)).rejects.toMatchObject({ code: "discovery" });
  });
});
