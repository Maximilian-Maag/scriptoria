import {
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as verifySignature,
  type JsonWebKey,
} from "node:crypto";
import type { BackendConfig } from "@scriptoria/config";

/**
 * FA-01.2 (as amended), NFR-02 — the optional OpenID Connect path into the
 * platform.
 *
 * What OIDC is allowed to do here is narrow: prove that the person at the
 * browser is a particular directory account. It is **not** a source of
 * authorisation. The username from the verified `id_token` is looked up in the
 * directory with the read-only service account exactly as a password login
 * would resolve groups, and the session is built from that (NFR-03). No claim
 * from the provider is trusted for entitlements, and the platform still stores
 * no user password.
 *
 * The flow is Authorization Code + PKCE (S256), with `state` and `nonce` kept
 * in a short-lived httpOnly cookie and compared constant-time on return. The
 * `id_token` is verified against the provider's JWKS — signature, `iss`, `aud`,
 * `exp`, `nbf` and the `nonce` — before any claim is read. Nothing here uses a
 * JWT library: `node:crypto` verifies RS256/384/512 and ES256/384/512 directly
 * from the JWK, which keeps a provisioned environment's dependencies exactly
 * where NFR-01 wants them.
 */

export interface OidcSettings {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: string;
  label: string;
  usernameClaim: string;
  secureCookies: boolean;
  /** Short-lived cookie carrying state, nonce and the PKCE verifier. */
  stateCookieName: string;
}

export type OidcErrorCode = "discovery" | "token" | "claims" | "provider";

export class OidcError extends Error {
  constructor(
    readonly code: OidcErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OidcError";
  }
}

type OidcConfigFields = Pick<
  BackendConfig,
  | "NODE_ENV"
  | "OIDC_ISSUER"
  | "OIDC_CLIENT_ID"
  | "OIDC_CLIENT_SECRET"
  | "OIDC_REDIRECT_URI"
  | "OIDC_SCOPES"
  | "OIDC_LABEL"
  | "OIDC_USERNAME_CLAIM"
  | "SESSION_COOKIE_NAME"
  | "SESSION_COOKIE_SECURE"
>;

/**
 * The provider settings, or `null` when OIDC is not configured at all.
 *
 * A partial configuration is an error, not a silent "off": an operator who set
 * the issuer and forgot the client id should be told at boot, not discover it
 * when a login page offers a button that 500s. In production the issuer must be
 * https — an id_token verified over plain http is a token anyone on the path
 * can choose.
 */
export function oidcSettings(config: OidcConfigFields): OidcSettings | null {
  const core = {
    OIDC_ISSUER: config.OIDC_ISSUER,
    OIDC_CLIENT_ID: config.OIDC_CLIENT_ID,
    OIDC_REDIRECT_URI: config.OIDC_REDIRECT_URI,
  };
  const anySet = Object.values(core).some((value) => value !== "") || config.OIDC_CLIENT_SECRET !== "";
  if (!anySet) return null;

  const missing = Object.entries(core)
    .filter(([, value]) => value === "")
    .map(([key]) => key);
  if (missing.length > 0) {
    throw new Error(`OIDC configuration is incomplete: ${missing.join(", ")} must be set`);
  }

  if (config.NODE_ENV === "production" && !config.OIDC_ISSUER.startsWith("https://")) {
    throw new Error("OIDC_ISSUER must be an https:// URL in production");
  }

  return {
    issuer: config.OIDC_ISSUER,
    clientId: config.OIDC_CLIENT_ID,
    clientSecret: config.OIDC_CLIENT_SECRET,
    redirectUri: config.OIDC_REDIRECT_URI,
    scopes: config.OIDC_SCOPES,
    label: config.OIDC_LABEL,
    usernameClaim: config.OIDC_USERNAME_CLAIM,
    secureCookies: config.SESSION_COOKIE_SECURE,
    stateCookieName: `${config.SESSION_COOKIE_NAME}.oidc`,
  };
}

// ── Discovery and JWKS ────────────────────────────────────────────────────────

export interface OidcProviderMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
}

const metadataCache = new Map<string, OidcProviderMetadata>();

/** Tests point several cases at one issuer; nothing else calls this. */
export function clearOidcCache(): void {
  metadataCache.clear();
}

