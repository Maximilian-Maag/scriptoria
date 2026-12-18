import type { LoginRequest, SessionUser } from "@scriptoria/contracts";
import { isRoot, resolveAreaIds, sameAreaSet } from "@scriptoria/core";
import {
  authenticate,
  resolveDirectoryUser,
  type DirectoryUser,
} from "../auth/directory";
import {
  createSession,
  destroySession,
  readSession,
  scanSessions,
  updateSessionAreas,
  type Session,
} from "../auth/session";
import { areaRepository, auditRepository as audit } from "@scriptoria/db";
import { ok, unauthenticated, type Result } from "../result";

/**
 * FA-01, FA-02, NFR-03.
 *
 * The sequence is the requirement, in order:
 *
 *   1. Bind as the user. Nothing else happens if this fails.
 *   2. Read their groups from AD.
 *   3. **Discard whatever entitlements existed and rebuild them from scratch**
 *      against the admin-maintained mapping.
 *
 * Step 3 is not an optimisation of step 2 — it is the reason the system can
 * claim never to be authoritative for groups. There is no merge, no diff and no
 * "keep what we had if AD is slow". A user whose groups AD no longer reports
 * loses the areas, in the same request.
 */

export async function login(
  request: LoginRequest,
  context: { sourceIp?: string | null },
): Promise<Result<{ session: Session; user: SessionUser }>> {
  const authenticated = await authenticate(request.username, request.password);

  if (!authenticated.ok) {
    await audit.record({
      actor: request.username,
      action: "login_failed",
      subject: request.username,
      outcome: "failure",
      detail: { code: authenticated.code },
      sourceIp: context.sourceIp ?? null,
    });
    return authenticated;
  }

  const directoryUser = authenticated.value;
  return establishSession(directoryUser, context, "password");
}

/**
 * FA-01.2 (as amended), NFR-02, NFR-03 — the OIDC path into the same session.
 *
 * The provider proved the account; the directory still decides what the account
 * may see. Groups are read fresh from the directory at this login and the
 * mapping is resolved against them exactly as in the password path — an OIDC
 * identity whose directory account has no entitled group gets an empty screen
 * (FA-01.4), and one the directory does not know is refused outright.
 */
export async function loginWithOidc(
  identity: { username: string; subject: string },
  context: { sourceIp?: string | null },
): Promise<Result<{ session: Session; user: SessionUser }>> {
  const resolved = await resolveDirectoryUser(identity.username);

  if (!resolved.ok) {
    await audit.record({
      actor: identity.username,
      action: "login_failed",
      subject: identity.username,
      outcome: "failure",
      detail: { code: resolved.code, method: "oidc" },
      sourceIp: context.sourceIp ?? null,
    });
    return resolved;
  }

  if (!resolved.value) {
    await audit.record({
      actor: identity.username,
      action: "login_failed",
      subject: identity.username,
      outcome: "failure",
      detail: { code: "unauthenticated", method: "oidc", reason: "not_in_directory" },
      sourceIp: context.sourceIp ?? null,
    });
    return unauthenticated("This account is not in the directory");
  }

  return establishSession(resolved.value, context, "oidc");
}

/**
 * Steps 2 and 3 of the login sequence shared by both ways in: resolve the
 * directory groups against the mapping, create the session, record the login.
 * The groups are the ones the directory just reported; nothing is carried over
 * from a previous session (FA-02.2).
 */
async function establishSession(
  directoryUser: DirectoryUser,
  context: { sourceIp?: string | null },
  method: "password" | "oidc",
): Promise<Result<{ session: Session; user: SessionUser }>> {
  const [entitlements, rootGroups] = await Promise.all([
    areaRepository.listEntitlements(),
    areaRepository.listRootGroups(),
  ]);

  const areaIds = resolveAreaIds(directoryUser.groups, entitlements);
  const role = isRoot(directoryUser.groups, rootGroups) ? "root" : "administrator";

  const session = await createSession({
    username: directoryUser.username,
    displayName: directoryUser.displayName,
    role,
    groups: directoryUser.groups,
    areaIds,
  });

  await audit.record({
    actor: directoryUser.username,
    action: "login_succeeded",
    subject: directoryUser.username,
    // An empty area set is a valid outcome (FA-01.4), so this is recorded as a
    // successful login. It is still worth being able to find these entries: a
    // user who sees nothing will ask why, and this is the answer.
    detail: { role, groups: directoryUser.groups, areaCount: areaIds.length, method },
    sourceIp: context.sourceIp ?? null,
  });

  return ok({ session, user: toSessionUser(session) });
}

export async function logout(sessionId: string): Promise<Result<null>> {
  const session = await readSession(sessionId);
  if (session) {
    await destroySession(sessionId);
    await audit.record({ actor: session.username, action: "logout", subject: session.username });
  }
  return ok(null);
}

export function toSessionUser(session: Session): SessionUser {
  return {
    username: session.username,
    displayName: session.displayName,
    role: session.role,
    groups: session.groups,
    areaIds: session.areaIds,
    expiresAt: session.expiresAt.toISOString(),
  };
}

/**
 * NFR-03's runtime half. Called after an admin changes a mapping, so live
 * sessions lose an area without being logged out — which a self-contained token
 * could not do, and which is why the session store exists at all.
 *
 * Re-derived from the groups the session already holds rather than from a fresh
 * directory read: the groups are what AD said at login, and the *mapping* is
 * what changed.
 */
export async function refreshSessionEntitlements(session: Session): Promise<string[]> {
  const entitlements = await areaRepository.listEntitlements();
  const areaIds = resolveAreaIds(session.groups, entitlements);
  await updateSessionAreas(session.id, areaIds);
  return areaIds;
}

/**
 * The same thing across every live session, and what FA-11 calls after any
 * change to an area or its entitlements.
 *
 * Without this, revocation would be a promise the product does not keep: the
 * mapping would say one thing and every session opened before the edit would
 * go on seeing the area until its owner happened to sign in again. NFR-03 is
 * not a statement about logins, it is a statement about what the platform is
 * willing to show.
 *
 * Re-derived from the groups each session already holds, never from a fresh
 * directory read. The groups are what the directory said at that login and
 * stay that way until the next one (NFR-03); what changed here is the mapping.
 *
 * The mapping is read once for the whole sweep, so this is one query and one
 * write per session whose area set actually moved. Sessions that are
 * unaffected — the normal case, since most edits touch one area — are left
 * alone rather than rewritten, which also leaves their idle window intact.
 */
export async function refreshAllSessionEntitlements(): Promise<number> {
  const entitlements = await areaRepository.listEntitlements();
  const sessions = await scanSessions();

  let changed = 0;
  for (const { id, data } of sessions) {
    const areaIds = resolveAreaIds(data.groups, entitlements);
    if (sameAreaSet(areaIds, data.areaIds)) continue;
    await updateSessionAreas(id, areaIds);
    changed += 1;
  }
  return changed;
}
