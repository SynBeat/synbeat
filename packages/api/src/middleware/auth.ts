/**
 * @synbeat/api — Auth Middleware
 *
 * JWT verification + user extraction.
 * Routes should use requireAuth() from routes/auth.ts for full user resolution.
 * This module provides lightweight helpers for non-route contexts.
 */

import type { Context, Next } from 'hono'
import type { AuthUserRow } from '@synbeat/core'
import { agents, decodeToken, deliveryReviewPlan, getDatabase, memberships, parseVariablesJson, pipelineRuns, runs, sessions, tasks, roomWorkspaceResources, teamRoomMembers, teamRooms, teamRoomWorkItems, workAssistantDelegations, workItems, workspaceMembers, workspaces, HttpError } from '@synbeat/core'
import { and, eq, sql } from 'drizzle-orm'
import { privateConversationKind } from '@synbeat/types'

export type { AuthUserRow }

export type WorkspacePermission = 'read' | 'participate' | 'write' | 'manage'

const WORKSPACE_PERMISSION_RANK: Record<WorkspacePermission, number> = {
  read: 0,
  participate: 1,
  write: 2,
  manage: 3,
}

export interface WorkspaceAuthorization {
  organizationId: string
  workspaceId: string
  role: 'organization_owner' | 'organization_admin' | 'organization_member' | 'owner' | 'manager' | 'member' | 'viewer'
  permission: WorkspacePermission
}

export interface RoomAuthorization {
  organizationId: string
  roomId: string
  role: 'owner' | 'admin' | 'member'
  room: typeof teamRooms.$inferSelect
}

/** The single policy decision point for every Workspace-scoped resource. */
export function isAgentWorkspace(organizationId: string, slug: string) {
  return slug.startsWith('agent-') && Boolean(getDatabase().select({id: agents.id}).from(agents)
    .where(and(eq(agents.organizationId, organizationId), sql`substr('agent-' || ${agents.id}, 1, 80) = ${slug}`)).get())
}

export function authorizeWorkspace(user: AuthUserRow, workspaceId: string): WorkspaceAuthorization | null {
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const workspace = db.select().from(workspaces).where(and(
    eq(workspaces.id, workspaceId),
    eq(workspaces.organizationId, organizationId),
    eq(workspaces.status, 'active'),
  )).get()
  if (!workspace) return null
  const resource = db.select().from(roomWorkspaceResources).where(and(eq(roomWorkspaceResources.organizationId, organizationId), eq(roomWorkspaceResources.workspaceId, workspaceId))).get()
  if (resource) {
    const room = db.select().from(teamRooms).where(and(eq(teamRooms.organizationId, organizationId), eq(teamRooms.id, resource.roomId))).get()
    if (!room || room.status !== 'active' || room.workspaceId === workspaceId || (room.conversationKind === 'agent_team' && room.createdByUserId !== user.id)) return null
    try { requireRoomPermission(user, room.id) } catch { return null }
    const inherited = authorizeWorkspace(user, room.workspaceId)
    return inherited ? { ...inherited, workspaceId } : null
  }
  const organizationMembership = db.select().from(memberships).where(and(
    eq(memberships.organizationId, organizationId),
    eq(memberships.userId, user.id),
    eq(memberships.status, 'active'),
  )).get()
  if (!organizationMembership) return null
  const member = db.select().from(workspaceMembers).where(and(
    eq(workspaceMembers.organizationId, organizationId),
    eq(workspaceMembers.workspaceId, workspaceId),
    eq(workspaceMembers.userId, user.id),
    eq(workspaceMembers.status, 'active'),
  )).get()
  // A personal Workspace stays private even from organization administrators.
  // Administrative access to private/local files must be an explicit future policy,
  // never an accidental consequence of the organization role.
  if (workspace.kind === 'personal' || isAgentWorkspace(organizationId, workspace.slug)) {
    if (!member) return null
    const permission: WorkspacePermission = member.role === 'viewer'
      ? 'read'
      : member.role === 'member'
        ? 'write'
        : 'manage'
    return { organizationId, workspaceId, role: member.role, permission }
  }
  const isRoomSpace = db.select({ id: teamRooms.id }).from(teamRooms)
    .where(and(eq(teamRooms.organizationId, organizationId), eq(teamRooms.workspaceId, workspaceId), eq(teamRooms.spaceMode, 'dedicated'))).get()
  if (isRoomSpace && !member) return null
  if (!isRoomSpace && (organizationMembership.role === 'owner' || organizationMembership.role === 'admin')) {
    return {
      organizationId,
      workspaceId,
      role: organizationMembership.role === 'owner' ? 'organization_owner' : 'organization_admin',
      permission: 'manage',
    }
  }
  if (!isRoomSpace && workspace.visibility === 'organization') {
    return { organizationId, workspaceId, role: 'organization_member', permission: 'participate' }
  }
  if (!member) return null
  const permission: WorkspacePermission = member.role === 'viewer'
    ? 'read'
    : member.role === 'member'
      ? 'write'
      : 'manage'
  return { organizationId, workspaceId, role: member.role, permission }
}