function isUrl(value: unknown): value is string {
  if (typeof value !== "string" || value === "") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

const FETCH_TIMEOUT_MS = 10_000;

function timeoutSignal(): AbortSignal {
  return AbortSignal.timeout(FETCH_TIMEOUT_MS);
}

/**
 * Fetches `<issuer>/.well-known/openid-configuration` and insists that the
 * document names the same issuer we asked about, character for character — a
 * discovery document with a different `iss` is a provider misconfiguration or a
 * redirect to somebody else's endpoints.
 */
export async function fetchMetadata(
  issuer: string,
  fetchImpl: typeof fetch = fetch,
): Promise<OidcProviderMetadata> {
  const cached = metadataCache.get(issuer);
  if (cached) return cached;

  const base = issuer.endsWith("/") ? issuer.slice(0, -1) : issuer;
  const url = `${base}/.well-known/openid-configuration`;

  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { accept: "application/json" },
      signal: timeoutSignal(),
    });
  } catch (cause) {
    throw new OidcError("discovery", `OIDC discovery could not be fetched: ${String(cause)}`);
  }
  if (!response.ok) {
    throw new OidcError("discovery", `OIDC discovery answered ${response.status}`);
  }

  let document: Record<string, unknown>;
  try {
    const parsed: unknown = await response.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    document = parsed as Record<string, unknown>;
  } catch {
    throw new OidcError("discovery", "OIDC discovery is not a JSON object");
  }

  if (document["issuer"] !== issuer) {
    throw new OidcError("discovery", "OIDC discovery names a different issuer");
  }
  const authorizationEndpoint = document["authorization_endpoint"];
  const tokenEndpoint = document["token_endpoint"];
  const jwksUri = document["jwks_uri"];
  if (!isUrl(authorizationEndpoint) || !isUrl(tokenEndpoint) || !isUrl(jwksUri)) {
    throw new OidcError("discovery", "OIDC discovery is missing an endpoint");
  }

  const metadata: OidcProviderMetadata = {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    jwksUri,
  };
  metadataCache.set(issuer, metadata);
  return metadata;
}

export interface Jwk extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

