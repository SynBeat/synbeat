import { roomWorkspaceId } from './conversationWorkspaceBindings.js'
import { isTeamRuntime, runtimeCatalogEntry } from '@synbeat/types'
import { and, desc, eq, inArray, max } from 'drizzle-orm'
import { agents, getDatabase, newId, nowIso, recordEvent, teamRoomAgentJobs, teamRoomMembers, teamRoomMessages, teamRooms, users, type DrizzleDB } from '@synbeat/core'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { wsHub } from '../ws/hub.js'
import { RoomWorkService } from './roomWorkService.js'
import { WorkAssistantService } from './workAssistantService.js'

export const MAX_RELAY_HOP = 6
export const MAX_RELAY_CONTENT_CHARS = 2000

/** Bind room tools to the authorized group for all Team runtimes. */
export function roomRelayGrantScope(input: {
  isGroupSession: boolean
  room: { id: string; agentRelayEnabled?: number | boolean } | null | undefined
  harnessKind: string
}): { roomId: string } | undefined {
  if (!input.isGroupSession || !input.room || !isTeamRuntime(input.harnessKind)) return undefined
  return { roomId: input.room.id }
}

export interface RelayInput {
  organizationId: string
  roomId: string
  /** Null when a human relays a message manually. */
  fromAgentId: string | null
  /** The human who is accountable for this chain (job requester semantics). */
  requesterUserId: number
  toAgentRef: string
  intent: 'request' | 'result' | 'fyi'
  content: string
  sourceMessageId: string
  /** Chain fields for agent-originated relays; human relays start a chain. */
  chainId?: string
  hop?: number
}

export type RelayResult =
  | { ok: true; messageId: string; jobId: string | null; alreadyRelayed?: boolean }
  | { ok: false; status: number; error: string; roster?: string[] }

/** Active Agent members of a room with their harness kind. */
export function activeRoomAgents(db: DrizzleDB, organizationId: string, roomId: string): Array<{ agentId: string; name: string; harnessKind: string }> {
  return db.select().from(teamRoomMembers).where(and(
    eq(teamRoomMembers.organizationId, organizationId), eq(teamRoomMembers.roomId, roomId), eq(teamRoomMembers.status, 'active'),
  )).all().filter((member) => member.subjectType === 'agent').flatMap((member) => {
    const agent = db.select().from(agents).where(and(eq(agents.organizationId, organizationId), eq(agents.id, member.subjectId))).get()
    return agent ? [{ agentId: agent.id, name: agent.name, harnessKind: agent.harnessKind }] : []
  })
}

const INTENT_LABEL: Record<RelayInput['intent'], string> = { request: '请求', result: '结果', fyi: '知会' }

/**
 * The single A2A relay path shared by the send_to_agent tool, the manual
 * "转传话" endpoint and the suggestion card. Fail-closed: every validation
 * happens before anything is written, and errors carry the roster so the
 * calling model can self-correct.
 */
