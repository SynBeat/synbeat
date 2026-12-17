import { isAgentWorkspace, requireRoomPermission } from '../middleware/auth.js'
import {
  agents, getDatabase,
  memberships,
  roomWorkspaceResources, teamRooms,
  notifications,
  nowIso,
  organizationPolicies,
  recordEvent,
  users,
  workspaceInvitations,
  workspaceMembers,
  workspacePolicies,
  workspaces,
  type AuthUserRow,
} from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { projectDirectory } from '../workspacePaths.js'

export type WorkspaceRole = 'owner' | 'manager' | 'member' | 'viewer'
export type WorkspacePermission = 'read' | 'write' | 'manage'

export interface WorkspaceGovernanceActor {
  organizationId: string
  organizationRole: string
  user: AuthUserRow
}

export interface WorkspacePolicyInput {
  allowed_capabilities?: unknown
  allowed_harnesses?: unknown
  max_concurrent_runs?: unknown
  max_run_seconds?: unknown
  max_run_starts_per_minute?: unknown
}

export class WorkspaceGovernanceError extends Error {
  constructor(public readonly status: 403 | 404 | 409 | 422, message: string) {
    super(message)
    this.name = 'WorkspaceGovernanceError'
  }
}

function parsePolicyValues(raw: string | null | undefined): string[] {
  try {
    const value = JSON.parse(raw || '[]')
    return Array.isArray(value)
      ? value.map((item) => String(item).trim().toLowerCase()).filter(Boolean).slice(0, 128)
      : []
  } catch {
    return []
  }
}

function normalizePolicyValues(input: unknown, fallback: string | null | undefined): string[] {
  if (input === undefined) return parsePolicyValues(fallback)
  return Array.isArray(input)
    ? input.map((item) => String(item).trim().toLowerCase()).filter(Boolean).slice(0, 128)
    : []
}

function normalizeLimit(input: unknown, fallback: number, min: number, max: number): number {
  if (input === undefined) return fallback
  const value = Number(input)
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback
}

function normalizeSlug(input: unknown): string {
  return String(input || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80)
}

function normalizeName(input: unknown): string {
  return String(input || '').trim().slice(0, 120)
}

function normalizeWorkspaceRole(input: unknown): Exclude<WorkspaceRole, 'owner'> {
  return input === 'manager' || input === 'viewer' ? input : 'member'
}

