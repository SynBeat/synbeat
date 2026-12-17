import { isTeamRuntime } from '@synbeat/types'
import { agents, getDatabase, memberships, newId, nowIso, recordEvent, runs, sessions, teamRoomAgentJobs, teamRoomMembers, teamRooms, users, workspaceMembers, workspaces } from '@synbeat/core'
import type { RelayDispatchResult, RelayTurnContext, TeamManagementAction } from '@synbeat/types'
import { and, eq, inArray } from 'drizzle-orm'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { prepareAgentCreation } from './agentCreationService.js'
import { appendRoomEvent } from './roomEventService.js'
import { wsHub } from '../ws/hub.js'

export async function manageAgentTeam(context: RelayTurnContext, action: TeamManagementAction): Promise<RelayDispatchResult> {
  const fail = (error: string): RelayDispatchResult => ({ ok: false, error })
  const db = getDatabase()
  const room = db.select().from(teamRooms).where(and(eq(teamRooms.id, context.roomId), eq(teamRooms.organizationId, context.organizationId))).get()
  if (!room || room.status !== 'active' || room.conversationKind !== 'agent_team' || room.stewardAgentId !== context.fromAgentId || room.createdByUserId !== context.requesterUserId) return fail('只有当前智能体团队的管家可以管理本团队。')
  const job = db.select().from(teamRoomAgentJobs).where(and(eq(teamRoomAgentJobs.organizationId, context.organizationId), eq(teamRoomAgentJobs.roomId, room.id), eq(teamRoomAgentJobs.agentId, context.fromAgentId), eq(teamRoomAgentJobs.messageId, context.messageId), eq(teamRoomAgentJobs.status, 'running'))).get()
  if (!job || job.requestedByUserId !== room.createdByUserId || (job.chainId || job.messageId) !== context.chainId || (job.hop || 0) !== context.hop) return fail('团队管理请求没有有效的当前运行。')
  const owner = db.select().from(users).where(eq(users.id, room.createdByUserId!)).get()
  if (!owner || owner.status !== 'active' || !db.select().from(memberships).where(and(eq(memberships.organizationId, context.organizationId), eq(memberships.userId, owner.id), eq(memberships.status, 'active'))).get()) return fail('团队拥有者不可用。')
  if (!db.select().from(workspaces).where(and(eq(workspaces.id, room.workspaceId), eq(workspaces.organizationId, context.organizationId), eq(workspaces.status, 'active'))).get() || !db.select().from(workspaceMembers).where(and(eq(workspaceMembers.organizationId, context.organizationId), eq(workspaceMembers.workspaceId, room.workspaceId), eq(workspaceMembers.userId, owner.id), eq(workspaceMembers.status, 'active'))).get()) return fail('团队拥有者的工作空间权限已失效。')
  const steward = db.select().from(agents).where(and(eq(agents.organizationId, context.organizationId), eq(agents.id, context.fromAgentId))).get()
  if (!steward || steward.createdBy !== owner.username) return fail('管家归属无效。')
  let stewardConfig: Record<string, unknown>
  try { stewardConfig = JSON.parse(steward.harnessConfigJson || '{}') } catch { return fail('管家配置无效。') }
  if (!stewardConfig || typeof stewardConfig !== 'object' || Array.isArray(stewardConfig)) return fail('管家配置无效。')
  if (action.action !== 'list' && ['explore', 'dont_ask'].includes(String(stewardConfig.permissionMode))) return fail('当前运行方式不允许修改团队。')
  const owned = db.select().from(agents).where(and(eq(agents.organizationId, context.organizationId), eq(agents.createdBy, owner.username))).all()
  const members = db.select().from(teamRoomMembers).where(and(eq(teamRoomMembers.organizationId, context.organizationId), eq(teamRoomMembers.roomId, room.id), eq(teamRoomMembers.subjectType, 'agent'), eq(teamRoomMembers.status, 'active'))).all()
  if (!members.some((member) => member.subjectId === steward.id)) return fail('管家已不在团队中。')
  if (action.action === 'list') return { ok: true, messageId: context.messageId, jobQueued: false, summary: owned.map((a) => `${a.name}${members.some((m) => m.subjectId === a.id) ? '（本团队）' : '（可邀请）'}`).join('\n') }
  if (action.description !== undefined && typeof action.description !== 'string') return fail('团队说明必须是文本。')
  const name = typeof action.name === 'string' ? action.name.trim() : ''
  if (!['create', 'invite', 'remove', 'update_team', 'update_member'].includes(action.action)) return fail('不支持的团队操作。')
  if (!name || name.length > 80) return fail('请提供不超过 80 字的名称。')
  const instructions = typeof action.instructions === 'string' ? action.instructions.trim() : ''
  if (instructions.length > 12000 || (typeof action.description === 'string' && action.description.length > 4000)) return fail('职责或团队说明过长。')
  let target = owned.find((a) => a.name === name)
  const member = target && members.find((m) => m.subjectId === target!.id)
  if (['invite', 'remove', 'update_member'].includes(action.action) && !target) return fail('没有这个可用的自有智能体，请先查看成员名单。')
  if (['create', 'invite'].includes(action.action)) {
    if (members.length >= 8 && !member) return fail('团队最多容纳 8 个智能体。')
    if (target && !isTeamRuntime(target.harnessKind)) return fail('团队成员需要使用支持团队协作的运行方式。')
    if (action.action === 'create' && !target && !instructions) return fail('创建成员需要明确职责说明。')
    if (!target && db.select().from(agents).where(and(eq(agents.organizationId, context.organizationId), eq(agents.name, name))).get()) return fail('名称已被使用，请换一个名称。')
  }
  if (action.action === 'remove') {
    if (!member) return fail('该智能体不在当前团队。')
    if (target!.id === steward.id) return fail('管家不能移除自己，请由拥有者调整管家。')
    if (members.length <= 2) return fail('团队至少保留两个智能体。')
    if (db.select().from(teamRoomAgentJobs).where(and(eq(teamRoomAgentJobs.organizationId, context.organizationId), eq(teamRoomAgentJobs.roomId, room.id), eq(teamRoomAgentJobs.agentId, target!.id))).all().some((j) => ['queued', 'retry_wait', 'running', 'cancel_requested'].includes(j.status))) return fail('该成员还有执行中的任务，请稍后移除。')
  }
  if (action.action === 'update_member') {
    if (!member || !instructions) return fail('只能调整当前团队成员，且职责不能为空。')
    if (db.select({ id: runs.id }).from(runs).innerJoin(sessions, and(eq(sessions.id, runs.sessionId), eq(sessions.organizationId, context.organizationId))).where(and(eq(runs.organizationId, context.organizationId), eq(sessions.agentId, target!.id), inArray(runs.state, ['running', 'cancel_requested', 'cancel_failed']))).get()) return fail('成员还有执行中的会话，请完成后再调整职责。')
    if (db.select().from(teamRoomMembers).where(and(eq(teamRoomMembers.organizationId, context.organizationId), eq(teamRoomMembers.subjectType, 'agent'), eq(teamRoomMembers.subjectId, target!.id), eq(teamRoomMembers.status, 'active'))).all().some((m) => m.roomId !== room.id)) return fail('该成员也在其他群中，请拥有者通过智能体管理调整职责。')
    if (db.select().from(teamRoomAgentJobs).where(and(eq(teamRoomAgentJobs.organizationId, context.organizationId), eq(teamRoomAgentJobs.agentId, target!.id))).all().some((j) => ['queued', 'retry_wait', 'running', 'cancel_requested'].includes(j.status))) return fail('成员正在执行，请完成后再调整职责。')
  }
  let messageId = context.messageId
  let summary = ''
  const at = nowIso()
  try { db.transaction((tx) => {
    if (action.action === 'create' || action.action === 'invite') {
      let created = false
      if (!target) {
        const id = `agent-${newId()}`
        const record = prepareAgentCreation(new HubDatabaseAdapter(db, context.organizationId), owner, { id, name, harness_kind: steward.harnessKind, harness_config: { systemPrompt: instructions, createdByTeamId: room.id, createdByAgentId: steward.id }, llm_provider: steward.llmProvider, llm_model: steward.llmModel })
        tx.insert(agents).values({ ...record, organizationId: context.organizationId, createdAt: at, updatedAt: at }).run()
        target = tx.select().from(agents).where(eq(agents.id, id)).get()!
        created = true
      }
      if (member) { summary = `${name} 已经在团队中，未重复创建或邀请。`; return }
      const previous = tx.select().from(teamRoomMembers).where(and(eq(teamRoomMembers.organizationId, context.organizationId), eq(teamRoomMembers.roomId, room.id), eq(teamRoomMembers.subjectType, 'agent'), eq(teamRoomMembers.subjectId, target.id))).get()
      if (previous) tx.update(teamRoomMembers).set({ status: 'active', joinedAt: at, updatedAt: at }).where(eq(teamRoomMembers.id, previous.id)).run()
      else tx.insert(teamRoomMembers).values({ id: newId(), organizationId: context.organizationId, roomId: room.id, subjectType: 'agent', subjectId: target.id, role: 'member', status: 'active', addedByUserId: owner.id, addedBy: steward.name, joinedAt: at, updatedAt: at }).run()
      summary = created ? `${steward.name} 创建了「${name}」，并邀请其加入团队` : `${steward.name} 邀请了「${name}」加入团队`
      messageId = appendRoomEvent(tx, context.organizationId, room.id, steward.name, summary, { event: 'member_joined', subject_type: 'agent', subject_id: target.id, agent_id: target.id, agent_created: created })
    } else if (action.action === 'remove') {
      tx.update(teamRoomMembers).set({ status: 'removed', updatedAt: at }).where(eq(teamRoomMembers.id, member!.id)).run()
      summary = `${steward.name} 将「${name}」移出了团队`
      messageId = appendRoomEvent(tx, context.organizationId, room.id, steward.name, summary, { event: 'member_removed', subject_type: 'agent', subject_id: target!.id })
    } else if (action.action === 'update_team') {
      tx.update(teamRooms).set({ name, ...(action.description !== undefined ? { description: action.description.trim() } : {}), updatedAt: at }).where(eq(teamRooms.id, room.id)).run()
      summary = `${steward.name} 更新了团队名称和说明`
      messageId = appendRoomEvent(tx, context.organizationId, room.id, steward.name, summary, { event: 'team_updated' })
    } else {
      const config = JSON.parse(target!.harnessConfigJson || '{}')
      tx.update(agents).set({ harnessConfigJson: JSON.stringify({ ...config, systemPrompt: instructions }), updatedAt: at }).where(eq(agents.id, target!.id)).run()
      summary = `${steward.name} 更新了「${name}」的职责`
      messageId = appendRoomEvent(tx, context.organizationId, room.id, steward.name, summary, { event: 'member_updated', agent_id: target!.id })
    }
    recordEvent(new HubDatabaseAdapter(db, context.organizationId), owner.username, '', 'team.steward_action', 'team_room', room.id, { action: action.action, actor_agent_id: steward.id, target_agent_id: target?.id, message_id: messageId }, tx)
  })
  } catch { return fail('团队操作未完成，请检查名称、成员配置与可用模型。') }
  await wsHub.broadcastGlobal(context.organizationId, { type: 'team.room.message', room_id: room.id, message_id: messageId, sender_type: 'system' })
  return { ok: true, messageId, jobQueued: false, summary }
}