export async function relayToAgent(input: RelayInput): Promise<RelayResult> {
  const db = getDatabase()
  const content = input.content.trim()
  if (!content) return { ok: false, status: 422, error: '协作内容不能为空。' }
  if (content.length > MAX_RELAY_CONTENT_CHARS) return { ok: false, status: 413, error: `协作内容不能超过 ${MAX_RELAY_CONTENT_CHARS} 字。` }
  const room = db.select().from(teamRooms).where(and(eq(teamRooms.organizationId, input.organizationId), eq(teamRooms.id, input.roomId))).get()
  if (!room || room.status !== 'active') return { ok: false, status: 404, error: '群聊不存在或已归档。' }

  const roster = activeRoomAgents(db, input.organizationId, input.roomId)
  const target = roster.find((agent) => agent.agentId === input.toAgentRef || agent.name === input.toAgentRef)
  if (!target) {
    return { ok: false, status: 404, error: `智能体「${input.toAgentRef}」不是本群的活跃成员。`, roster: roster.map((agent) => agent.name) }
  }
  if (input.fromAgentId && target.agentId === input.fromAgentId) return { ok: false, status: 422, error: '不能把话传给自己。' }
  if (!isTeamRuntime(target.harnessKind)) return { ok: false, status: 422, error: `智能体「${target.name}」的运行时不支持智能体协作。` }

  const source = db.select().from(teamRoomMessages).where(and(
    eq(teamRoomMessages.organizationId, input.organizationId), eq(teamRoomMessages.roomId, input.roomId), eq(teamRoomMessages.id, input.sourceMessageId),
  )).get()
  if (!source) return { ok: false, status: 422, error: '协作来源消息不存在。' }
  let workspaceId = roomWorkspaceId(room)
  let taskId: string | null = null
  let workDelegationId: string | null = null
  let quietSchedule = false
  const sourceJob = db.select().from(teamRoomAgentJobs).where(and(eq(teamRoomAgentJobs.organizationId, input.organizationId), eq(teamRoomAgentJobs.roomId, room.id), eq(teamRoomAgentJobs.messageId, source.id), eq(teamRoomAgentJobs.agentId, input.fromAgentId || ''))).get()
  try {
    const metadata = JSON.parse(source.metadataJson || '{}')
    quietSchedule = Boolean(sourceJob?.chainId?.startsWith('schedule:') && metadata.notification_mode === 'changes')
    workspaceId = sourceJob?.workspaceId || workspaceId
    if (sourceJob?.taskId) { new RoomWorkService().assertJob(sourceJob); taskId = sourceJob.taskId }
    workDelegationId = typeof metadata?.work_delegation_id === 'string' ? metadata.work_delegation_id : null
    if (workDelegationId) new WorkAssistantService().teamJob(input.organizationId, room.id, workDelegationId, input.requesterUserId)
  } catch { return { ok: false, status: 409, error: '来源工作已不可执行，不能继续协作。' } }

  const nextHop = input.fromAgentId ? (input.hop ?? 0) + 1 : 0
  if (nextHop > MAX_RELAY_HOP) {
    return { ok: false, status: 422, error: `协作链已达 ${MAX_RELAY_HOP} 跳上限，请在回复中直接向人类说明结果。` }
  }
  const chainId = input.chainId || input.sourceMessageId

  // Idempotency for tool retries: an identical relay already pending for the
  // same chain and target is returned instead of queueing a second job.
  if (input.intent !== 'fyi') {
    const pendingJobs = db.select().from(teamRoomAgentJobs).where(and(
      eq(teamRoomAgentJobs.organizationId, input.organizationId), eq(teamRoomAgentJobs.roomId, input.roomId),
      eq(teamRoomAgentJobs.agentId, target.agentId), eq(teamRoomAgentJobs.chainId, chainId),
      inArray(teamRoomAgentJobs.status, ['queued', 'retry_wait', 'running']),
    )).all()
    if (pendingJobs.length) {
      const pendingMessageIds = new Set(pendingJobs.map((job) => job.messageId))
      const duplicate = db.select().from(teamRoomMessages).where(and(
        eq(teamRoomMessages.organizationId, input.organizationId), eq(teamRoomMessages.roomId, input.roomId),
      )).orderBy(desc(teamRoomMessages.sequence)).all()
        .filter((row) => pendingMessageIds.has(row.id))
        .find((row) => {
          try {
            const meta = JSON.parse(row.metadataJson || '{}') as Record<string, unknown>
            return meta.event === 'agent_relay' && meta.content === content
          } catch { return false }
        })
      if (duplicate) return { ok: true, messageId: duplicate.id, jobId: pendingJobs[0].id, alreadyRelayed: true }
    }
  }

  const fromAgent = input.fromAgentId
    ? db.select().from(agents).where(and(eq(agents.organizationId, input.organizationId), eq(agents.id, input.fromAgentId))).get()
    : null
  const requester = db.select().from(users).where(eq(users.id, input.requesterUserId)).get()
  const senderId = fromAgent?.name || requester?.username || ''
  const now = nowIso()
  const messageId = newId()
  const jobId = input.intent === 'fyi' ? null : newId()
  const metadata = {
    ...(taskId ? { task_id: taskId } : {}),
    ...(workDelegationId ? { work_delegation_id: workDelegationId } : {}),
    ...(sourceJob && ['running', 'cancel_requested'].includes(sourceJob.status) ? { source_job_id: sourceJob.id, source_run_id: sourceJob.runId } : {}),
    event: 'agent_relay', workspace_id: workspaceId, content,
    ...(quietSchedule ? { notification_mode: 'changes' } : {}),
    from_agent_id: input.fromAgentId || null, from_agent_name: fromAgent?.name || null,
    to_agent_id: target.agentId, to_agent_name: target.name, intent: input.intent,
    hop: nextHop, chain_id: chainId, source_message_id: input.sourceMessageId, requester_user_id: input.requesterUserId,
  }

  db.transaction((tx) => {
    const current = tx.select({ value: max(teamRoomMessages.sequence) }).from(teamRoomMessages).where(and(
      eq(teamRoomMessages.organizationId, input.organizationId), eq(teamRoomMessages.roomId, input.roomId),
    )).get()?.value || 0
    tx.insert(teamRoomMessages).values({
      id: messageId, organizationId: input.organizationId, roomId: input.roomId, sequence: current + 1,
      senderType: fromAgent ? 'agent' : 'human', senderId,
      body: fromAgent
        ? `${fromAgent.name} → ${target.name}（${INTENT_LABEL[input.intent]}${input.intent === 'fyi' ? '，无需回应' : ''}）`
        : `${senderId} 向智能体发送了协作消息： ${target.name}`,
      threadKey: 'general', replyToMessageId: null, metadataJson: JSON.stringify(metadata), createdAt: now,
    }).run()
    if (jobId) {
      tx.insert(teamRoomAgentJobs).values({
        id: jobId, organizationId: input.organizationId, roomId: input.roomId, messageId,
        agentId: target.agentId, requestedByUserId: input.requesterUserId, chainId, hop: nextHop,
        workDelegationId, taskId, workspaceId,
        status: 'queued', createdAt: now,
      }).run()
    }
    if (!quietSchedule) tx.update(teamRooms).set({ updatedAt: now }).where(and(eq(teamRooms.organizationId, input.organizationId), eq(teamRooms.id, input.roomId))).run()
    recordEvent(new HubDatabaseAdapter(db, input.organizationId), senderId, '', 'team.room.agent_relay', 'team_room_message', messageId, {
      room_id: input.roomId, from_agent_id: input.fromAgentId || null, to_agent_id: target.agentId,
      intent: input.intent, hop: nextHop, chain_id: chainId, job_id: jobId,
    }, tx)
  })

  await wsHub.broadcastGlobal(input.organizationId, { type: 'team.room.message', room_id: input.roomId, message_id: messageId })
  return { ok: true, messageId, jobId, alreadyRelayed: false }
}