/** Reads the provider's key set. Keys without a `use`, or with `use: sig`, are usable. */
export async function fetchJwks(
  jwksUri: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Jwk[]> {
  let response: Response;
  try {
    response = await fetchImpl(jwksUri, {
      headers: { accept: "application/json" },
      signal: timeoutSignal(),
    });
  } catch (cause) {
    throw new OidcError("discovery", `OIDC key set could not be fetched: ${String(cause)}`);
  }
  if (!response.ok) {
    throw new OidcError("discovery", `OIDC key set answered ${response.status}`);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new OidcError("discovery", "OIDC key set is not JSON");
  }
  const keys = (body as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) {
    throw new OidcError("discovery", "OIDC key set has no keys array");
  }
  return keys.filter((key): key is Jwk => !!key && typeof key === "object");
}

// ── PKCE, state and nonce ─────────────────────────────────────────────────────

export interface OidcFlowState {
  state: string;
  nonce: string;
  codeVerifier: string;
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

export function createPkcePair(): PkcePair {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function createFlowState(): OidcFlowState & { challenge: string } {
  const pkce = createPkcePair();
  return {
    state: randomBytes(32).toString("base64url"),
    nonce: randomBytes(32).toString("base64url"),
    codeVerifier: pkce.verifier,
    challenge: pkce.challenge,
  };
}

/** Constant-time comparison for values arriving in a URL against a cookie. */
export function secretsMatch(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function buildAuthorizationUrl(
  settings: OidcSettings,
  metadata: OidcProviderMetadata,
  flow: OidcFlowState & { challenge: string },
): string {
  const url = new URL(metadata.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", settings.clientId);
  url.searchParams.set("redirect_uri", settings.redirectUri);
  url.searchParams.set("scope", settings.scopes);
  url.searchParams.set("state", flow.state);
  url.searchParams.set("nonce", flow.nonce);
  url.searchParams.set("code_challenge", flow.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

// ── The state cookie ──────────────────────────────────────────────────────────

const STATE_COOKIE_MAX_AGE_SECONDS = 600;

/**
 * `SameSite=Lax` rather than `Strict`: the callback is a top-level GET arriving
 * from the provider's origin, and a Strict cookie would not be sent with it —
 * the state check would then fail every single sign-in. `Path=/api/oidc` keeps
 * the cookie off every other request; it is cleared on the callback either way.
 */
export function oidcStateCookie(settings: OidcSettings, flow: OidcFlowState): string {
  const value = Buffer.from(
    JSON.stringify({ state: flow.state, nonce: flow.nonce, codeVerifier: flow.codeVerifier }),
    "utf8",
  ).toString("base64url");
  const parts = [
    `${settings.stateCookieName}=${value}`,
    "Path=/api/oidc",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${STATE_COOKIE_MAX_AGE_SECONDS}`,
  ];
  if (settings.secureCookies) parts.push("Secure");
  return parts.join("; ");
}

export function clearedOidcStateCookie(settings: OidcSettings): string {
  const parts = [
    `${settings.stateCookieName}=`,
    "Path=/api/oidc",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (settings.secureCookies) parts.push("Secure");
  return parts.join("; ");
}

export function oidcStateFromCookieHeader(
  header: string | null | undefined,
  settings: OidcSettings,
): OidcFlowState | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key !== settings.stateCookieName) continue;
    const value = rest.join("=");
    if (value === "") return null;
    try {
      const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
      if (!parsed || typeof parsed !== "object") return null;
      const record = parsed as Record<string, unknown>;
      const state = record["state"];
      const nonce = record["nonce"];
      const codeVerifier = record["codeVerifier"];
      if (typeof state !== "string" || typeof nonce !== "string" || typeof codeVerifier !== "string") {
        return null;
      }
      if (state === "" || nonce === "" || codeVerifier === "") return null;
      return { state, nonce, codeVerifier };
    } catch {
      return null;
    }
  }
  return null;
}

// ── Token exchange ────────────────────────────────────────────────────────────

export async function exchangeAuthorizationCode(input: {
  settings: OidcSettings;
  metadata: OidcProviderMetadata;
  code: string;
  codeVerifier: string;
  fetchImpl?: typeof fetch;
}): Promise<{ idToken: string }> {
  const { settings, metadata, code, codeVerifier } = input;
  const fetchImpl = input.fetchImpl ?? fetch;

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: settings.redirectUri,
    client_id: settings.clientId,
    code_verifier: codeVerifier,
  });
  if (settings.clientSecret !== "") body.set("client_secret", settings.clientSecret);

  let response: Response;
  try {
    response = await fetchImpl(metadata.tokenEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body,
      signal: timeoutSignal(),
    });
  } catch (cause) {
    throw new OidcError("token", `OIDC token endpoint unreachable: ${String(cause)}`);
  }
  if (!response.ok) {
    throw new OidcError("token", `OIDC token endpoint answered ${response.status}`);
  }

  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = await response.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    payload = parsed as Record<string, unknown>;
  } catch {
    throw new OidcError("token", "OIDC token endpoint answered with non-JSON");
  }

  if (payload["error"]) {
    throw new OidcError("token", `OIDC token endpoint refused the exchange: ${String(payload["error"])}`);
  }
  const idToken = payload["id_token"];
  if (typeof idToken !== "string" || idToken === "") {
    throw new OidcError("token", "OIDC token response carries no id_token");
  }
  return { idToken };
}

// ── id_token verification ─────────────────────────────────────────────────────

const ALGS: Record<string, { hash: string; kty: string }> = {
  RS256: { hash: "sha256", kty: "RSA" },
  RS384: { hash: "sha384", kty: "RSA" },
  RS512: { hash: "sha512", kty: "RSA" },
  ES256: { hash: "sha256", kty: "EC" },
  ES384: { hash: "sha384", kty: "EC" },
  ES512: { hash: "sha512", kty: "EC" },
};

const BASE64URL = /^[A-Za-z0-9_-]+$/;
/** Clock skew tolerated on exp / nbf, in seconds. */
const LEEWAY_SECONDS = 60;

function decodeSegment(segment: string, what: string): Record<string, unknown> {
  if (!BASE64URL.test(segment)) throw new OidcError("claims", `${what} is not base64url`);
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as Record<string, unknown>;
  } catch {
    throw new OidcError("claims", `${what} is not JSON`);
  }
}

export interface VerifiedIdentity {
  subject: string;
  username: string;
}

export function verifyIdToken(input: {
  idToken: string;
  issuer: string;
  clientId: string;
  jwks: Jwk[];
  nonce: string;
  usernameClaim: string;
  now?: number;
}): VerifiedIdentity {
  const parts = input.idToken.split(".");
  if (parts.length !== 3) throw new OidcError("claims", "id_token is not a three-part JWT");
  const [encodedHeader, encodedClaims, encodedSignature] = parts as [string, string, string];
  if (encodedSignature === "") throw new OidcError("claims", "id_token is unsigned");

  const header = decodeSegment(encodedHeader, "id_token header");
  const claims = decodeSegment(encodedClaims, "id_token claims");

  const alg = header["alg"];
  if (typeof alg !== "string" || !(alg in ALGS)) {
    throw new OidcError("claims", `id_token alg is not accepted: ${String(alg)}`);
  }
  const { hash, kty } = ALGS[alg]!;

  const kid = header["kid"];
  if (kid !== undefined && typeof kid !== "string") {
    throw new OidcError("claims", "id_token kid is not a string");
  }
  const candidates = input.jwks.filter((key) => {
    if (key.kty !== kty) return false;
    if (key.use !== undefined && key.use !== "sig") return false;
    if (kid !== undefined && key.kid !== kid) return false;
    if (key.alg !== undefined && key.alg !== alg) return false;
    return true;
  });
  if (candidates.length === 0) {
    throw new OidcError("claims", "id_token names a key the provider does not publish");
  }

  const signingInput = Buffer.from(`${encodedHeader}.${encodedClaims}`, "utf8");
  const signature = Buffer.from(encodedSignature, "base64url");
  const verified = candidates.some((jwk) => {
    try {
      const key = createPublicKey({ key: jwk, format: "jwk" });
      return verifySignature(
        hash,
        signingInput,
        { key, ...(kty === "EC" ? { dsaEncoding: "ieee-p1363" as const } : {}) },
        signature,
      );
    } catch {
      return false;
    }
  });
  if (!verified) throw new OidcError("claims", "id_token signature does not verify");

  if (claims["iss"] !== input.issuer) throw new OidcError("claims", "id_token iss does not match");
  const sub = claims["sub"];
  if (typeof sub !== "string" || sub === "") throw new OidcError("claims", "id_token has no sub");

  const aud = claims["aud"];
  const audienceOk =
    typeof aud === "string" ? aud === input.clientId : Array.isArray(aud) && aud.includes(input.clientId);
  if (!audienceOk) throw new OidcError("claims", "id_token aud does not name this client");

  const nowSeconds = Math.floor((input.now ?? Date.now()) / 1000);
  const exp = claims["exp"];
  if (typeof exp !== "number" || !Number.isFinite(exp)) {
    throw new OidcError("claims", "id_token has no exp");
  }
  if (nowSeconds >= exp + LEEWAY_SECONDS) throw new OidcError("claims", "id_token has expired");
  const nbf = claims["nbf"];
  if (nbf !== undefined) {
    if (typeof nbf !== "number" || !Number.isFinite(nbf)) {
      throw new OidcError("claims", "id_token nbf is not a number");
    }
    if (nbf > nowSeconds + LEEWAY_SECONDS) throw new OidcError("claims", "id_token is not valid yet");
  }

  if (claims["nonce"] !== input.nonce) throw new OidcError("claims", "id_token nonce does not match");

  const rawUsername = claims[input.usernameClaim];
  const username = typeof rawUsername === "string" ? rawUsername.trim() : "";
  if (username === "") {
    throw new OidcError("claims", `id_token has no ${input.usernameClaim} claim`);
  }

  return { subject: sub, username };
}

/** Exchange the code and verify the token that comes back, in one step. */
export async function exchangeCodeForIdentity(input: {
  settings: OidcSettings;
  metadata?: OidcProviderMetadata;
  code: string;
  codeVerifier: string;
  nonce: string;
  fetchImpl?: typeof fetch;
  now?: number;
}): Promise<VerifiedIdentity> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const metadata = input.metadata ?? (await fetchMetadata(input.settings.issuer, fetchImpl));
  const { idToken } = await exchangeAuthorizationCode({
    settings: input.settings,
    metadata,
    code: input.code,
    codeVerifier: input.codeVerifier,
    fetchImpl,
  });
  const jwks = await fetchJwks(metadata.jwksUri, fetchImpl);
  return verifyIdToken({
    idToken,
    issuer: input.settings.issuer,
    clientId: input.settings.clientId,
    jwks,
    nonce: input.nonce,
    usernameClaim: input.settings.usernameClaim,
    ...(input.now === undefined ? {} : { now: input.now }),
  });
}
