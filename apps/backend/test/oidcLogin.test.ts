import { describe, expect, it } from "vitest";

/**
 * FA-01.2 / NFR-03 — once OIDC has proved the account, the directory still
 * decides what the session may see, and the session is the same server-side
 * object the password login creates.
 *
 * Real LDAP fixture, real Redis, real Postgres. The OIDC token is not involved
 * here — the identity it produced is the input, which is exactly the boundary
 * the callback route hands over.
 */

process.env["LDAP_URL"] = process.env["LDAP_URL"] ?? "ldap://localhost:1389";
process.env["REDIS_URL"] = process.env["REDIS_URL"] ?? "redis://localhost:6390";

import "./support/setup";
import { areaRepository, auditRepository, schema, db } from "@scriptoria/db";
import { readSession } from "@/lib/auth/session";
import { loginWithOidc } from "@/lib/services/authService";

describe("loginWithOidc", () => {
  it("builds the session from the directory groups and the area mapping", async () => {
    const areaId = await areaRepository.createArea({
      name: "Branch network",
      description: "for OIDC login",
      category: "recurring",
    });
    await areaRepository.addEntitlement(areaId, "scriptoria-branch-network");

    const result = await loginWithOidc(
      { subject: "sub-branch", username: "admin.branch" },
      { sourceIp: "192.0.2.10" },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.user.username).toBe("admin.branch");
    expect(result.value.user.displayName).toBe("Branch Network Administrator");
    expect(result.value.user.role).toBe("administrator");
    expect(result.value.user.groups).toEqual(
      expect.arrayContaining(["scriptoria-branch-network", "scriptoria-firewall"]),
    );
    expect(result.value.user.areaIds).toEqual([areaId]);

    // The session exists in Redis with the same entitlements, and is opaque.
    const stored = await readSession(result.value.session.id);
    expect(stored?.username).toBe("admin.branch");
    expect(stored?.areaIds).toEqual([areaId]);

    const audit = await auditRepository.query({
      action: "login_succeeded",
      limit: 10,
      offset: 0,
    });
    const entry = audit.items.find((item) => item.actor === "admin.branch");
    expect(entry?.detail).toMatchObject({ method: "oidc" });
    expect(JSON.stringify(entry)).not.toContain(result.value.session.id);
  });

  it("refuses an account the directory does not know, and audits the refusal", async () => {
    const result = await loginWithOidc(
      { subject: "sub-ghost", username: "ghost.account" },
      { sourceIp: "192.0.2.11" },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("unauthenticated");

    const audit = await auditRepository.query({ action: "login_failed", limit: 10, offset: 0 });
    const entry = audit.items.find((item) => item.actor === "ghost.account");
    expect(entry?.detail).toMatchObject({ method: "oidc", reason: "not_in_directory" });
  });

  it("gives an account in no group a session with an empty area set (FA-01.4)", async () => {
    const areaId = await areaRepository.createArea({
      name: "Branch network",
      description: "for OIDC login",
      category: "recurring",
    });
    await areaRepository.addEntitlement(areaId, "scriptoria-branch-network");

    const result = await loginWithOidc(
      { subject: "sub-none", username: "admin.none" },
      { sourceIp: null },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.user.areaIds).toEqual([]);
  });

  it("resolves root from the root-group table exactly as the password path does", async () => {
    await db()
      .insert(schema.rootGroups)
      .values({ directoryGroup: "scriptoria-root" });

    const result = await loginWithOidc(
      { subject: "sub-root", username: "platform.root" },
      { sourceIp: null },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.user.role).toBe("root");
  });
});