/** Human users named in a frozen pipeline graph, including future stations. */
export function pipelineParticipantUsernames(snapshotJson: string | null | undefined): string[] {
  try {
    const graph = JSON.parse(snapshotJson || '{}') as { stations?: Array<{ actor_user?: unknown; approval_policy?: { approvers?: unknown[] } }> }
    const names: string[] = []
    for (const station of graph.stations || []) {
      const actor = String(station.actor_user || '').trim()
      if (actor) names.push(actor)
      for (const approver of station.approval_policy?.approvers || []) {
        const username = String(approver || '').trim()
        if (username) names.push(username)
      }
    }
    return [...new Set(names)]
  } catch {
    return []
  }
}

export function requireWorkspacePermission(
  user: AuthUserRow,
  workspaceId: string,
  required: WorkspacePermission = 'read',
): WorkspaceAuthorization {
  const authorization = authorizeWorkspace(user, workspaceId)
  if (!authorization || WORKSPACE_PERMISSION_RANK[authorization.permission] < WORKSPACE_PERMISSION_RANK[required]) {
    throw new HttpError(403, `Workspace ${required} permission required.`)
  }
  return authorization
}

/** A run is visible to Workspace managers, its creator, or an assigned participant. */
export function requireRunPermission(user: AuthUserRow, runId: string, required: 'read' | 'manage' = 'read') {
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const run = db.select().from(pipelineRuns).where(and(
    eq(pipelineRuns.id, runId),
    eq(pipelineRuns.organizationId, organizationId),
  )).get()
  if (!run) throw new HttpError(404, 'Work Item not found.')
  const workspaceAuthorization = run.workspaceId ? authorizeWorkspace(user, run.workspaceId) : null
  if (run.workspaceId && !workspaceAuthorization) throw new HttpError(403, 'Workspace access required.')
  const isManager = workspaceAuthorization?.permission === 'manage'
  const isCreator = run.creator === user.username
  const isParticipant = pipelineParticipantUsernames(run.snapshotJson).includes(user.username) || Boolean(db.select({ id: tasks.id }).from(tasks).where(and(
    eq(tasks.runId, runId),
    eq(tasks.organizationId, organizationId),
    eq(tasks.toUser, user.username),
  )).get())
  // Linked room visibility grants read access only. Inspect direct membership
  // here to check room membership without recursive permission checks.
  const isLinkedRoomReader = required === 'read' && db.select({ room: teamRooms }).from(workItems)
    .innerJoin(teamRoomWorkItems, and(eq(teamRoomWorkItems.workItemId, workItems.id), eq(teamRoomWorkItems.organizationId, organizationId)))
    .innerJoin(teamRooms, and(eq(teamRooms.id, teamRoomWorkItems.roomId), eq(teamRooms.organizationId, organizationId)))
    .where(and(eq(workItems.processRunId, runId), eq(workItems.organizationId, organizationId))).all()
    .some(({ room }) => {
      if (room.conversationKind === 'agent_team' && room.createdByUserId !== user.id) return false
      if (!authorizeWorkspace(user, room.workspaceId)) return false
      if (room.spaceMode === 'dedicated') return true
      return Boolean(db.select({ id: teamRoomMembers.id }).from(teamRoomMembers).where(and(
        eq(teamRoomMembers.organizationId, organizationId), eq(teamRoomMembers.roomId, room.id),
        eq(teamRoomMembers.subjectType, 'user'), eq(teamRoomMembers.subjectId, String(user.id)),
        eq(teamRoomMembers.status, 'active'),
      )).get())
    })
  if (required === 'manage' ? !(isManager || isCreator) : !(isManager || isCreator || isParticipant || isLinkedRoomReader)) {
    throw new HttpError(403, `Work Item ${required} permission required.`)
  }
  return run
}

