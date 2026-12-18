import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GET as startOidc } from "../src/app/api/oidc/start/route";
import { GET as callbackOidc } from "../src/app/api/oidc/callback/route";

/**
 * FA-01.2 — the browser only ever reaches the frontend, so the two OIDC
 * redirects are forwarded server-side to the control plane. What has to survive
 * the hop is the part both halves depend on: the incoming Cookie, the two
 * Set-Cookie headers a successful callback sets, and the relative Location that
 * makes the redirect land on the frontend's own origin rather than the
 * control plane's address.
 */

let upstream: Server;
let lastPath = "";
let lastQuery = "";
let lastCookie = "";

function readRequest(request: IncomingMessage): Promise<void> {
  return new Promise((resolve) => {
    let data = "";
    request.on("data", (chunk) => (data += chunk));
    request.on("end", () => resolve());
  });
}

function handle(request: IncomingMessage, response: ServerResponse): void {
  lastPath = (request.url ?? "").split("?")[0] ?? "";
  lastQuery = new URL(request.url ?? "/", "http://127.0.0.1").search;
  lastCookie = request.headers.cookie ?? "";

  if (lastPath === "/api/auth/oidc/start") {
    response.writeHead(302, {
      location: "https://idp.example.test/authorize?state=abc",
      "set-cookie": "scriptoria.sid.oidc=state-value; Path=/api/oidc; HttpOnly; SameSite=Lax",
    });
    response.end();
    return;
  }

  response.writeHead(302, {
    location: "/",
    "set-cookie": [
      "scriptoria.sid.oidc=; Path=/api/oidc; Max-Age=0",
      "scriptoria.sid=session-id; Path=/; HttpOnly; SameSite=Strict",
    ],
  });
  response.end();
}

beforeAll(async () => {
  upstream = createServer((request, response) => {
    void readRequest(request).then(() => handle(request, response));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  const address = upstream.address();
  const port = typeof address === "object" && address ? address.port : 0;
  process.env["BACKEND_INTERNAL_URL"] = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

describe("the OIDC redirects", () => {
  it("forwards the start request with query and cookie, and passes the redirect back", async () => {
    const response = await startOidc(
      new Request("http://localhost:3000/api/oidc/start?x=1", {
        headers: { cookie: "existing=1" },
      }),
    );

    expect(lastPath).toBe("/api/auth/oidc/start");
    expect(lastQuery).toBe("?x=1");
    expect(lastCookie).toBe("existing=1");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://idp.example.test/authorize?state=abc");
    expect(response.headers.getSetCookie()).toEqual([
      "scriptoria.sid.oidc=state-value; Path=/api/oidc; HttpOnly; SameSite=Lax",
    ]);
  });

  it("forwards the callback and keeps both cookies and the relative location", async () => {
    const response = await callbackOidc(
      new Request("http://localhost:3000/api/oidc/callback?code=abc&state=xyz", {
        headers: { cookie: "scriptoria.sid.oidc=state-value" },
      }),
    );

    expect(lastPath).toBe("/api/auth/oidc/callback");
    expect(lastQuery).toBe("?code=abc&state=xyz");
    expect(lastCookie).toBe("scriptoria.sid.oidc=state-value");
    expect(response.status).toBe(302);
    // Relative: the browser resolves it against the frontend origin it called.
    expect(response.headers.get("location")).toBe("/");
    expect(response.headers.getSetCookie()).toEqual([
      "scriptoria.sid.oidc=; Path=/api/oidc; Max-Age=0",
      "scriptoria.sid=session-id; Path=/; HttpOnly; SameSite=Strict",
    ]);
  });
});
