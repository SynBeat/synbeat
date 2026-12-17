/**
 * @synbeat/api — Organization Routes
 *
 * Organization management: list members, update, reset password, disable.
 * All routes require authentication.
 */

import { Hono } from "hono";
import {
  ensureMembership,
  organizationInvitations,
  getDatabase,
  createAccessToken,
  identityDict,
  memberships,
  organizationPolicies,
  organizations,
  nowIso,
  recordEvent,
  type AuthDatabase,
  type AuthMembershipRow,
  type AuthUserRow,
} from "@synbeat/core";
import { randomUUID } from "node:crypto";
import { acceptInvitation, createInvitation, invitationManager, resolveInvitation } from "../services/organizationInvitationService.js";
import { removeOrganizationMembership } from '../services/organizationDeparture.js';
import { wsHub } from "../ws/hub.js";
import { requireAuth } from "./auth.js";
import { HubDatabaseAdapter } from "../db/adapter.js";
import { and, eq } from "drizzle-orm";
import {
  WorkspaceGovernanceError,
  WorkspaceGovernanceService,
  type WorkspaceGovernanceActor,
} from "../services/workspaceGovernanceService.js";

function parsePolicyValues(raw: string | null | undefined): string[] {
  try {
    const value = JSON.parse(raw || "[]");
    return Array.isArray(value) ? value.map((item) => String(item).trim().toLowerCase()).filter(Boolean).slice(0, 128) : [];
  } catch {
    return [];
  }
}

function normalizePolicyValues(input: unknown, fallback: string | null | undefined): string[] {
  if (input === undefined) return parsePolicyValues(fallback);
  return Array.isArray(input) ? input.map((item) => String(item).trim().toLowerCase()).filter(Boolean).slice(0, 128) : [];
}

function normalizeLimit(input: unknown, fallback: number, min: number, max: number): number {
  if (input === undefined) return fallback;
  const value = Number(input);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
}

function policyDict(organizationId: string, row: any): Record<string, unknown> {
  return {
    organization_id: organizationId,
    allowed_capabilities: parsePolicyValues(row?.allowedCapabilitiesJson),
    allowed_harnesses: parsePolicyValues(row?.allowedHarnessesJson),
    max_concurrent_runs: row?.maxConcurrentRuns ?? 0,
    max_run_seconds: row?.maxRunSeconds ?? 86400,
    max_run_starts_per_minute: row?.maxRunStartsPerMinute ?? 0,
    updated_by: row?.updatedBy || "",
    updated_at: row?.updatedAt || null,
  };
}