/** Rooms are private membership domains governed by explicit membership. */
export function requireRoomPermission(user: AuthUserRow, roomId: string, required: 'read' | 'manage' = 'read'): RoomAuthorization {
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const room = db.select().from(teamRooms).where(and(
    eq(teamRooms.id, roomId),
    eq(teamRooms.organizationId, organizationId),
  )).get()
  if (!room) throw new HttpError(404, '群聊不存在。')
  if (room.conversationKind === 'agent_team' && room.createdByUserId !== user.id) throw new HttpError(403, '智能体团队仅向拥有者开放。')
  const workspaceAuthorization = requireWorkspacePermission(user, room.workspaceId, 'read')
  if (room.spaceMode === 'dedicated') {
    const role = workspaceAuthorization.role === 'owner'
      ? 'owner'
      : workspaceAuthorization.role === 'manager' || workspaceAuthorization.role === 'organization_admin' || workspaceAuthorization.role === 'organization_owner'
        ? 'admin'
        : 'member'
    if (required === 'manage' && role === 'member') throw new HttpError(403, '群聊管理权限不足。')
    return { organizationId, roomId, role, room }
  }
  const member = db.select().from(teamRoomMembers).where(and(
    eq(teamRoomMembers.organizationId, organizationId),
    eq(teamRoomMembers.roomId, roomId),
    eq(teamRoomMembers.subjectType, 'user'),
    eq(teamRoomMembers.subjectId, String(user.id)),
    eq(teamRoomMembers.status, 'active'),
  )).get()
  if (member && (required === 'read' || member.role === 'owner' || member.role === 'admin')) {
    return { organizationId, roomId, role: member.role, room }
  }
  throw new HttpError(403, `群聊${required === 'manage' ? '管理' : '访问'}权限不足。`)
}

export function requireTaskPermission(user: AuthUserRow, taskId: string, required: 'read' | 'manage' = 'read') {
  const organizationId = organizationIdForUser(user)
  const task = getDatabase().select().from(tasks).where(and(
    eq(tasks.id, taskId),
    eq(tasks.organizationId, organizationId),
  )).get()
  if (!task) throw new HttpError(404, 'Task not found.')
  const run = requireRunPermission(user, task.runId, required)
  if (required === 'read' && task.toUser !== user.username) {
    const authorization = run.workspaceId ? authorizeWorkspace(user, run.workspaceId) : null
    let isReviewer = false
    if (task.status === 'submitted') {
      try {
        isReviewer = deliveryReviewPlan(
          JSON.parse(run.snapshotJson || '{}'),
          task.stationId,
          run.creator,
          task.route || '',
          parseVariablesJson(run.variablesJson || '{}'),
        ).reviewers.includes(user.username)
      } catch { /* malformed legacy graph */ }
    }
    if (!isReviewer && run.creator !== user.username && authorization?.permission !== 'manage') {
      throw new HttpError(403, 'Task read permission required.')
    }
  }
  return { task, run }
}

/** Device-private transcripts remain private even in a managed/shared project. */
function requireDeviceHistoryOwner(user: AuthUserRow, session: { userId?: number | null; runtimeSessionJson?: string | null }) {
  const deviceHistory = Boolean(privateConversationKind(session.runtimeSessionJson))
  if (deviceHistory && session.userId !== user.id) throw new HttpError(403, '私人助理会话仅本人可用。')
}

/** Session ownership never bypasses a Workspace membership that was revoked. */
export function requireSessionPermission(user: AuthUserRow, session: { id?: string; userId?: number | null; workspaceId?: string | null; roomId?: string | null; workItemId?: string | null; scope?: string | null; runtimeSessionJson?: string | null }): WorkspaceAuthorization | null {
  requireDeviceHistoryOwner(user, session)
  if (session.scope !== 'group' && session.id) {
    const delegation = getDatabase().select().from(workAssistantDelegations).where(and(eq(workAssistantDelegations.organizationId, organizationIdForUser(user)), eq(workAssistantDelegations.sessionId, session.id), eq(workAssistantDelegations.executionKind, 'hub-private'))).get()
    if (delegation && delegation.ownerUserId !== user.id) throw new HttpError(403, '私人助理会话仅本人可用。')
  }
  const authorization = session.workspaceId ? authorizeWorkspace(user, session.workspaceId) : null
  if (session.workspaceId && !authorization) {
    throw new HttpError(403, 'Workspace access required.')
  }
  if (session.scope === 'group') {
    if (session.roomId) {
      requireRoomPermission(user, session.roomId)
      return authorization
    }
    const organizationId = organizationIdForUser(user)
    const item = session.workItemId ? getDatabase().select().from(workItems).where(and(
      eq(workItems.id, session.workItemId),
      eq(workItems.organizationId, organizationId),
    )).get() : null
    if (!item) throw new HttpError(403, 'Group session is no longer attached to a Work Item.')
    requireRunPermission(user, item.processRunId)
    return authorization
  }
  if (session.userId !== user.id && authorization?.permission !== 'manage') {
    throw new HttpError(403, 'Session access denied.')
  }
  return authorization
}

