import { projectDirectory } from '../workspacePaths.js'

import { and, eq, inArray, isNull } from 'drizzle-orm'
import { agents, conversationWorkspaceSelections, getDatabase, HttpError, memberships, newId, nowIso, roomWorkspaceResources, runs, sessions, tasks, pipelineRuns, teamRoomAgentJobs, teamRooms, users, workAssistantDelegations, workspaceMembers, workspaces } from '@synbeat/core'
import type { AuthUserRow } from '@synbeat/core'
import { authorizeWorkspace, organizationIdForUser, requireRoomPermission, requireSessionPermission} from '../middleware/auth.js'
import { canUseAgent } from '../routes/agents.js'
import { WorkspaceGovernanceService } from './workspaceGovernanceService.js'
import { roomHasWorkspace, roomWorkspaceId } from './conversationWorkspaceBindings.js'



import { wsHub } from '../ws/hub.js'
import { workspaceDisplayName } from './workspaceDisplayName.js'

const busyStates = ['running', 'cancel_requested', 'cancel_failed'] as const
export class ConversationWorkspaceService {
  private db = getDatabase()
  private actor(user: AuthUserRow) {
    const organizationId = organizationIdForUser(user)
    const membership = this.db.select().from(memberships).where(and(eq(memberships.organizationId, organizationId), eq(memberships.userId, user.id), eq(memberships.status, 'active'))).get()
    if (!membership) throw new HttpError(403, '组织权限已失效。')
    return { organizationId, organizationRole: membership.role, user }
  }
  roomView(user: AuthUserRow, roomId: string) {
    const { room, role } = requireRoomPermission(user, roomId)
    const ids = [room.workspaceId, ...this.db.select().from(roomWorkspaceResources).where(and(eq(roomWorkspaceResources.organizationId, room.organizationId), eq(roomWorkspaceResources.roomId, room.id))).all().map(row => row.workspaceId)]
    const items = this.db.select().from(workspaces).where(and(eq(workspaces.organizationId, room.organizationId), inArray(workspaces.id, ids), eq(workspaces.status, 'active'))).all().map(row => ({ id: row.id, name: row.id === room.workspaceId ? `${room.name} · 默认空间` : row.name, storage: 'hub' as const }))
    return { current_id: roomWorkspaceId(room), items, can_manage: role === 'owner' || role === 'admin' }
  }
  async changeRoom(user: AuthUserRow, roomId: string, input: { workspace_id?: string; name?: string }) {
    const { room } = requireRoomPermission(user, roomId, 'manage')
    const activeJobs = this.db.select().from(teamRoomAgentJobs).where(and(eq(teamRoomAgentJobs.organizationId, room.organizationId), eq(teamRoomAgentJobs.roomId, roomId), inArray(teamRoomAgentJobs.status, ['queued', 'retry_wait', 'running', 'cancel_requested']))).get()
    const roomSessions = this.db.select({ id: sessions.id }).from(sessions).where(and(eq(sessions.organizationId, room.organizationId), eq(sessions.roomId, roomId))).all().map(row => row.id)
    const activeRun = roomSessions.length ? this.db.select().from(runs).where(and(eq(runs.organizationId, room.organizationId), inArray(runs.sessionId, roomSessions), inArray(runs.state, [...busyStates]))).get() : null
    if (activeJobs || activeRun) throw new HttpError(409, '请先停止或等待当前执行结束，再切换空间。')
    // An unresolved private Team delegation pins its destination, while source
    // group work can keep running privately against its original Workspace.
    if (this.db.select().from(workAssistantDelegations).where(and(eq(workAssistantDelegations.organizationId, room.organizationId), eq(workAssistantDelegations.targetTeamId, roomId))).all().some(row => { if (row.submittedAt) return false; const task = this.db.select().from(tasks).where(eq(tasks.id, row.taskId)).get(); return Boolean(task && ['pending', 'running'].includes(task.status) && this.db.select().from(pipelineRuns).where(eq(pipelineRuns.id, task.runId)).get()?.status === 'running') })) throw new HttpError(409, '请先交付当前团队代办的成果，再切换空间。')
    this.db.transaction(() => {
      let target = input.workspace_id || ''
      if (input.name?.trim()) {
        const created = new WorkspaceGovernanceService().createWorkspace(this.actor(user), { name: input.name, slug: `room-space-${newId()}` })
        target = String(created.id)
        const groupOwner = room.createdByUserId ? this.db.select().from(users).where(eq(users.id, room.createdByUserId)).get() : this.db.select().from(users).where(eq(users.username, room.createdBy)).get()
        if (groupOwner) this.db.update(workspaces).set({ storageConfigJson: JSON.stringify({ projectDirectory: projectDirectory(room.organizationId, groupOwner.publicId, target, input.name, 'room') }) }).where(eq(workspaces.id, target)).run()
        this.db.insert(roomWorkspaceResources).values({ workspaceId: target, organizationId: room.organizationId, roomId, createdAt: nowIso() }).run()
      }
      if (!roomHasWorkspace(room, target) || !this.roomView(user, roomId).items.some(row => row.id === target)) throw new HttpError(403, '请选择本群可用的空间。')
      this.db.update(teamRoomAgentJobs).set({ workspaceId: room.workspaceId }).where(and(eq(teamRoomAgentJobs.organizationId, room.organizationId), eq(teamRoomAgentJobs.roomId, roomId), isNull(teamRoomAgentJobs.workspaceId))).run()
      this.db.insert(conversationWorkspaceSelections).values({ id: `room:${roomId}`, organizationId: room.organizationId, workspaceId: target, updatedAt: nowIso() }).onConflictDoUpdate({ target: conversationWorkspaceSelections.id, set: { workspaceId: target, updatedAt: nowIso() } }).run()
    })
    await wsHub.broadcastGlobal(room.organizationId, { type: 'team.room.workspace_changed', room_id: roomId, workspace_id: roomWorkspaceId(room) })
    return this.roomView(user, roomId)
  }
  agentView(user: AuthUserRow, agentId: string, sessionId?: string) {
    const { organizationId } = this.actor(user), agent = this.db.select().from(agents).where(and(eq(agents.organizationId, organizationId), eq(agents.id, agentId))).get()
    if (!agent || !canUseAgent(agent, user)) throw new HttpError(404, '智能体不可用。')
    const session = sessionId ? this.privateSession(user, agentId, sessionId) : null
    const roomIds = new Set([...this.db.select({ id: teamRooms.workspaceId }).from(teamRooms).where(eq(teamRooms.organizationId, organizationId)).all(), ...this.db.select({ id: roomWorkspaceResources.workspaceId }).from(roomWorkspaceResources).where(eq(roomWorkspaceResources.organizationId, organizationId)).all()].map(row => row.id))
    const owned = new Set(this.db.select().from(workspaceMembers).where(and(eq(workspaceMembers.organizationId, organizationId), eq(workspaceMembers.userId, user.id), eq(workspaceMembers.role, 'owner'), eq(workspaceMembers.status, 'active'))).all().map(row => row.workspaceId))
    const items = this.db.select().from(workspaces).where(and(eq(workspaces.organizationId, organizationId), eq(workspaces.status, 'active'), eq(workspaces.kind, 'project'))).all().filter(row => owned.has(row.id) && !roomIds.has(row.id) && authorizeWorkspace(user, row.id)).map(row => ({ id: row.id, name: workspaceDisplayName(user, row), storage: 'hub' as const }))
    const fallback = this.db.select().from(workspaces).where(and(eq(workspaces.organizationId, organizationId), eq(workspaces.slug, `agent-${agentId}`))).get()?.id
    return { current_id: session?.workspaceId || fallback || items[0]?.id || '', items, can_manage: true }
  }
  private privateSession(user: AuthUserRow, agentId: string, sessionId: string) {
    const row = this.db.select().from(sessions).where(and(eq(sessions.organizationId, organizationIdForUser(user)), eq(sessions.id, sessionId), eq(sessions.agentId, agentId), eq(sessions.scope, 'private'))).get()
    if (!row || row.userId !== user.id) throw new HttpError(403, '这段会话仅本人可管理。')
    requireSessionPermission(user, row)
    return row
  }
}