export function createOrganizationRoutes(db: AuthDatabase) {
  const router = new Hono();
  const workspaceService = new WorkspaceGovernanceService();

  router.get('/invitations', requireAuth(db), c => {
    const user = c.get('user') as AuthUserRow;
    const rows = getDatabase().select({ invitation: organizationInvitations, organization: organizations }).from(organizationInvitations).innerJoin(organizations, eq(organizationInvitations.organizationId, organizations.id)).where(and(eq(organizationInvitations.username, user.username), eq(organizationInvitations.status, 'pending'))).all();
    return c.json({ items: rows.filter(({ invitation }) => Date.parse(invitation.expiresAt) > Date.now()).map(({ invitation: row, organization }) => ({ id: row.id, organization_id: organization.id, organization_name: organization.name, role: row.role, expires_at: row.expiresAt })) });
  });
  router.post('/invitations/preview', requireAuth(db), async c => {
    const { code } = await c.req.json<{ code: string }>();
    if (typeof code !== 'string' || code.length > 128) return c.json({ detail: '请输入有效邀请码。' }, 422);
    const { row, org, inviter } = resolveInvitation({ code }, (c.get('user') as AuthUserRow).username);
    return c.json({ id: row.id, organization_id: org.id, organization_name: org.name, invited_by: inviter, role: row.role, expires_at: row.expiresAt });
  });
  router.post('/invitations/accept', requireAuth(db), async c => {
    const body = await c.req.json<{ code?: string; id?: string }>();
    if (body.code !== undefined && (typeof body.code !== 'string' || body.code.length > 128) || body.id !== undefined && typeof body.id !== 'string') return c.json({ detail: '邀请格式无效。' }, 422);
    const user = c.get('user') as AuthUserRow;
    const result = acceptInvitation(user, body);
    wsHub.subscribeOrganizationMember(result.organization_id, user.publicId);
    await wsHub.broadcastGlobal(result.organization_id, { type: 'team.organization.changed' });
    return c.json(result);
  });
  router.post('/invitations/:id/decline', requireAuth(db), c => {
    const user = c.get('user') as AuthUserRow;
    const { row } = resolveInvitation({ id: (c.req.param('id') || '') }, user.username);
    getDatabase().update(organizationInvitations).set({ status: 'declined' }).where(eq(organizationInvitations.id, row.id)).run();
    return c.json({ ok: true });
  });
  router.get('/:orgId/invitations', requireAuth(db), c => {
    invitationManager(c.get('user') as AuthUserRow, (c.req.param('orgId') || ''));
    const rows = getDatabase().select().from(organizationInvitations).where(eq(organizationInvitations.organizationId, (c.req.param('orgId') || ''))).all();
    return c.json({ items: rows.map(row => ({ id: row.id, username: row.username, role: row.role, status: row.status === 'pending' && Date.parse(row.expiresAt) <= Date.now() ? 'expired' : row.status, expires_at: row.expiresAt })) });
  });
  router.delete('/:orgId/invitations/:id', requireAuth(db), c => {
    invitationManager(c.get('user') as AuthUserRow, (c.req.param('orgId') || ''));
    getDatabase().update(organizationInvitations).set({ status: 'revoked' }).where(and(eq(organizationInvitations.id, (c.req.param('id') || '')), eq(organizationInvitations.organizationId, (c.req.param('orgId') || '')), eq(organizationInvitations.status, 'pending'))).run();
    return c.json({ ok: true });
  });

  /**
   * The "current" organization is the one already authorized by the request
   * token. Tokens without an org context keep the default-organization
   * behavior, so existing sessions are unaffected.
   */
  function currentMembership(user: AuthUserRow): AuthMembershipRow {
    const fromToken = (user as any).__membership as AuthMembershipRow | undefined
    if (fromToken?.status === "active") return fromToken
    return ensureMembership(db, user)
  }

  function workspaceActor(user: AuthUserRow, membership: AuthMembershipRow): WorkspaceGovernanceActor {
    return { organizationId: membership.organizationId, organizationRole: membership.role, user };
  }

  function workspaceError(c: any, error: unknown) {
    if (error instanceof WorkspaceGovernanceError) return c.json({ detail: error.message }, error.status);
    throw error;
  }

  // ── GET /organizations — organizations the caller belongs to ──────
  router.get("/", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const rows = getDatabase().select({
      id: organizations.id,
      slug: organizations.slug,
      name: organizations.name,
      createdAt: organizations.createdAt,
      membershipId: memberships.id,
      role: memberships.role,
    }).from(memberships)
      .innerJoin(organizations, eq(memberships.organizationId, organizations.id))
      .where(and(eq(memberships.userId, user.id), eq(memberships.status, "active")))
      .all()
    return c.json({
      items: rows.filter(row => !row.id.startsWith('personal-')).map((row) => ({
        id: row.id,
        slug: row.slug,
        name: row.name,
        role: row.role,
        membership_id: row.membershipId,
        created_at: row.createdAt,
      })),
    })
  });

  // ── POST /organizations — create an organization (creator = owner) ──
  router.post("/", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const body = (await c.req.json()) as { slug?: unknown; name?: unknown };
    const slug = String(body.slug || randomUUID()).trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
    const name = String(body.name || "").trim().slice(0, 120);
    if (!slug || slug.startsWith('personal-') || !name) return c.json({ detail: "slug 和 name 不能为空。" }, 422);
    const orgDb = getDatabase();
    if (orgDb.select({ id: organizations.id }).from(organizations).where(eq(organizations.slug, slug)).get()) {
      return c.json({ detail: "组织 slug 已存在。" }, 409);
    }
    const now = nowIso();
    const organizationId = randomUUID();
    orgDb.transaction(tx => {
      tx.insert(organizations).values({ id: organizationId, slug, name, createdAt: now }).run();
      tx.insert(memberships).values({
        id: randomUUID(),
        organizationId,
        userId: user.id,
        role: "owner",
        status: "active",
        createdAt: now,
      }).run();
      recordEvent(new HubDatabaseAdapter(orgDb, organizationId), user.username, "", "organization.created", "organization", organizationId, { slug, name });
    });
    wsHub.subscribeOrganizationMember(organizationId, user.publicId);
    return c.json({ id: organizationId, slug, name, created_at: now, role: "owner" }, 201);
  });

  // The previous add-member endpoint now creates a pending invitation.
  router.post('/:orgId/members', requireAuth(db), async c => c.json(createInvitation(c.get('user') as AuthUserRow, (c.req.param('orgId') || ''), await c.req.json()), 201));

  router.post('/:orgId/leave', requireAuth(db), c => {
    const user = c.get('user') as AuthUserRow;
    const orgId = c.req.param('orgId') || '';
    const member = db.getMembershipByOrg(orgId, user.id);
    if (orgId.startsWith('personal-') || member?.status !== 'active') return c.json({ detail: '不是该组织的成员。' }, 403);
    if (member.role === 'owner' && !db.listMembershipsByOrg(orgId).some(m => m.user.id !== user.id && m.membership.status === 'active' && m.membership.role === 'owner')) return c.json({ detail: '退出前请先移交组织所有权。' }, 409);
    const signInRequired = ensureMembership(db, user).organizationId === orgId;
    removeOrganizationMembership(db, member, user);
    return c.json({ ok: true, sign_in_required: signInRequired });
  });

  // ── POST /organizations/:orgId/switch — re-issue token in org context ──
  router.post("/:orgId/switch", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const organizationId = c.req.param("orgId") || "";
    const membership = db.getMembershipByOrg(organizationId, user.id);
    if (!membership || membership.status !== "active") {
      return c.json({ detail: "你不是该组织的活跃成员。" }, 403);
    }
    const identity = identityDict(db, user, organizationId);
    const token = await createAccessToken({
      sub: user.username,
      uid: user.publicId,
      org_id: organizationId,
      role: identity.role,
      token_use: "user",
    });
    return c.json({ access_token: token, token_type: "bearer", ...identity });
  });

  // ── GET /organizations/current ─────────────────────────────────────
  router.get("/current", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const membership = currentMembership(user);
    return c.json({
      id: membership.organizationId,
      slug: db.getOrganization(membership.organizationId)?.slug,
      name: db.getOrganization(membership.organizationId)?.name,
      membership_id: membership.id,
      role: user.role,
      membership_role: membership.role,
    });
  });

  // ── GET/PATCH /organizations/current/policy ────────────────────────
  router.get("/current/policy", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const membership = currentMembership(user);
    const row = getDatabase().select().from(organizationPolicies)
      .where(eq(organizationPolicies.organizationId, membership.organizationId)).get();
    return c.json(policyDict(membership.organizationId, row));
  });

  router.patch("/current/policy", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const membership = currentMembership(user);
    if (membership.role !== "admin" && membership.role !== "owner") {
      return c.json({ detail: "Admin or owner role required" }, 403);
    }
    const body = (await c.req.json()) as {
      allowed_capabilities?: unknown;
      allowed_harnesses?: unknown;
      max_concurrent_runs?: unknown;
      max_run_seconds?: unknown;
      max_run_starts_per_minute?: unknown;
    };
    const current = getDatabase().select().from(organizationPolicies)
      .where(eq(organizationPolicies.organizationId, membership.organizationId)).get();
    const capabilities = normalizePolicyValues(body.allowed_capabilities, current?.allowedCapabilitiesJson);
    const harnesses = normalizePolicyValues(body.allowed_harnesses, current?.allowedHarnessesJson);
    const maxConcurrentRuns = normalizeLimit(body.max_concurrent_runs, current?.maxConcurrentRuns ?? 0, 0, 10000);
    const maxRunSeconds = normalizeLimit(body.max_run_seconds, current?.maxRunSeconds ?? 86400, 0, 86400);
    const maxRunStartsPerMinute = normalizeLimit(body.max_run_starts_per_minute, current?.maxRunStartsPerMinute ?? 0, 0, 100000);
    const now = nowIso();
    const policyDb = getDatabase();
    if (current) {
      policyDb.update(organizationPolicies).set({
        allowedCapabilitiesJson: JSON.stringify(capabilities),
        allowedHarnessesJson: JSON.stringify(harnesses),
        maxConcurrentRuns,
        maxRunSeconds,
        maxRunStartsPerMinute,
        updatedBy: user.username,
        updatedAt: now,
      }).where(eq(organizationPolicies.organizationId, membership.organizationId)).run();
    } else {
      policyDb.insert(organizationPolicies).values({
        organizationId: membership.organizationId,
        allowedCapabilitiesJson: JSON.stringify(capabilities),
        allowedHarnessesJson: JSON.stringify(harnesses),
        maxConcurrentRuns,
        maxRunSeconds,
        maxRunStartsPerMinute,
        updatedBy: user.username,
        updatedAt: now,
      }).run();
    }
    recordEvent(new HubDatabaseAdapter(policyDb, membership.organizationId), user.username, "", "organization.policy_updated", "organization", membership.organizationId, {
      allowed_capabilities: capabilities,
      allowed_harnesses: harnesses,
      max_concurrent_runs: maxConcurrentRuns,
      max_run_seconds: maxRunSeconds,
      max_run_starts_per_minute: maxRunStartsPerMinute,
    });
    return c.json(policyDict(membership.organizationId, policyDb.select().from(organizationPolicies).where(eq(organizationPolicies.organizationId, membership.organizationId)).get()));
  });

  // ── GET/POST /organizations/current/workspaces ─────────────────────
  router.get("/current/workspaces", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const membership = currentMembership(user);
    try {
      return c.json({ organization_id: membership.organizationId, items: workspaceService.listWorkspaces(workspaceActor(user, membership)) });
    } catch (error) {
      return workspaceError(c, error);
    }
  });

  router.post("/current/workspaces", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const membership = currentMembership(user);
    const body = (await c.req.json()) as { slug?: unknown; name?: unknown };
    try {
      return c.json(workspaceService.createWorkspace(workspaceActor(user, membership), body), 201);
    } catch (error) {
      return workspaceError(c, error);
    }
  });

  // ── Workspace invitations ───────────────────────────────────────────
  router.get("/current/workspace-invitations", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const membership = currentMembership(user);
    try {
      return c.json({ items: workspaceService.listMyInvitations(workspaceActor(user, membership)) });
    } catch (error) {
      return workspaceError(c, error);
    }
  });

  router.post("/current/workspace-invitations/:invitationId/accept", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const membership = currentMembership(user);
    try {
      return c.json(workspaceService.respondToInvitation(workspaceActor(user, membership), c.req.param("invitationId") || "", true));
    } catch (error) {
      return workspaceError(c, error);
    }
  });

  router.post("/current/workspace-invitations/:invitationId/decline", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const membership = currentMembership(user);
    try {
      return c.json(workspaceService.respondToInvitation(workspaceActor(user, membership), c.req.param("invitationId") || "", false));
    } catch (error) {
      return workspaceError(c, error);
    }
  });

  // ── GET/PATCH /organizations/current/workspaces/:workspaceId/policy ─
  router.get("/current/workspaces/:workspaceId/policy", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const membership = currentMembership(user);
    const workspaceId = c.req.param("workspaceId") || "";
    try {
      return c.json(workspaceService.getPolicy(workspaceActor(user, membership), workspaceId));
    } catch (error) {
      return workspaceError(c, error);
    }
  });

  router.patch("/current/workspaces/:workspaceId/policy", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const membership = currentMembership(user);
    const workspaceId = c.req.param("workspaceId") || "";
    const body = (await c.req.json()) as { allowed_capabilities?: unknown; allowed_harnesses?: unknown; max_concurrent_runs?: unknown; max_run_seconds?: unknown; max_run_starts_per_minute?: unknown };
    try {
      return c.json(workspaceService.updatePolicy(workspaceActor(user, membership), workspaceId, body));
    } catch (error) {
      return workspaceError(c, error);
    }
  });

  // ── Workspace membership management ────────────────────────────────
  router.get("/current/workspaces/:workspaceId/members", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const membership = currentMembership(user);
    const workspaceId = c.req.param("workspaceId") || "";
    try {
      return c.json({ workspace_id: workspaceId, items: workspaceService.listMembers(workspaceActor(user, membership), workspaceId) });
    } catch (error) {
      return workspaceError(c, error);
    }
  });

  router.post("/current/workspaces/:workspaceId/members", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const membership = currentMembership(user);
    const workspaceId = c.req.param("workspaceId") || "";
    const body = (await c.req.json()) as { user_id?: unknown; role?: unknown };
    try {
      return c.json(workspaceService.addMember(workspaceActor(user, membership), workspaceId, body), 201);
    } catch (error) {
      return workspaceError(c, error);
    }
  });

  router.get("/current/workspaces/:workspaceId/invitations", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const membership = currentMembership(user);
    const workspaceId = c.req.param("workspaceId") || "";
    try {
      return c.json({ workspace_id: workspaceId, items: workspaceService.listWorkspaceInvitations(workspaceActor(user, membership), workspaceId) });
    } catch (error) {
      return workspaceError(c, error);
    }
  });

  router.post("/current/workspaces/:workspaceId/invitations", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const membership = currentMembership(user);
    const workspaceId = c.req.param("workspaceId") || "";
    const body = (await c.req.json()) as { user_id?: unknown; role?: unknown };
    try {
      return c.json(workspaceService.inviteMember(workspaceActor(user, membership), workspaceId, body), 201);
    } catch (error) {
      return workspaceError(c, error);
    }
  });

  router.delete("/current/workspaces/:workspaceId/invitations/:invitationId", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const membership = currentMembership(user);
    const workspaceId = c.req.param("workspaceId") || "";
    try {
      workspaceService.revokeInvitation(workspaceActor(user, membership), workspaceId, c.req.param("invitationId") || "");
      return c.json({ ok: true });
    } catch (error) {
      return workspaceError(c, error);
    }
  });

  router.patch("/current/workspaces/:workspaceId/members/:userId", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const membership = currentMembership(user);
    const workspaceId = c.req.param("workspaceId") || "";
    const targetId = c.req.param("userId") || "";
    const body = (await c.req.json()) as { role?: unknown };
    try {
      return c.json(workspaceService.updateMemberRole(workspaceActor(user, membership), workspaceId, targetId, body));
    } catch (error) {
      return workspaceError(c, error);
    }
  });

  router.delete("/current/workspaces/:workspaceId/members/:userId", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const membership = currentMembership(user);
    const workspaceId = c.req.param("workspaceId") || "";
    const targetId = c.req.param("userId") || "";
    try {
      workspaceService.removeMember(workspaceActor(user, membership), workspaceId, targetId);
      return c.json({ ok: true });
    } catch (error) {
      return workspaceError(c, error);
    }
  });

  // ── GET /organizations/current/members ─────────────────────────────
  router.get("/current/members", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const mine = currentMembership(user);
    const status = c.req.query("status") || "active";
    const rows = db.listMembershipsByOrg(mine.organizationId);
    return c.json({
      organization_id: mine.organizationId,
      items: rows
        .filter((r) => r.membership.status === status)
        .map((r) => ({
          user_id: r.user.publicId,
          membership_id: r.membership.id,
          username: r.user.username,
          avatar_data_url: r.user.avatarDataUrl || null,
          email: r.user.id === user.id ? r.user.email : undefined,
          role: r.user.role,
          membership_role: r.membership.role,
          status: r.membership.status,
          created_at: r.membership.createdAt,
        })),
    });
  });

  // ── PATCH /organizations/current/members/:userId ───────────────────
  router.patch("/current/members/:userId", requireAuth(db), async (c) => {
    const caller = c.get("user") as AuthUserRow;
    const callerMembership = currentMembership(caller);
    if (callerMembership.role !== "admin" && callerMembership.role !== "owner") {
      return c.json({ detail: "Admin or owner role required" }, 403);
    }
    const targetUserId = c.req.param("userId");
    const body = (await c.req.json()) as { email?: string; role?: string };
    // Find target user by publicId
    const allMembers = db.listMembershipsByOrg(callerMembership.organizationId);
    const target = allMembers.find((m) => m.user.publicId === targetUserId);
    if (!target) return c.json({ detail: "Member not found" }, 404);
    if (body.email !== undefined) return c.json({ detail: '组织管理员不能修改成员的账号邮箱。' }, 403);
    if (body.role !== undefined && !['member', 'admin', 'owner'].includes(body.role)) return c.json({ detail: '无效的组织角色。' }, 422);
    if (callerMembership.role !== 'owner' && (target.membership.role !== 'member' || body.role !== 'member')) return c.json({ detail: '只有所有者可以管理管理员和所有者。' }, 403);
    if (target.membership.role === 'owner' && body.role !== undefined && body.role !== 'owner' && allMembers.filter(m => m.membership.status === 'active' && m.membership.role === 'owner').length <= 1) return c.json({ detail: '请先指定另一位所有者。' }, 409);
    // Update role if provided (on membership)
    if (body.role !== undefined) {
      db.updateMembershipRole(target.membership.id, body.role);
    }
    return c.json({
      user_id: target.user.publicId,
      membership_id: target.membership.id,
      username: target.user.username,
      email: caller.id === target.user.id ? target.user.email : null,
      role: target.user.role,
      membership_role: body.role ?? target.membership.role,
      status: target.membership.status,
    });
  });

  // Passwords belong to the account, not to any of its organizations.
  router.post('/current/members/:userId/reset-password', requireAuth(db), c => c.json({ detail: 'Organization administrators cannot reset account passwords.' }, 403));

  // ── DELETE /organizations/current/members/:userId ──────────────────
  router.delete("/current/members/:userId", requireAuth(db), async (c) => {
    const caller = c.get("user") as AuthUserRow;
    const callerMembership = currentMembership(caller);
    if (callerMembership.role !== "admin" && callerMembership.role !== "owner") {
      return c.json({ detail: "Admin or owner role required" }, 403);
    }
    const targetUserId = c.req.param("userId");
    const allMembers = db.listMembershipsByOrg(callerMembership.organizationId);
    const target = allMembers.find((m) => m.user.publicId === targetUserId);
    if (!target) return c.json({ detail: "Member not found" }, 404);
    if (target.membership.role === 'owner' || callerMembership.role !== 'owner' && target.membership.role !== 'member') return c.json({ detail: '请由所有者调整成员角色后再移除。' }, 403);
    // Don't allow disabling yourself
    if (target.user.id === caller.id) {
      return c.json({ detail: "Cannot disable yourself" }, 400);
    }
    removeOrganizationMembership(db, target.membership, target.user);
    return c.json({ ok: true });
  });

  return router;
}