export function requireRuntimeRunPermission(user: AuthUserRow, runtimeRunId: string) {
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const runtimeRun = db.select().from(runs).where(and(eq(runs.id, runtimeRunId), eq(runs.organizationId, organizationId))).get()
  if (!runtimeRun) throw new HttpError(404, 'Runtime Run not found.')
  const session = db.select().from(sessions).where(and(eq(sessions.id, runtimeRun.sessionId), eq(sessions.organizationId, organizationId))).get()
  if (session) requireDeviceHistoryOwner(user, session)
  const authorization = runtimeRun.workspaceId ? authorizeWorkspace(user, runtimeRun.workspaceId) : null
  const task = runtimeRun.taskId ? db.select().from(tasks).where(and(eq(tasks.id, runtimeRun.taskId), eq(tasks.organizationId, organizationId))).get() : null
  if (runtimeRun.workspaceId && !authorization) {
    throw new HttpError(403, 'Workspace access required.')
  }
  if (session?.scope === 'group' && session.roomId) {
    requireRoomPermission(user, session.roomId)
  } else if (session?.scope === 'group' && session.workItemId) {
    const item = db.select().from(workItems).where(and(eq(workItems.id, session.workItemId), eq(workItems.organizationId, organizationId))).get()
    if (!item) throw new HttpError(403, 'Group session is no longer attached to a Work Item.')
    requireRunPermission(user, item.processRunId)
  } else if (session?.userId !== user.id && authorization?.permission !== 'manage' && task?.toUser !== user.username) {
    throw new HttpError(403, 'Runtime Run read permission required.')
  }
  return runtimeRun
}

export function requireRuntimeResourcePermission(user: AuthUserRow, id: string): void {
  const organizationId = organizationIdForUser(user)
  const pipeline = getDatabase().select({ id: pipelineRuns.id }).from(pipelineRuns).where(and(eq(pipelineRuns.id, id), eq(pipelineRuns.organizationId, organizationId))).get()
  if (pipeline) { requireRunPermission(user, id); return }
  requireRuntimeRunPermission(user, id)
}

/** Return the organization already authorized by the current request token. */
export function organizationIdForUser(user: AuthUserRow): string {
  const payloadOrganizationId = String((user as any).__jwtPayload?.org_id || '')
  const membershipOrganizationId = String((user as any).__membership?.organizationId || '')
  const organizationId = payloadOrganizationId || membershipOrganizationId
  if (!organizationId) {
    throw new HttpError(403, 'No organization context.')
  }
  return organizationId
}

/**
 * Organization admins can see every workspace. Other members need an active
 * workspace membership; this keeps workspace IDs from becoming an implicit
 * authorization mechanism.
 */
export function canAccessWorkspace(user: AuthUserRow, workspaceId: string): boolean {
  return Boolean(authorizeWorkspace(user, workspaceId))
}

/**
 * Lightweight JWT verification middleware.
 * Sets the JWT payload (not full DB user) on context as "jwtPayload".
 * For full user resolution, use requireAuth() from routes/auth.ts.
 */
export function authMiddleware() {
  return async (c: Context, next: Next) => {
    const secret = process.env.HUB_SECRET_KEY || process.env.SYNBEAT_SECRET_KEY || ''
    if (!secret) {
      return c.json({ detail: 'Server misconfiguration: no JWT secret' }, 500)
    }

    let token: string | undefined
    const authHeader = c.req.header('authorization')
    if (authHeader?.startsWith('Bearer ')) {
      token = authHeader.slice(7)
    }
    if (!token) {
      token = c.req.query('token') ?? undefined
    }
    if (!token) {
      return c.json({ detail: 'Not authenticated' }, 401)
    }

    try {
      const payload = decodeToken(token)
      if (!payload) {
        return c.json({ detail: 'Invalid or expired token' }, 401)
      }
      // Store raw JWT payload for WebSocket or lightweight auth checks
      c.set('worker', payload)
    } catch {
      return c.json({ detail: 'Invalid or expired token' }, 401)
    }

    await next()
  }
}

/**
 * Extract the current user from context.
 * Throws if not set — authMiddleware or requireAuth must run first.
 */
export function requireUser(c: Context): AuthUserRow {
  const user = c.var.user as AuthUserRow | undefined
  if (!user) {
    throw new HttpError(401, 'Not authenticated — auth middleware must run first')
  }
  return user
}

/**
 * Require specific scope (for worker tokens).
 */
export function requireScope(user: AuthUserRow, scope: string): void {
  // Full user tokens have all scopes — only check worker tokens
  const payload = (user as any).__jwtPayload
  if (payload?.token_use !== 'worker') return
  if (!payload?.scopes?.includes(scope)) {
    throw new HttpError(403, `Missing required scope: ${scope}`)
  }
}