function workspaceDict(row: any, relationship?: string, myRole?: string | null): Record<string, unknown> {
  return {
    id: row.id,
    organization_id: row.organizationId,
    slug: row.slug,
    name: row.name,
    kind: row.kind || (String(row.slug || '').startsWith('personal-') ? 'personal' : 'project'),
    visibility: row.visibility || (String(row.slug || '').startsWith('personal-') ? 'personal' : 'members'),
    storage_kind: row.storageKind || 'hub_local',
    relationship: relationship || null,
    my_role: myRole || null,
    status: row.status,
    created_by: row.createdBy,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

function workspaceInvitationDict(row: any, workspace: any, invitee: any): Record<string, unknown> {
  return {
    id: row.id,
    organization_id: row.organizationId,
    workspace_id: row.workspaceId,
    workspace_name: workspace?.name || '',
    workspace_kind: workspace?.kind || 'project',
    invitee_user_id: invitee?.publicId || String(row.inviteeUserId),
    invitee_username: invitee?.username || '',
    role: row.role,
    status: row.status,
    invited_by: row.invitedBy,
    expires_at: row.expiresAt || null,
    responded_at: row.respondedAt || null,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

function workspacePolicyDict(organizationId: string, workspaceId: string, row: any): Record<string, unknown> {
  return {
    organization_id: organizationId,
    workspace_id: workspaceId,
    allowed_capabilities: parsePolicyValues(row?.allowedCapabilitiesJson),
    allowed_harnesses: parsePolicyValues(row?.allowedHarnessesJson),
    max_concurrent_runs: row?.maxConcurrentRuns ?? 0,
    max_run_seconds: row?.maxRunSeconds ?? 86400,
    max_run_starts_per_minute: row?.maxRunStartsPerMinute ?? 0,
    updated_by: row?.updatedBy || '',
    updated_at: row?.updatedAt || null,
  }
}

function workspaceMemberDict(row: any, user: any): Record<string, unknown> {
  return {
    user_id: user?.publicId || String(row.userId),
    username: user?.username || '',
    email: user?.email || null,
    workspace_id: row.workspaceId,
    role: row.role,
    status: row.status,
    created_by: row.createdBy,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

/** Owns Workspace lifecycle, policy and membership invariants for the Hub control plane. */
export class WorkspaceGovernanceService {
  constructor(private readonly db: ReturnType<typeof getDatabase> = getDatabase()) {}

  ensurePersonalWorkspace(actor: WorkspaceGovernanceActor): any {
    const slug = `personal-${actor.user.publicId}`.slice(0, 80)
    const existing = this.db.select().from(workspaces).where(and(
      eq(workspaces.organizationId, actor.organizationId),
      eq(workspaces.slug, slug),
    )).get()
    if (existing) return existing

    const now = nowIso()
    const personalId = randomUUID()
    const workspace = {
      id: personalId, organizationId: actor.organizationId, slug,
      name: `${actor.user.username} 的个人空间`, status: 'active' as const,
      kind: 'personal' as const, visibility: 'personal' as const,
      storageKind: 'hub_local' as const, storageConfigJson: JSON.stringify({ userRootDirectory: actor.user.publicId }),
      createdBy: actor.user.username, createdAt: now, updatedAt: now,
    }
    this.db.transaction((tx) => {
      tx.insert(workspaces).values(workspace).run()
      tx.insert(workspaceMembers).values({
        id: randomUUID(), organizationId: actor.organizationId, workspaceId: workspace.id,
        userId: actor.user.id, role: 'owner', status: 'active', createdBy: actor.user.username,
        createdAt: now, updatedAt: now,
      }).run()
      recordEvent(this.adapter(actor.organizationId), actor.user.username, '', 'workspace.personal_created', 'workspace', workspace.id, { slug }, tx)
    })
    return workspace
  }

  listWorkspaces(actor: WorkspaceGovernanceActor): Record<string, unknown>[] {
    this.ensurePersonalWorkspace(actor)
    const rows = this.db.select().from(workspaces).where(eq(workspaces.organizationId, actor.organizationId)).all()
    const memberRows = this.db.select().from(workspaceMembers).where(and(
      eq(workspaceMembers.organizationId, actor.organizationId),
      eq(workspaceMembers.userId, actor.user.id),
      eq(workspaceMembers.status, 'active'),
    )).all()
    const memberByWorkspace = new Map(memberRows.map((row) => [row.workspaceId, row]))
    const resources = this.db.select().from(roomWorkspaceResources).where(eq(roomWorkspaceResources.organizationId, actor.organizationId)).all()
    const hidden = new Set<string>()
    for (const room of this.db.select().from(teamRooms).where(eq(teamRooms.organizationId, actor.organizationId)).all()) {
      if (room.spaceMode === 'dedicated' && !memberByWorkspace.has(room.workspaceId)) hidden.add(room.workspaceId)
    }
    for (const resource of resources) {
      const room = this.db.select().from(teamRooms).where(eq(teamRooms.id, resource.roomId)).get()
      if (!room || room.status !== 'active' || (room.conversationKind === 'agent_team' && room.createdByUserId !== actor.user.id)) { hidden.add(resource.workspaceId); continue }
      try { requireRoomPermission({ ...actor.user, __jwtPayload: { org_id: actor.organizationId } } as AuthUserRow, room.id) } catch { hidden.add(resource.workspaceId); continue }
      const inherited = memberByWorkspace.get(room.workspaceId)
      if (inherited) memberByWorkspace.set(resource.workspaceId, { ...inherited, workspaceId: resource.workspaceId })
    }

    const agentProjects = new Set(this.db.select({id: agents.id}).from(agents)
      .where(eq(agents.organizationId, actor.organizationId)).all().map(agent => ('agent-' + agent.id).slice(0, 80)))
    const canSeeAll = actor.organizationRole === 'owner' || actor.organizationRole === 'admin'
    return rows
      .filter((row) => !hidden.has(row.id))
      .filter((row) => row.kind === 'personal' || agentProjects.has(row.slug)
        ? memberByWorkspace.has(row.id)
        : canSeeAll || row.visibility === 'organization' || memberByWorkspace.has(row.id))
      .map((row) => {
        const member = memberByWorkspace.get(row.id)
        const relationship = row.kind === 'personal'
          ? 'personal'
          : row.visibility === 'organization' && !member
            ? 'company'
            : member?.role === 'owner' || row.createdBy === actor.user.username
              ? 'owned'
              : 'shared'
        return workspaceDict(row, relationship, member?.role || (canSeeAll ? 'organization_admin' : null))
      })
  }

  createWorkspace(actor: WorkspaceGovernanceActor, input: { slug?: unknown; name?: unknown }): Record<string, unknown> {
    const slug = normalizeSlug(input.slug)
    const name = normalizeName(input.name)
    if (!slug || !name) throw new WorkspaceGovernanceError(422, 'slug 和 name 不能为空。')
    const duplicate = this.db.select({ id: workspaces.id }).from(workspaces).where(and(
      eq(workspaces.organizationId, actor.organizationId),
      eq(workspaces.slug, slug),
    )).get()
    if (duplicate) throw new WorkspaceGovernanceError(409, 'Workspace slug 已存在。')

    const now = nowIso()
    const id = randomUUID()
    const workspace = {
      id, organizationId: actor.organizationId, slug, name, status: 'active' as const,
      kind: 'project' as const, visibility: 'members' as const,
      storageKind: 'hub_local' as const, storageConfigJson: JSON.stringify({ projectDirectory: projectDirectory(actor.organizationId, actor.user.publicId, id, name, slug.startsWith('agent-') ? 'agent' : 'project') }),
      createdBy: actor.user.username, createdAt: now, updatedAt: now,
    }
    this.db.transaction((tx) => {
      tx.insert(workspaces).values(workspace).run()
      tx.insert(workspaceMembers).values({
        id: randomUUID(), organizationId: actor.organizationId, workspaceId: workspace.id,
        userId: actor.user.id, role: 'owner', status: 'active', createdBy: actor.user.username,
        createdAt: now, updatedAt: now,
      }).run()
      recordEvent(this.adapter(actor.organizationId), actor.user.username, '', 'workspace.created', 'workspace', workspace.id, { slug, name }, tx)
    })
    return workspaceDict(workspace, 'owned', 'owner')
  }

  listMyInvitations(actor: WorkspaceGovernanceActor): Record<string, unknown>[] {
    const rows = this.db.select().from(workspaceInvitations).where(and(
      eq(workspaceInvitations.organizationId, actor.organizationId),
      eq(workspaceInvitations.inviteeUserId, actor.user.id),
      eq(workspaceInvitations.status, 'pending'),
    )).all()
    const now = Date.now()
    return rows.filter((row) => !row.expiresAt || Date.parse(row.expiresAt) > now).map((row) => workspaceInvitationDict(
      row,
      this.db.select().from(workspaces).where(and(eq(workspaces.id, row.workspaceId), eq(workspaces.organizationId, actor.organizationId))).get(),
      actor.user,
    ))
  }

  listWorkspaceInvitations(actor: WorkspaceGovernanceActor, workspaceId: string): Record<string, unknown>[] {
    this.requirePermission(actor, workspaceId, 'manage')
    const workspace = this.db.select().from(workspaces).where(and(eq(workspaces.id, workspaceId), eq(workspaces.organizationId, actor.organizationId))).get()
    return this.db.select().from(workspaceInvitations).where(and(
      eq(workspaceInvitations.organizationId, actor.organizationId),
      eq(workspaceInvitations.workspaceId, workspaceId),
    )).all().map((row) => workspaceInvitationDict(
      row,
      workspace,
      this.db.select().from(users).where(eq(users.id, row.inviteeUserId)).get(),
    ))
  }

  inviteMember(actor: WorkspaceGovernanceActor, workspaceId: string, input: { user_id?: unknown; role?: unknown }): Record<string, unknown> {
    this.requirePermission(actor, workspaceId, 'manage')
    const workspace = this.db.select().from(workspaces).where(and(eq(workspaces.id, workspaceId), eq(workspaces.organizationId, actor.organizationId))).get()
    if (!workspace) throw new WorkspaceGovernanceError(404, 'Workspace 不存在。')
    if (workspace.kind === 'personal') throw new WorkspaceGovernanceError(409, '个人 Workspace 不能邀请成员，请先创建项目 Workspace。')
    const target = this.findActiveOrganizationMember(actor.organizationId, String(input.user_id || '').trim())
    if (!target) throw new WorkspaceGovernanceError(404, '组织成员不存在或未激活。')
    const activeMember = this.findWorkspaceMember(actor.organizationId, workspaceId, target.id)
    if (activeMember?.status === 'active') throw new WorkspaceGovernanceError(409, '该成员已在 Workspace 中。')
    const role = normalizeWorkspaceRole(input.role)
    const now = nowIso()
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
    const existing = this.db.select().from(workspaceInvitations).where(and(
      eq(workspaceInvitations.organizationId, actor.organizationId),
      eq(workspaceInvitations.workspaceId, workspaceId),
      eq(workspaceInvitations.inviteeUserId, target.id),
    )).get()
    const invitationId = existing?.id || randomUUID()
    const invitation = existing
      ? { ...existing, role, status: 'pending' as const, invitedBy: actor.user.username, expiresAt, respondedAt: null, updatedAt: now }
      : { id: invitationId, organizationId: actor.organizationId, workspaceId, inviteeUserId: target.id, role, status: 'pending' as const, invitedBy: actor.user.username, expiresAt, respondedAt: null, createdAt: now, updatedAt: now }
    this.db.transaction((tx) => {
      if (existing) tx.update(workspaceInvitations).set({ role, status: 'pending', invitedBy: actor.user.username, expiresAt, respondedAt: null, updatedAt: now }).where(eq(workspaceInvitations.id, existing.id)).run()
      else tx.insert(workspaceInvitations).values(invitation).run()
      tx.insert(notifications).values({
        id: randomUUID(), organizationId: actor.organizationId, userId: target.id,
        kind: 'workspace_invitation', title: `${actor.user.username} 邀请你加入 Workspace`,
        body: `${workspace.name} · ${role === 'manager' ? '管理者' : role === 'viewer' ? '只读' : '成员'}`,
        sourceType: 'workspace_invitation', sourceId: invitationId, readAt: null, createdAt: now,
      }).run()
      recordEvent(this.adapter(actor.organizationId), actor.user.username, '', 'workspace.member_invited', 'workspace', workspaceId, { invitation_id: invitationId, user_id: target.publicId, role }, tx)
    })
    return workspaceInvitationDict(invitation, workspace, target)
  }

  respondToInvitation(actor: WorkspaceGovernanceActor, invitationId: string, accept: boolean): Record<string, unknown> {
    const row = this.db.select().from(workspaceInvitations).where(and(
      eq(workspaceInvitations.id, invitationId),
      eq(workspaceInvitations.organizationId, actor.organizationId),
      eq(workspaceInvitations.inviteeUserId, actor.user.id),
    )).get()
    if (!row || row.status !== 'pending') throw new WorkspaceGovernanceError(404, '邀请不存在或已处理。')
    if (row.expiresAt && Date.parse(row.expiresAt) <= Date.now()) throw new WorkspaceGovernanceError(409, '邀请已过期，请联系 Workspace 管理者重新邀请。')
    const workspace = this.db.select().from(workspaces).where(and(eq(workspaces.id, row.workspaceId), eq(workspaces.organizationId, actor.organizationId))).get()
    if (!workspace || workspace.status !== 'active') throw new WorkspaceGovernanceError(404, 'Workspace 不存在或已归档。')
    const now = nowIso()
    const member = this.findWorkspaceMember(actor.organizationId, row.workspaceId, actor.user.id)
    this.db.transaction((tx) => {
      tx.update(workspaceInvitations).set({ status: accept ? 'accepted' : 'declined', respondedAt: now, updatedAt: now }).where(eq(workspaceInvitations.id, row.id)).run()
      if (accept) {
        if (member) tx.update(workspaceMembers).set({ role: row.role, status: 'active', updatedAt: now }).where(eq(workspaceMembers.id, member.id)).run()
        else tx.insert(workspaceMembers).values({ id: randomUUID(), organizationId: actor.organizationId, workspaceId: row.workspaceId, userId: actor.user.id, role: row.role, status: 'active', createdBy: row.invitedBy, createdAt: now, updatedAt: now }).run()
      }
      recordEvent(this.adapter(actor.organizationId), actor.user.username, '', accept ? 'workspace.invitation_accepted' : 'workspace.invitation_declined', 'workspace', row.workspaceId, { invitation_id: row.id }, tx)
    })
    return workspaceInvitationDict({ ...row, status: accept ? 'accepted' : 'declined', respondedAt: now, updatedAt: now }, workspace, actor.user)
  }

  revokeInvitation(actor: WorkspaceGovernanceActor, workspaceId: string, invitationId: string): void {
    this.requirePermission(actor, workspaceId, 'manage')
    const row = this.db.select().from(workspaceInvitations).where(and(
      eq(workspaceInvitations.id, invitationId),
      eq(workspaceInvitations.organizationId, actor.organizationId),
      eq(workspaceInvitations.workspaceId, workspaceId),
    )).get()
    if (!row || row.status !== 'pending') throw new WorkspaceGovernanceError(404, '待处理邀请不存在。')
    const now = nowIso()
    this.db.transaction((tx) => {
      tx.update(workspaceInvitations).set({ status: 'revoked', respondedAt: now, updatedAt: now }).where(eq(workspaceInvitations.id, invitationId)).run()
      recordEvent(this.adapter(actor.organizationId), actor.user.username, '', 'workspace.invitation_revoked', 'workspace', workspaceId, { invitation_id: invitationId }, tx)
    })
  }

  getPolicy(actor: WorkspaceGovernanceActor, workspaceId: string): Record<string, unknown> {
    this.requirePermission(actor, workspaceId, 'read')
    const row = this.db.select().from(workspacePolicies).where(and(
      eq(workspacePolicies.organizationId, actor.organizationId),
      eq(workspacePolicies.workspaceId, workspaceId),
    )).get()
    return workspacePolicyDict(actor.organizationId, workspaceId, row)
  }

  updatePolicy(actor: WorkspaceGovernanceActor, workspaceId: string, input: WorkspacePolicyInput): Record<string, unknown> {
    this.requirePermission(actor, workspaceId, 'manage')
    const current = this.db.select().from(workspacePolicies).where(and(
      eq(workspacePolicies.organizationId, actor.organizationId),
      eq(workspacePolicies.workspaceId, workspaceId),
    )).get()
    const values = {
      allowedCapabilitiesJson: JSON.stringify(normalizePolicyValues(input.allowed_capabilities, current?.allowedCapabilitiesJson)),
      allowedHarnessesJson: JSON.stringify(normalizePolicyValues(input.allowed_harnesses, current?.allowedHarnessesJson)),
      maxConcurrentRuns: normalizeLimit(input.max_concurrent_runs, current?.maxConcurrentRuns ?? 0, 0, 10000),
      maxRunSeconds: normalizeLimit(input.max_run_seconds, current?.maxRunSeconds ?? 86400, 0, 86400),
      maxRunStartsPerMinute: normalizeLimit(input.max_run_starts_per_minute, current?.maxRunStartsPerMinute ?? 0, 0, 100000),
      updatedBy: actor.user.username,
      updatedAt: nowIso(),
    }
    this.db.transaction((tx) => {
      if (current) {
        tx.update(workspacePolicies).set(values).where(and(
          eq(workspacePolicies.id, current.id),
          eq(workspacePolicies.organizationId, actor.organizationId),
        )).run()
      } else {
        tx.insert(workspacePolicies).values({ id: randomUUID(), organizationId: actor.organizationId, workspaceId, ...values }).run()
      }
      recordEvent(this.adapter(actor.organizationId), actor.user.username, '', 'workspace.policy_updated', 'workspace', workspaceId, {
        allowed_capabilities: JSON.parse(values.allowedCapabilitiesJson),
        allowed_harnesses: JSON.parse(values.allowedHarnessesJson),
        max_concurrent_runs: values.maxConcurrentRuns,
        max_run_seconds: values.maxRunSeconds,
        max_run_starts_per_minute: values.maxRunStartsPerMinute,
      }, tx)
    })
    const updated = this.db.select().from(workspacePolicies).where(and(
      eq(workspacePolicies.organizationId, actor.organizationId),
      eq(workspacePolicies.workspaceId, workspaceId),
    )).get()
    return workspacePolicyDict(actor.organizationId, workspaceId, updated)
  }

  listMembers(actor: WorkspaceGovernanceActor, workspaceId: string): Record<string, unknown>[] {
    this.requirePermission(actor, workspaceId, 'read')
    const rows = this.db.select().from(workspaceMembers).where(and(
      eq(workspaceMembers.organizationId, actor.organizationId),
      eq(workspaceMembers.workspaceId, workspaceId),
      eq(workspaceMembers.status, 'active'),
    )).all()
    return rows.map((row) => workspaceMemberDict(row, this.db.select().from(users).where(eq(users.id, row.userId)).get()))
  }

  addMember(actor: WorkspaceGovernanceActor, workspaceId: string, input: { user_id?: unknown; role?: unknown }): Record<string, unknown> {
    this.requirePermission(actor, workspaceId, 'manage')
    const workspace = this.db.select().from(workspaces).where(and(
      eq(workspaces.id, workspaceId),
      eq(workspaces.organizationId, actor.organizationId),
    )).get()
    if (workspace?.kind === 'personal') throw new WorkspaceGovernanceError(409, '个人 Workspace 不能添加成员，请先创建项目 Workspace。')
    const target = this.findActiveOrganizationMember(actor.organizationId, String(input.user_id || '').trim())
    if (!target) throw new WorkspaceGovernanceError(404, '组织成员不存在或未激活。')
    const role = normalizeWorkspaceRole(input.role)
    const now = nowIso()
    const existing = this.db.select().from(workspaceMembers).where(and(
      eq(workspaceMembers.organizationId, actor.organizationId),
      eq(workspaceMembers.workspaceId, workspaceId),
      eq(workspaceMembers.userId, target.id),
    )).get()
    this.db.transaction((tx) => {
      if (existing) {
        tx.update(workspaceMembers).set({ role, status: 'active', updatedAt: now }).where(and(
          eq(workspaceMembers.id, existing.id),
          eq(workspaceMembers.organizationId, actor.organizationId),
        )).run()
      } else {
        tx.insert(workspaceMembers).values({
          id: randomUUID(), organizationId: actor.organizationId, workspaceId, userId: target.id,
          role, status: 'active', createdBy: actor.user.username, createdAt: now, updatedAt: now,
        }).run()
      }
      recordEvent(this.adapter(actor.organizationId), actor.user.username, '', 'workspace.member_added', 'workspace', workspaceId, { user_id: target.publicId, role }, tx)
    })
    const row = this.db.select().from(workspaceMembers).where(and(
      eq(workspaceMembers.organizationId, actor.organizationId),
      eq(workspaceMembers.workspaceId, workspaceId),
      eq(workspaceMembers.userId, target.id),
    )).get()
    return workspaceMemberDict(row, target)
  }

  updateMemberRole(actor: WorkspaceGovernanceActor, workspaceId: string, publicUserId: string, input: { role?: unknown }): Record<string, unknown> {
    this.requirePermission(actor, workspaceId, 'manage')
    const target = this.findOrganizationMember(actor.organizationId, publicUserId)
    if (!target) throw new WorkspaceGovernanceError(404, '组织成员不存在。')
    const row = this.findWorkspaceMember(actor.organizationId, workspaceId, target.id)
    if (!row || row.status !== 'active') throw new WorkspaceGovernanceError(404, 'Workspace 成员不存在。')
    if (row.role === 'owner') throw new WorkspaceGovernanceError(409, 'Workspace owner 不能直接修改角色。')
    const role = normalizeWorkspaceRole(input.role)
    const updatedAt = nowIso()
    this.db.transaction((tx) => {
      tx.update(workspaceMembers).set({ role, updatedAt }).where(and(
        eq(workspaceMembers.id, row.id),
        eq(workspaceMembers.organizationId, actor.organizationId),
      )).run()
      recordEvent(this.adapter(actor.organizationId), actor.user.username, '', 'workspace.member_role_updated', 'workspace', workspaceId, { user_id: publicUserId, role }, tx)
    })
    return workspaceMemberDict({ ...row, role, updatedAt }, target)
  }

  removeMember(actor: WorkspaceGovernanceActor, workspaceId: string, publicUserId: string): void {
    this.requirePermission(actor, workspaceId, 'manage')
    const target = this.findOrganizationMember(actor.organizationId, publicUserId)
    if (!target) throw new WorkspaceGovernanceError(404, '组织成员不存在。')
    const row = this.findWorkspaceMember(actor.organizationId, workspaceId, target.id)
    if (!row || row.status !== 'active') throw new WorkspaceGovernanceError(404, 'Workspace 成员不存在。')
    if (row.role === 'owner') throw new WorkspaceGovernanceError(409, 'Workspace owner 不能被移除。')
    const updatedAt = nowIso()
    this.db.transaction((tx) => {
      tx.update(workspaceMembers).set({ status: 'removed', updatedAt }).where(and(
        eq(workspaceMembers.id, row.id),
        eq(workspaceMembers.organizationId, actor.organizationId),
      )).run()
      recordEvent(this.adapter(actor.organizationId), actor.user.username, '', 'workspace.member_removed', 'workspace', workspaceId, { user_id: publicUserId }, tx)
    })
  }

  private requirePermission(actor: WorkspaceGovernanceActor, workspaceId: string, required: WorkspacePermission): void {
    const workspace = this.db.select().from(workspaces).where(and(
      eq(workspaces.id, workspaceId),
      eq(workspaces.organizationId, actor.organizationId),
      eq(workspaces.status, 'active'),
    )).get()
    if (!workspace) throw new WorkspaceGovernanceError(404, 'Workspace 不存在或已归档。')
    const resource = this.db.select().from(roomWorkspaceResources).where(and(eq(roomWorkspaceResources.organizationId, actor.organizationId), eq(roomWorkspaceResources.workspaceId, workspaceId))).get()
    if (resource) {
      const room = this.db.select().from(teamRooms).where(eq(teamRooms.id, resource.roomId)).get()
      if (!room || room.status !== 'active' || room.workspaceId === workspaceId || (room.conversationKind === 'agent_team' && room.createdByUserId !== actor.user.id)) throw new WorkspaceGovernanceError(403, '群空间权限已失效。')
      try { requireRoomPermission({ ...actor.user, __jwtPayload: { org_id: actor.organizationId } } as AuthUserRow, room.id) } catch { throw new WorkspaceGovernanceError(403, '群空间权限已失效。') }
      return this.requirePermission(actor, room.workspaceId, required)
    }
    const member = this.findWorkspaceMember(actor.organizationId, workspaceId, actor.user.id)
    const rank: Record<WorkspaceRole, number> = { viewer: 0, member: 1, manager: 2, owner: 2 }
    const requiredRank: Record<WorkspacePermission, number> = { read: 0, write: 1, manage: 2 }
    const roomSpace = this.db.select({id:teamRooms.id}).from(teamRooms).where(and(eq(teamRooms.organizationId, actor.organizationId),eq(teamRooms.workspaceId, workspaceId),eq(teamRooms.spaceMode, 'dedicated'))).get()
    if (!roomSpace && workspace.kind !== 'personal' && !isAgentWorkspace(actor.organizationId, workspace.slug) && (actor.organizationRole === 'owner' || actor.organizationRole === 'admin')) return
    if (!roomSpace && workspace.visibility === 'organization' && required === 'read') return
    if (!member || member.status !== 'active' || rank[member.role as WorkspaceRole] < requiredRank[required]) {
      throw new WorkspaceGovernanceError(403, `Workspace ${required} permission required.`)
    }
  }

  private findWorkspaceMember(organizationId: string, workspaceId: string, userId: number): any | null {
    return this.db.select().from(workspaceMembers).where(and(
      eq(workspaceMembers.organizationId, organizationId),
      eq(workspaceMembers.workspaceId, workspaceId),
      eq(workspaceMembers.userId, userId),
    )).get() ?? null
  }

  private findOrganizationMember(organizationId: string, publicUserId: string): any | null {
    const user = this.db.select().from(users).where(eq(users.publicId, publicUserId)).get()
    if (!user) return null
    const membership = this.db.select().from(memberships).where(and(
      eq(memberships.organizationId, organizationId),
      eq(memberships.userId, user.id),
    )).get()
    return membership ? user : null
  }

  private findActiveOrganizationMember(organizationId: string, publicUserId: string): any | null {
    const user = this.findOrganizationMember(organizationId, publicUserId)
    if (!user) return null
    const membership = this.db.select().from(memberships).where(and(
      eq(memberships.organizationId, organizationId),
      eq(memberships.userId, user.id),
      eq(memberships.status, 'active'),
    )).get()
    return membership ? user : null
  }

  private adapter(organizationId: string): HubDatabaseAdapter {
    return new HubDatabaseAdapter(this.db, organizationId)
  }
}
