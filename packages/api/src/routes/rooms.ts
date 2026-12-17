import { scheduleNotification } from '../services/scheduleToolService.js'
import { roomAgentIdentity } from '../services/roomAgentIdentity.js'
import { DEFAULT_ROOM_MEMORY } from '../services/roomRuntimeMemory.js'
import roomInvitations from './roomInvitations.js'
import roomWorkflows from './roomWorkflows.js'
import { followupForJob } from '../services/followupService.js'
import { teamContacts } from '@synbeat/core'
import { validateMemorySelection, roomAgentMemory } from '../services/roomMemoryGrants.js'
// SQLite routes only. PostgreSQL uses collaborationStored.ts.
import { officialAvatarAsset } from '../assets/officialAvatars.js'
import { roomWorkspaceId } from '../services/conversationWorkspaceBindings.js'
import { hasMention, isTeamRuntime } from '@synbeat/types'
import { ExecutionNodeService } from '../services/executionNodeService.js'
import { appendRoomEvent } from '../services/roomEventService.js'
import { availableRoomFilePath, saveRoomArtifactFile, updateWorkDeliveryNotice } from '../services/workDeliveryService.js'
import { Hono } from 'hono'
import {
  agentPortableSkillBindings, agents, artifacts, getDatabase, getRawDatabase, HttpError, memberships, messages as runtimeMessages, newId, nowIso, recordEvent, runs as runtimeRuns, teamRoomMembers,
  teamRoomMessages, teamRoomReadCursors, teamRooms, teamRoomWorkItems, teamRoomAgentJobs, teamRoomMemoryProposals, users, workItems, notifications,
  workspaceMembers, workspaces, roomWorkspaceResources,
} from '@synbeat/core'
import { getApprovalService } from '@synbeat/harness'
import { and, asc, desc, eq, gt, lt, inArray, isNull, max, getTableColumns, sql, count } from 'drizzle-orm'
import { organizationIdForUser, requireRoomPermission, requireRunPermission, requireUser, requireWorkspacePermission } from '../middleware/auth.js'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { WorkItemService } from '../services/workItemService.js'
import { WorkAssistantService } from '../services/workAssistantService.js'
import { RoomWorkService } from '../services/roomWorkService.js'
import { createSelfWork } from '../services/selfWorkService.js'
import { generateMemoryCandidate } from '../services/memoryProposalService.js'
import { relayToAgent } from '../services/roomRelayService.js'
import { canUseAgent } from './agents.js'
import { wsHub } from '../ws/hub.js'
import { projectDirectory, roomSharedDir, workspaceDir } from '../workspacePaths.js'
import { resolveWorkspacePath } from './workspace.js'
import { getBlobBackend } from '../storage/blobStore.js'
import { basename, dirname, relative } from 'node:path'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { readRuntimeSecurityConfig } from '../config.js'
import { runtimeLifecycle } from '../services/runtimeLifecycleService.js'
import { CloudSandboxService } from '../services/cloudSandboxService.js'
import { roomHubHarness } from '../services/roomHubRuntime.js'

const router = new Hono().route('/', roomInvitations).route('/', roomWorkflows)
const roomSandbox = new CloudSandboxService()
const ROOM_PERMISSION_MODES = new Set(['default', 'accept_edits', 'explore', 'dont_ask', 'bypass', 'request', 'auto', 'full'])

function metadata(value: string): Record<string, unknown> {
  try { return JSON.parse(value || '{}') as Record<string, unknown> } catch { return {} }
}

function durableJobProgressEvents(rows: Array<typeof runtimeMessages.$inferSelect>) {
  const events: Array<
    | { kind: 'text'; text: string }
    | { kind: 'thinking'; text: string }
    | { kind: 'tool'; id: string; name: string; input: string; result?: string; state: 'running' | 'completed' | 'failed' }
  > = []
  for (const row of rows) {
    if (row.role === 'assistant') {
      const previous = events[events.length - 1]
      if (previous?.kind === 'text') previous.text += row.content
      else events.push({ kind: 'text', text: row.content })
      continue
    }
    if (row.role === 'reasoning') {
      const previous = events[events.length - 1]
      if (previous?.kind === 'thinking') previous.text += row.content
      else events.push({ kind: 'thinking', text: row.content })
      continue
    }
    if (row.role === 'toolCall') {
      events.push({ kind: 'tool', id: row.toolCallId || String(row.id), name: row.toolName || '工具', input: row.content, state: 'running' })
      continue
    }
    const matching = [...events].reverse().find((event): event is Extract<(typeof events)[number], { kind: 'tool' }> => event.kind === 'tool' && event.state === 'running' && (!row.toolCallId || event.id === row.toolCallId))
    if (matching) { matching.state = row.isError ? 'failed' : 'completed'; matching.result = row.content }
    else events.push({ kind: 'tool', id: row.toolCallId || String(row.id), name: row.toolName || '工具', input: '', result: row.content, state: row.isError ? 'failed' : 'completed' })
  }
  return events
}

function portableSkillGrants(db: ReturnType<typeof getDatabase>, organizationId: string, agentId: string, requested: unknown): string[] {
  const ids = Array.isArray(requested) ? [...new Set(requested.map((value) => String(value).trim()).filter(Boolean))] : []
  if (ids.length > 64) throw new HttpError(422, 'An Agent can bring at most 64 Skills into one room.')
  const owned = new Set(db.select().from(agentPortableSkillBindings).where(and(
    eq(agentPortableSkillBindings.organizationId, organizationId),
    eq(agentPortableSkillBindings.agentId, agentId),
    eq(agentPortableSkillBindings.enabled, true),
  )).all().map((binding) => binding.itemId))
  const invalid = ids.find((id) => !owned.has(id))
  if (invalid) throw new HttpError(409, `Skill ${invalid} is not an active portable Skill of this Agent.`)
  return ids
}

export { hasMention } from '@synbeat/types'

function requireInviteeWorkspaceAccess(person: typeof users.$inferSelect, organizationId: string, workspaceId: string) {
  const membership = getDatabase().select().from(memberships).where(and(
    eq(memberships.organizationId, organizationId), eq(memberships.userId, person.id), eq(memberships.status, 'active'),
  )).get()
  if (!membership) throw new HttpError(404, '组织成员不存在。')
  requireWorkspacePermission({ ...person, __jwtPayload: { org_id: organizationId }, __membership: membership } as Parameters<typeof requireWorkspacePermission>[0], workspaceId, 'read')
}

function messageJson(row: typeof teamRoomMessages.$inferSelect, workspaceId?: string) {
  return {
    id: row.id,
    room_id: row.roomId,
    sequence: row.sequence,
    user: row.senderId,
    sender_type: row.senderType,
    sender_id: row.senderId,
    text: row.body,
    thread_key: row.threadKey,
    reply_to_message_id: row.replyToMessageId,
    pinned_at: row.pinnedAt,
    pinned_by_user_id: row.pinnedByUserId,
    metadata: { workspace_id: workspaceId || getDatabase().select({ workspaceId: teamRooms.workspaceId }).from(teamRooms).where(eq(teamRooms.id, row.roomId)).get()?.workspaceId, ...metadata(row.metadataJson) },
    ts: row.createdAt,
  }
}

const MAX_ROOM_MEMORY_CHARS = 128 * 1024

function roomMemoryFile(workspaceId: string) {
  return resolveWorkspacePath(workspaceDir(workspaceId), 'AGENTS.md')
}

function readRoomMemory(workspaceId: string) {
  const path = roomMemoryFile(workspaceId)
  return existsSync(path) ? readFileSync(path, 'utf8') : DEFAULT_ROOM_MEMORY
}

function memorySha256(content: string) {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

function writeRoomMemory(workspaceId: string, content: string) {
  if (content.length > MAX_ROOM_MEMORY_CHARS) throw new HttpError(422, '群长期记忆不能超过 128 KiB。')
  const target = roomMemoryFile(workspaceId)
  mkdirSync(dirname(target), { recursive: true })
  const temporary = resolveWorkspacePath(dirname(target), `.AGENTS.${newId()}.tmp`)
  writeFileSync(temporary, content, 'utf8')
  renameSync(temporary, target)
}

function parseStringArray(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? parsed.map(String) : []
  } catch { return [] }
}

const ROOM_MEMORY_PENDING_THRESHOLD = 100

/** Nudge room managers once per window when unconsolidated messages pile up. */
function maybeNotifyMemoryThreshold(db: ReturnType<typeof getDatabase>, organizationId: string, roomId: string, roomName: string, latestSequence: number) {
  const latestApplied = db.select().from(teamRoomMemoryProposals).where(and(
    eq(teamRoomMemoryProposals.organizationId, organizationId), eq(teamRoomMemoryProposals.roomId, roomId), eq(teamRoomMemoryProposals.status, 'applied'),
  )).orderBy(desc(teamRoomMemoryProposals.appliedAt)).get()
  const pending = latestSequence - (latestApplied?.sourceToSequence || 0)
  if (pending < ROOM_MEMORY_PENDING_THRESHOLD) return
  const since = latestApplied?.appliedAt || ''
  const alreadyNotified = db.select().from(notifications).where(and(
    eq(notifications.organizationId, organizationId), eq(notifications.kind, 'room_memory_threshold'), eq(notifications.sourceId, roomId),
  )).all().some((row) => row.createdAt > since)
  if (alreadyNotified) return
  const managerIds = db.select().from(teamRoomMembers).where(and(
    eq(teamRoomMembers.organizationId, organizationId), eq(teamRoomMembers.roomId, roomId), eq(teamRoomMembers.status, 'active'),
  )).all().filter((member) => member.subjectType === 'user' && (member.role === 'owner' || member.role === 'admin')).map((member) => Number(member.subjectId))
  if (!managerIds.length) return
  const now = nowIso()
  for (const managerId of managerIds) {
    db.insert(notifications).values({
      id: newId(), organizationId, userId: managerId, kind: 'room_memory_threshold',
      title: `「${roomName}」有 ${pending} 条群消息还未沉淀为长期记忆`,
      body: '消息量达到阈值，建议从群聊生成记忆候选，确认后写入群记忆。',
      sourceType: 'room', sourceId: roomId, metadataJson: JSON.stringify({ room_id: roomId, pending_count: pending }), createdAt: now,
    }).run()
  }
}

function memoryProposalJson(row: typeof teamRoomMemoryProposals.$inferSelect) {
  const sourceIds = parseStringArray(row.sourceMessageIdsJson)
  const sourceSet = new Set(sourceIds)
  const sourceMessages = getDatabase().select().from(teamRoomMessages).where(and(
    eq(teamRoomMessages.organizationId, row.organizationId), eq(teamRoomMessages.roomId, row.roomId),
  )).orderBy(teamRoomMessages.sequence).all().filter((message) => sourceSet.has(message.id)).map(row => messageJson(row))
  return {
    id: row.id,
    room_id: row.roomId,
    workspace_id: row.workspaceId,
    status: row.status,
    generation_mode: row.generationMode,
    source_from_sequence: row.sourceFromSequence,
    source_to_sequence: row.sourceToSequence,
    source_message_ids: sourceIds,
    source_messages: sourceMessages,
    source_proposal_id: row.sourceProposalId || null,
    generator_label: row.generatorLabel || null,
    base_content: row.baseContent,
    base_sha256: row.baseSha256,
    proposed_content: row.proposedContent,
    created_by: row.createdBy,
    reviewed_by: row.reviewedBy,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    reviewed_at: row.reviewedAt,
    applied_at: row.appliedAt,
  }
}

function linkedWorkItems(organizationId: string, roomId: string, username: string, allSpaces = false) {
  const db = getDatabase()
  const service = new WorkItemService()
  return db.select().from(teamRoomWorkItems).where(and(
    eq(teamRoomWorkItems.organizationId, organizationId),
    eq(teamRoomWorkItems.roomId, roomId),
  )).all().flatMap((link) => {
    const item = db.select().from(workItems).where(and(eq(workItems.organizationId, organizationId), eq(workItems.id, link.workItemId))).get()
    if (!item) return []
    const room = db.select().from(teamRooms).where(eq(teamRooms.id, roomId)).get()
    if (!allSpaces && room && item.workspaceId !== roomWorkspaceId(room)) return []
    try { return [service.getProjection(organizationId, item.id, username)] } catch { return [] }
  }).sort((a, b) => b.updated_at.localeCompare(a.updated_at))
}

function roomJson(room: typeof teamRooms.$inferSelect, userId: number, username: string) {
  const db = getDatabase()
  const avatarMembers: Array<{ kind: 'human' | 'agent'; id: string; name: string; avatar_data_url: string | null }> = []
  if (room.spaceMode === 'dedicated') {
    for (const member of db.select().from(workspaceMembers).where(and(
      eq(workspaceMembers.organizationId, room.organizationId), eq(workspaceMembers.workspaceId, room.workspaceId), eq(workspaceMembers.status, 'active'),
    )).all()) {
      const person = db.select({ publicId: users.publicId, username: users.username, avatarDataUrl: users.avatarDataUrl }).from(users).where(eq(users.id, member.userId)).get()
      if (person) avatarMembers.push({ kind: 'human', id: person.publicId, name: person.username, avatar_data_url: person.avatarDataUrl })
    }
  }
  for (const member of db.select().from(teamRoomMembers).where(and(
    eq(teamRoomMembers.organizationId, room.organizationId), eq(teamRoomMembers.roomId, room.id), eq(teamRoomMembers.status, 'active'),
  )).all()) {
    if (member.subjectType === 'agent') {
      const agent = db.select({ name: agents.name, avatarDataUrl: agents.avatarDataUrl }).from(agents).where(and(eq(agents.organizationId, room.organizationId), eq(agents.id, member.subjectId))).get()
      if (agent) avatarMembers.push({ kind: 'agent', id: member.subjectId, name: agent.name, avatar_data_url: agent.avatarDataUrl })
    } else if (room.spaceMode !== 'dedicated') {
      const person = db.select({ publicId: users.publicId, username: users.username, avatarDataUrl: users.avatarDataUrl }).from(users).where(eq(users.id, Number(member.subjectId))).get()
      if (person) avatarMembers.push({ kind: 'human', id: person.publicId, name: person.username, avatar_data_url: person.avatarDataUrl })
    }
  }
  // Show both people and agents in the four-tile group portrait. Taking the
  // first four workspace members could hide every agent in larger rooms.
  const people = avatarMembers.filter((member) => member.kind === 'human')
  const agentsInRoom = avatarMembers.filter((member) => member.kind === 'agent')
  const avatarPreview = [people[0], agentsInRoom[0], people[1], agentsInRoom[1], ...people.slice(2), ...agentsInRoom.slice(2)].filter((member): member is (typeof avatarMembers)[number] => Boolean(member)).slice(0, 4)
  const visible = sql`NOT (coalesce(json_extract(${teamRoomMessages.metadataJson}, '$.notification_mode'), '') = 'changes' AND coalesce(json_extract(${teamRoomMessages.metadataJson}, '$.event'), '') IN ('schedule_trigger', 'agent_relay'))`
  const latest = db.select().from(teamRoomMessages).where(and(
    eq(teamRoomMessages.organizationId, room.organizationId),
    eq(teamRoomMessages.roomId, room.id), visible,
  )).orderBy(desc(teamRoomMessages.sequence)).get()
  const cursor = db.select().from(teamRoomReadCursors).where(and(
    eq(teamRoomReadCursors.organizationId, room.organizationId),
    eq(teamRoomReadCursors.roomId, room.id),
    eq(teamRoomReadCursors.userId, userId),
  )).get()
  const workspaceMember = room.spaceMode === 'dedicated' ? db.select().from(workspaceMembers).where(and(
    eq(workspaceMembers.organizationId, room.organizationId), eq(workspaceMembers.workspaceId, room.workspaceId),
    eq(workspaceMembers.userId, userId), eq(workspaceMembers.status, 'active'),
  )).get() : null
  const member = room.spaceMode === 'dedicated' ? null : db.select().from(teamRoomMembers).where(and(
    eq(teamRoomMembers.organizationId, room.organizationId), eq(teamRoomMembers.roomId, room.id),
    eq(teamRoomMembers.subjectType, 'user'), eq(teamRoomMembers.subjectId, String(userId)), eq(teamRoomMembers.status, 'active'),
  )).get()
  const myRole = workspaceMember
    ? (workspaceMember.role === 'owner' ? 'owner' : workspaceMember.role === 'manager' ? 'admin' : 'member')
    : member?.role || null
  const work = linkedWorkItems(room.organizationId, room.id, username)
  return {
    id: room.id,
    organization_id: room.organizationId,
    workspace_id: roomWorkspaceId(room),
    workspace_choices: [{ id: room.workspaceId, name: `${room.name} · 默认空间` }, ...db.select().from(roomWorkspaceResources).where(and(eq(roomWorkspaceResources.organizationId, room.organizationId), eq(roomWorkspaceResources.roomId, room.id))).all().flatMap(resource => { const space = db.select().from(workspaces).where(and(eq(workspaces.id, resource.workspaceId), eq(workspaces.status, 'active'))).get(); return space ? [{ id: space.id, name: space.name }] : [] })],
    space_mode: room.spaceMode,
    conversation_kind: room.conversationKind,
    steward_agent_id: room.stewardAgentId,
    name: room.name,
    avatar_members: avatarPreview,
    description: room.description,
    announcement: room.announcement || null,
    announced_by: room.announcedByUserId ? db.select({ username: users.username }).from(users).where(eq(users.id, room.announcedByUserId)).get()?.username || null : null,
    announced_at: room.announcedAt || null,
    permission_mode: ROOM_PERMISSION_MODES.has(room.permissionMode) ? room.permissionMode : 'default',
    status: room.status,
    created_by: room.createdBy,
    created_at: room.createdAt,
    updated_at: latest?.createdAt || room.updatedAt,
    unread_count: db.select({value:count()}).from(teamRoomMessages).where(and(eq(teamRoomMessages.organizationId,room.organizationId),eq(teamRoomMessages.roomId,room.id),gt(teamRoomMessages.sequence,cursor?.lastReadSequence||0),visible)).get()?.value || 0,
    latest_message: latest ? messageJson(latest) : null,
    my_role: myRole,
    work_items: work,
    active_work_item: work.find((item) => !['completed', 'cancelled'].includes(item.state)) || work[0] || null,
  }
}

router.get('/', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const rooms = getDatabase().select().from(teamRooms).where(and(
    eq(teamRooms.organizationId, organizationId),
    eq(teamRooms.status, 'active'),
  )).all().filter((room) => {
    try { requireRoomPermission(user, room.id); return true } catch { return false }
  }).map((room) => roomJson(room, user.id, user.username)).sort((a, b) => b.updated_at.localeCompare(a.updated_at))
  const items = c.req.query('view') === 'summary' ? rooms.map(room => ({ ...room,
    avatar_members: room.avatar_members.map(member => {
      const avatar_asset = officialAvatarAsset(member.avatar_data_url)
      return { ...member, avatar_asset, ...(avatar_asset ? { avatar_data_url: null } : {}) }
    }),
  })) : rooms
  return c.json({ items })
})

function isSavedContact(organizationId: string, owner: number, peer: number) {
  return owner === peer || Boolean(getDatabase().select({ id: teamContacts.id }).from(teamContacts).where(and(
    eq(teamContacts.organizationId, organizationId), eq(teamContacts.ownerUserId, owner), eq(teamContacts.contactUserId, peer),
  )).get())
}

router.post('/', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  type CreateRoomBody = { name?: string; description?: string; workspace_id?: string; user_ids?: string[]; agent_ids?: string[]; conversation_kind?: string; steward_agent_id?: string }
  const body = await c.req.json<CreateRoomBody>().catch(() => ({} as CreateRoomBody))
  const name = String(body.name || '').trim()
  const requestedWorkspaceId = String(body.workspace_id || '').trim()
  const conversationKind = body.conversation_kind || 'collaboration'
  if (!['collaboration', 'agent_team'].includes(conversationKind)) throw new HttpError(422, '无效的会话类型。')
  const stewardAgentId = conversationKind === 'agent_team' ? String(body.steward_agent_id || '').trim() : null
  if (conversationKind === 'agent_team' && (body.user_ids || []).length) throw new HttpError(422, '智能体团队仅允许拥有者与智能体参与。')
  if (!name) throw new HttpError(422, '群名称不能为空。')
  if (requestedWorkspaceId) requireWorkspacePermission(user, requestedWorkspaceId, 'manage')
  const db = getDatabase()
  const roomId = newId()
  const workspaceId = requestedWorkspaceId || newId()
  const now = nowIso()
  const requestedUsers = [...new Set([String(user.id), ...(body.user_ids || []).map(String)])]
  const requestedAgents = [...new Set((body.agent_ids || []).map(String))]
  if (conversationKind === 'agent_team' && (!stewardAgentId || !requestedAgents.includes(stewardAgentId) || requestedAgents.length < 2 || requestedAgents.length > 8)) throw new HttpError(422, '请选择 2–8 个智能体，并从成员中指定管家。')
  const validUsers = [...new Set(requestedUsers.flatMap((requestedId) => {
    const numeric = Number(requestedId)
    const person = Number.isInteger(numeric) ? db.select().from(users).where(eq(users.id, numeric)).get() : db.select().from(users).where(eq(users.publicId, requestedId)).get()
    if (!person || !db.select({ id: memberships.id }).from(memberships).where(and(eq(memberships.organizationId, organizationId), eq(memberships.userId, person.id), eq(memberships.status, 'active'))).get()) return []
    if (!isSavedContact(organizationId, user.id, person.id)) throw new HttpError(403, '请先将同事添加到通讯录。')
    return [String(person.id)]
  }))]
  if (validUsers.length !== requestedUsers.length) throw new HttpError(422, '有成员不在当前组织。')
  if (requestedWorkspaceId && db.select().from(teamRooms).where(and(eq(teamRooms.organizationId, organizationId), eq(teamRooms.workspaceId, requestedWorkspaceId), eq(teamRooms.status, 'active'))).get()) throw new HttpError(409, '该项目已有群聊。')
  if (!validUsers.includes(String(user.id))) throw new HttpError(403, '当前用户不是组织成员。')
  const publishedAgents: Record<string,string> = {}
  db.transaction((tx) => {
    const validAgents = requestedAgents.map(id => roomAgentIdentity(organizationId, id, user))
    validAgents.forEach((agent, index) => { if (agent.id !== requestedAgents[index]) publishedAgents[requestedAgents[index]] = agent.id })
    if (conversationKind === 'agent_team' && validAgents.some(agent => !isTeamRuntime(agent.harnessKind))) throw new HttpError(422, '团队成员需要使用支持团队协作的运行方式。')
    if (!requestedWorkspaceId) {
      tx.insert(workspaces).values({
        id: workspaceId, organizationId, slug: `room-${roomId}`.slice(0, 80), name,
        kind: 'project', visibility: 'members', storageKind: 'hub_local', storageConfigJson: JSON.stringify({ projectDirectory: projectDirectory(organizationId, user.publicId, workspaceId, name, 'room') }),
        status: 'active', createdBy: user.username, createdAt: now, updatedAt: now,
      }).run()
      for (const subjectId of validUsers) tx.insert(workspaceMembers).values({
        id: newId(), organizationId, workspaceId, userId: Number(subjectId),
        role: subjectId === String(user.id) ? 'owner' : 'member', status: 'active',
        createdBy: user.username, createdAt: now, updatedAt: now,
      }).run()
    }
    if (requestedWorkspaceId) for (const subjectId of validUsers) {
      const existing = tx.select().from(workspaceMembers).where(and(eq(workspaceMembers.organizationId, organizationId), eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, Number(subjectId)))).get()
      if (existing) tx.update(workspaceMembers).set({ status: 'active', updatedAt: now }).where(eq(workspaceMembers.id, existing.id)).run()
      else tx.insert(workspaceMembers).values({ id: newId(), organizationId, workspaceId, userId: Number(subjectId), role: subjectId === String(user.id) ? 'owner' : 'member', status: 'active', createdBy: user.username, createdAt: now, updatedAt: now }).run()
    }
    tx.insert(teamRooms).values({ id: roomId, organizationId, workspaceId, spaceMode: 'dedicated', conversationKind: conversationKind as 'collaboration' | 'agent_team', stewardAgentId, agentRelayEnabled: conversationKind === 'agent_team' ? 1 : 0, name, description: String(body.description || '').trim(), status: 'active', createdByUserId: user.id, createdBy: user.username, createdAt: now, updatedAt: now }).run()
    for (const agent of validAgents) if (agent) tx.insert(teamRoomMembers).values({ id: newId(), organizationId, roomId, subjectType: 'agent', subjectId: agent.id, role: 'member', status: 'active', addedByUserId: user.id, addedBy: user.username, joinedAt: now, updatedAt: now }).run()
    recordEvent(new HubDatabaseAdapter(db, organizationId), user.username, '', 'team.room_created', 'team_room', roomId, { workspace_id: workspaceId, space_mode: 'dedicated' }, tx)
  })
  roomSharedDir(workspaceId)
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.created', room_id: roomId })
  return c.json({ ...roomJson(db.select().from(teamRooms).where(eq(teamRooms.id, roomId)).get()!, user.id, user.username), published_agents:publishedAgents }, 201)
})

router.patch('/:id/agent-team', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId, room } = requireRoomPermission(user, c.req.param('id'), 'manage')
  if (room.conversationKind !== 'agent_team') throw new HttpError(422, '此会话不是智能体团队。')
  const body = await c.req.json<{ name: string; description?: string; agent_ids: string[]; steward_agent_id: string }>()
  const ids = Array.isArray(body.agent_ids) ? [...new Set(body.agent_ids)] : []
  if (!body.name?.trim() || ids.length < 2 || ids.length > 8 || !ids.includes(body.steward_agent_id)) throw new HttpError(422, '请填写团队名称，选择 2–8 个成员并指定管家。')
  const db = getDatabase()
  for (const id of ids) {
    const agent = db.select().from(agents).where(and(eq(agents.organizationId, organizationId), eq(agents.id, id))).get()
    if (!agent || !canUseAgent(agent, user) || !isTeamRuntime(agent.harnessKind)) throw new HttpError(422, '有团队成员不可用。')
  }
  const busy = db.select().from(teamRoomAgentJobs).where(and(eq(teamRoomAgentJobs.roomId, roomId), inArray(teamRoomAgentJobs.status, ['queued', 'retry_wait', 'running', 'cancel_requested']))).get()
  if (busy) throw new HttpError(409, '请等待团队执行完成或停止任务后再修改配置。')
  const now = nowIso()
  db.transaction((tx) => {
    tx.update(teamRooms).set({ name: body.name.trim(), description: String(body.description || '').trim(), stewardAgentId: body.steward_agent_id, updatedAt: now }).where(eq(teamRooms.id, roomId)).run()
    const members = tx.select().from(teamRoomMembers).where(and(eq(teamRoomMembers.roomId, roomId), eq(teamRoomMembers.subjectType, 'agent'))).all()
    for (const member of members) tx.update(teamRoomMembers).set({ status: ids.includes(member.subjectId) ? 'active' : 'removed', updatedAt: now }).where(eq(teamRoomMembers.id, member.id)).run()
    for (const id of ids.filter((id) => !members.some((member) => member.subjectId === id))) tx.insert(teamRoomMembers).values({ id: newId(), organizationId, roomId, subjectType: 'agent', subjectId: id, role: 'member', status: 'active', addedByUserId: user.id, addedBy: user.username, joinedAt: now, updatedAt: now }).run()
    for (const id of ids.filter((id) => !members.some((member) => member.subjectId === id && member.status === 'active'))) {
      const name = tx.select().from(agents).where(eq(agents.id, id)).get()?.name || id
      appendRoomEvent(tx, organizationId, roomId, user.username, `${user.username} 邀请了「${name}」加入团队`, { event: 'member_joined', subject_type: 'agent', subject_id: id, agent_id: id })
    }
    for (const member of members.filter((member) => member.status === 'active' && !ids.includes(member.subjectId))) {
      const name = tx.select().from(agents).where(eq(agents.id, member.subjectId)).get()?.name || member.subjectId
      appendRoomEvent(tx, organizationId, roomId, user.username, `${user.username} 将「${name}」移出了团队`, { event: 'member_removed', subject_type: 'agent', subject_id: member.subjectId })
    }
    if (room.stewardAgentId !== body.steward_agent_id) appendRoomEvent(tx, organizationId, roomId, user.username, `${user.username} 调整了团队管家`, { event: 'team_updated' })
    recordEvent(new HubDatabaseAdapter(db, organizationId), user.username, '', 'team.agent_team_updated', 'team_room', roomId, { steward_agent_id: body.steward_agent_id, agent_ids: ids }, tx)
  })
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.updated', room_id: roomId })
  return c.json(roomJson(db.select().from(teamRooms).where(eq(teamRooms.id, roomId)).get()!, user.id, user.username))
})

router.get('/:id', (c) => {
  const user = requireUser(c)
  const authorization = requireRoomPermission(user, c.req.param('id'))
  return c.json(roomJson(authorization.room, user.id, user.username))
})

/** One durable permission policy for every Agent run started from this room. */
router.patch('/:id/permission-mode', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId } = requireRoomPermission(user, c.req.param('id'), 'manage')
  const body = await c.req.json<{ permission_mode?: unknown }>().catch(() => ({} as { permission_mode?: unknown }))
  const permissionMode = String(body.permission_mode || '')
  if (!ROOM_PERMISSION_MODES.has(permissionMode)) throw new HttpError(422, `无效的群聊权限模式：${permissionMode || '空'}`)
  if (['request','auto','full'].includes(permissionMode)) {
    const security = readRuntimeSecurityConfig()
    if (security.executionMode !== 'sandbox' || !security.publicNetworkEnabled) throw new HttpError(409, '服务器尚未启用三档权限的公网执行环境。')
  }
  if (permissionMode === 'bypass' && !readRuntimeSecurityConfig().unsafeBypassAllowed) {
    throw new HttpError(403, '当前 Hub 未允许“完全访问”模式。')
  }
  const db = getDatabase()
  const now = nowIso()
  db.transaction((tx) => {
    tx.update(teamRooms).set({ permissionMode, updatedAt: now }).where(and(
      eq(teamRooms.organizationId, organizationId), eq(teamRooms.id, roomId),
    )).run()
    recordEvent(new HubDatabaseAdapter(db, organizationId), user.username, '', 'team.room.permission_mode_updated', 'team_room', roomId, {
      room_id: roomId, permission_mode: permissionMode,
    }, tx)
  })
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.updated', room_id: roomId })
  const updated = db.select().from(teamRooms).where(and(eq(teamRooms.organizationId, organizationId), eq(teamRooms.id, roomId))).get()!
  return c.json(roomJson(updated, user.id, user.username))
})

router.post('/:id/archive', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId, room } = requireRoomPermission(user, c.req.param('id'), 'manage')
  const now = nowIso()
  const db = getDatabase()
  const roomWorkspace = db.select().from(workspaces).where(and(eq(workspaces.organizationId, organizationId), eq(workspaces.id, room.workspaceId))).get()
  const archiveLegacySpace = room.spaceMode === 'dedicated' && roomWorkspace?.kind === 'room'
  db.transaction((tx) => {
    tx.update(teamRooms).set({ status: 'archived', updatedAt: now }).where(and(eq(teamRooms.organizationId, organizationId), eq(teamRooms.id, roomId))).run()
    if (archiveLegacySpace) {
      tx.update(workspaces).set({ status: 'archived', updatedAt: now }).where(and(eq(workspaces.organizationId, organizationId), eq(workspaces.id, room.workspaceId))).run()
    }
    recordEvent(new HubDatabaseAdapter(db, organizationId), user.username, '', 'team.room_archived', 'team_room', roomId, { workspace_id: room.workspaceId, workspace_archived: archiveLegacySpace }, tx)
  })
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.archived', room_id: roomId })
  return c.json({ id: roomId, status: 'archived', workspace_id: room.workspaceId })
})

router.get('/:id/messages', (c) => {
  const user = requireUser(c)
  const { organizationId, roomId, room } = requireRoomPermission(user, c.req.param('id'))
  const number = (key: string) => {
    const value = c.req.query(key)
    if (value === undefined) return undefined
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new HttpError(422, '分页参数无效。')
    return Number(value)
  }
  const limit = number('limit'), before = number('before'), after = number('after')
  if (before !== undefined && after !== undefined || limit !== undefined && (limit < 1 || limit > 200)) throw new HttpError(422, '分页参数无效。')
  const paged = limit !== undefined || before !== undefined || after !== undefined
  const count = limit || 100
  const query = getDatabase().select().from(teamRoomMessages).where(and(
    eq(teamRoomMessages.organizationId, organizationId), eq(teamRoomMessages.roomId, roomId),
    before !== undefined ? lt(teamRoomMessages.sequence, before) : undefined,
    after !== undefined ? gt(teamRoomMessages.sequence, after) : undefined,
  )).orderBy(paged && after === undefined ? desc(teamRoomMessages.sequence) : asc(teamRoomMessages.sequence))
  const rows = paged ? query.limit(count + 1).all() : query.all()
  const more = paged && rows.length > count
  const page = paged ? rows.slice(0, count) : rows
  if (paged && after === undefined) page.reverse()
  return c.json({ items: page.map(row => messageJson(row, room.workspaceId)), ...(paged ? { has_more: more } : {}) })
})

router.get('/:id/memory', (c) => {
  const user = requireUser(c)
  const { room } = requireRoomPermission(user, c.req.param('id'))
  const workspaceId = roomWorkspaceId(room)
  const content = readRoomMemory(workspaceId)
  return c.json({ content, version: memorySha256(content), workspace_id: workspaceId })
})

router.get('/:id/memory-proposals', (c) => {
  const user = requireUser(c)
  const { organizationId, roomId, room } = requireRoomPermission(user, c.req.param('id'))
  const items = getDatabase().select().from(teamRoomMemoryProposals).where(and(
    eq(teamRoomMemoryProposals.organizationId, organizationId), eq(teamRoomMemoryProposals.roomId, roomId), eq(teamRoomMemoryProposals.workspaceId, roomWorkspaceId(room)),
  )).orderBy(desc(teamRoomMemoryProposals.createdAt)).limit(20).all().map(memoryProposalJson)
  return c.json({ items })
})

router.post('/:id/memory-proposals', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId, room } = requireRoomPermission(user, c.req.param('id'), 'manage')
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  const memoryWorkspaceId = roomWorkspaceId(room)
  if (body.expected_workspace_id !== undefined && body.expected_workspace_id !== memoryWorkspaceId) throw new HttpError(409, '群工作空间已变化，请重新读取记忆。')
  const db = getDatabase()
  const baseContent = readRoomMemory(memoryWorkspaceId)
  if (body.expected_content !== undefined && (typeof body.expected_content !== 'string' || body.expected_content !== baseContent)) throw new HttpError(409, '记忆已在别处修改，请重新打开后再保存。')
  const hasManualContent = typeof body.proposed_content === 'string'
  const manuallyProposed = hasManualContent ? String(body.proposed_content).trim() : ''
  const latestMessage = db.select().from(teamRoomMessages).where(and(
    eq(teamRoomMessages.organizationId, organizationId), eq(teamRoomMessages.roomId, roomId),
  )).orderBy(desc(teamRoomMessages.sequence)).get()
  if (!latestMessage && !hasManualContent) throw new HttpError(422, '群聊里还没有消息，无法生成长期记忆候选。')
  const latestApplied = db.select().from(teamRoomMemoryProposals).where(and(
    eq(teamRoomMemoryProposals.organizationId, organizationId), eq(teamRoomMemoryProposals.roomId, roomId), eq(teamRoomMemoryProposals.status, 'applied'), eq(teamRoomMemoryProposals.workspaceId, memoryWorkspaceId),
  )).orderBy(desc(teamRoomMemoryProposals.sourceToSequence)).get()
  const requestedFrom = Number(body.source_from_sequence)
  const sourceFrom = hasManualContent || !latestMessage ? 0 : Number.isInteger(requestedFrom) && requestedFrom > 0
    ? requestedFrom
    : Math.max((latestApplied?.sourceToSequence || 0) + 1, latestMessage.sequence - 79, 1)
  if (latestMessage && sourceFrom > latestMessage.sequence && !hasManualContent) throw new HttpError(422, '上次确认后还没有新的群消息。')
  const sourceMessages = db.select().from(teamRoomMessages).where(and(
    eq(teamRoomMessages.organizationId, organizationId), eq(teamRoomMessages.roomId, roomId),
  )).orderBy(teamRoomMessages.sequence).all().filter((message) => !hasManualContent && latestMessage && message.sequence >= sourceFrom && message.sequence <= latestMessage.sequence && (metadata(message.metadataJson).workspace_id || room.workspaceId) === memoryWorkspaceId)
  if (!hasManualContent && !sourceMessages.length) throw new HttpError(422, '当前空间还没有可整理的群消息。')
  let content: string
  let sourceIds: string[]
  let generationMode: 'manual' | 'extractive' | 'model_summarized' = 'manual'
  let generatorLabel: string | null = null
  let notice: string | null = null
  if (hasManualContent) {
    content = `${manuallyProposed}\n`
    sourceIds = sourceMessages.map((message) => message.id)
  } else {
    const generated = await generateMemoryCandidate({ organizationId, baseContent, messages: sourceMessages })
    content = generated.content
    sourceIds = generated.sourceIds
    generationMode = generated.generationMode
    generatorLabel = generated.generatorLabel
    notice = generated.notice
  }
  if (content.length > MAX_ROOM_MEMORY_CHARS) throw new HttpError(422, '生成后的群长期记忆超过 128 KiB，请缩小消息范围。')
  const now = nowIso()
  if (roomWorkspaceId(room) !== memoryWorkspaceId) throw new HttpError(409, '空间已切换，请在当前空间重新生成记忆。')
  const proposal = {
    id: newId(), organizationId, roomId, workspaceId: memoryWorkspaceId, status: 'draft' as const,
    generationMode,
    generatorLabel,
    sourceFromSequence: sourceFrom, sourceToSequence: hasManualContent ? 0 : latestMessage?.sequence || 0,
    sourceMessageIdsJson: JSON.stringify(sourceIds), baseContent, baseSha256: memorySha256(baseContent), proposedContent: content,
    createdByUserId: user.id, createdBy: user.username, createdAt: now, updatedAt: now,
  }
  db.transaction((tx) => {
    tx.update(teamRoomMemoryProposals).set({ status: 'superseded', updatedAt: now }).where(and(
      eq(teamRoomMemoryProposals.organizationId, organizationId), eq(teamRoomMemoryProposals.roomId, roomId), eq(teamRoomMemoryProposals.status, 'draft'), eq(teamRoomMemoryProposals.workspaceId, memoryWorkspaceId),
    )).run()
    tx.insert(teamRoomMemoryProposals).values(proposal).run()
    recordEvent(new HubDatabaseAdapter(db, organizationId), user.username, '', 'team.room.memory.proposed', 'team_room_memory_proposal', proposal.id, {
      room_id: roomId, workspace_id: memoryWorkspaceId, source_from_sequence: sourceFrom, source_to_sequence: hasManualContent ? 0 : latestMessage?.sequence || 0,
      generation_mode: generationMode, generator_label: generatorLabel,
    }, tx)
  })
  const created = memoryProposalJson(db.select().from(teamRoomMemoryProposals).where(eq(teamRoomMemoryProposals.id, proposal.id)).get()!)
  return c.json(notice ? { ...created, notice } : created, 201)
})

router.patch('/:id/memory-proposals/:proposalId', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId, room } = requireRoomPermission(user, c.req.param('id'), 'manage')
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  const content = typeof body.proposed_content === 'string' ? body.proposed_content : ''
  if (typeof body.proposed_content !== 'string') throw new HttpError(422, '记忆内容格式无效。')
  if (content.length > MAX_ROOM_MEMORY_CHARS) throw new HttpError(422, '群长期记忆不能超过 128 KiB。')
  const db = getDatabase()
  const proposal = db.select().from(teamRoomMemoryProposals).where(and(
    eq(teamRoomMemoryProposals.organizationId, organizationId), eq(teamRoomMemoryProposals.roomId, roomId), eq(teamRoomMemoryProposals.id, c.req.param('proposalId')),
  )).get()
  if (!proposal) throw new HttpError(404, '群长期记忆候选不存在。')
  if (proposal.workspaceId !== roomWorkspaceId(room)) throw new HttpError(409, '该记忆候选属于另一个空间。')
  if (proposal.status !== 'draft') throw new HttpError(409, '只有待确认的候选可以编辑。')
  db.update(teamRoomMemoryProposals).set({ proposedContent: content, generationMode: 'manual', updatedAt: nowIso() }).where(eq(teamRoomMemoryProposals.id, proposal.id)).run()
  return c.json(memoryProposalJson(db.select().from(teamRoomMemoryProposals).where(eq(teamRoomMemoryProposals.id, proposal.id)).get()!))
})

router.post('/:id/memory-proposals/:proposalId/apply', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId, room } = requireRoomPermission(user, c.req.param('id'), 'manage')
  const db = getDatabase()
  const proposal = db.select().from(teamRoomMemoryProposals).where(and(
    eq(teamRoomMemoryProposals.organizationId, organizationId), eq(teamRoomMemoryProposals.roomId, roomId), eq(teamRoomMemoryProposals.id, c.req.param('proposalId')),
  )).get()
  if (!proposal) throw new HttpError(404, '群长期记忆候选不存在。')
  if (proposal.workspaceId !== roomWorkspaceId(room)) throw new HttpError(409, '该候选属于其他空间。')
  if (proposal.status !== 'draft') throw new HttpError(409, '只有待确认的候选可以写入。')
  const currentContent = readRoomMemory(roomWorkspaceId(room))
  if (memorySha256(currentContent) !== proposal.baseSha256) throw new HttpError(409, 'AGENTS.md 已在候选生成后发生变化，请重新生成候选，避免覆盖他人的修改。')
  writeRoomMemory(roomWorkspaceId(room), proposal.proposedContent)
  const now = nowIso()
  try {
    db.transaction((tx) => {
      tx.update(teamRoomMemoryProposals).set({ status: 'applied', reviewedByUserId: user.id, reviewedBy: user.username, reviewedAt: now, appliedAt: now, updatedAt: now }).where(eq(teamRoomMemoryProposals.id, proposal.id)).run()
      tx.update(teamRoomMemoryProposals).set({ status: 'superseded', updatedAt: now }).where(and(
        eq(teamRoomMemoryProposals.organizationId, organizationId), eq(teamRoomMemoryProposals.roomId, roomId), eq(teamRoomMemoryProposals.status, 'draft'), eq(teamRoomMemoryProposals.workspaceId, roomWorkspaceId(room)),
      )).run()
      recordEvent(new HubDatabaseAdapter(db, organizationId), user.username, '', 'team.room.memory.applied', 'team_room_memory_proposal', proposal.id, {
        room_id: roomId, workspace_id: roomWorkspaceId(room), source_from_sequence: proposal.sourceFromSequence, source_to_sequence: proposal.sourceToSequence,
        generation_mode: proposal.generationMode, generator_label: proposal.generatorLabel,
      }, tx)
    })
  } catch (error) {
    // File-first ordering: if the versioned write fails, restore the bytes so
    // AGENTS.md never drifts from what the proposal history claims.
    writeRoomMemory(roomWorkspaceId(room), currentContent)
    throw error
  }
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.memory.updated', room_id: roomId, proposal_id: proposal.id })
  return c.json(memoryProposalJson(db.select().from(teamRoomMemoryProposals).where(eq(teamRoomMemoryProposals.id, proposal.id)).get()!))
})

router.post('/:id/memory-proposals/:proposalId/reject', (c) => {
  const user = requireUser(c)
  const { organizationId, roomId } = requireRoomPermission(user, c.req.param('id'), 'manage')
  const db = getDatabase()
  const proposal = db.select().from(teamRoomMemoryProposals).where(and(
    eq(teamRoomMemoryProposals.organizationId, organizationId), eq(teamRoomMemoryProposals.roomId, roomId), eq(teamRoomMemoryProposals.id, c.req.param('proposalId')),
  )).get()
  if (!proposal) throw new HttpError(404, '群长期记忆候选不存在。')
  if (proposal.status !== 'draft') throw new HttpError(409, '只有待确认的候选可以拒绝。')
  const now = nowIso()
  db.update(teamRoomMemoryProposals).set({ status: 'rejected', reviewedByUserId: user.id, reviewedBy: user.username, reviewedAt: now, updatedAt: now }).where(eq(teamRoomMemoryProposals.id, proposal.id)).run()
  recordEvent(new HubDatabaseAdapter(db, organizationId), user.username, '', 'team.room.memory.rejected', 'team_room_memory_proposal', proposal.id, { room_id: roomId })
  return c.json(memoryProposalJson(db.select().from(teamRoomMemoryProposals).where(eq(teamRoomMemoryProposals.id, proposal.id)).get()!))
})

/** Rolling back is itself a reviewable proposal, so history stays append-only. */
router.post('/:id/memory-proposals/:proposalId/rollback', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId, room } = requireRoomPermission(user, c.req.param('id'), 'manage')
  const db = getDatabase()
  const target = db.select().from(teamRoomMemoryProposals).where(and(
    eq(teamRoomMemoryProposals.organizationId, organizationId), eq(teamRoomMemoryProposals.roomId, roomId), eq(teamRoomMemoryProposals.id, c.req.param('proposalId')),
  )).get()
  if (!target) throw new HttpError(404, '要回滚到的记忆版本不存在。')
  if (target.workspaceId !== roomWorkspaceId(room)) throw new HttpError(409, '该记忆版本属于另一个空间。')
  if (target.status !== 'applied') throw new HttpError(422, '只能回滚到已写入的历史版本。')
  const baseContent = readRoomMemory(roomWorkspaceId(room))
  if (memorySha256(baseContent) === memorySha256(target.proposedContent)) throw new HttpError(422, '该版本内容与当前群记忆一致，无需回滚。')
  const now = nowIso()
  const proposal = {
    id: newId(), organizationId, roomId, workspaceId: roomWorkspaceId(room), status: 'draft' as const,
    generationMode: 'rollback' as const, generatorLabel: null, sourceProposalId: target.id,
    sourceFromSequence: target.sourceFromSequence, sourceToSequence: target.sourceToSequence, sourceMessageIdsJson: '[]',
    baseContent, baseSha256: memorySha256(baseContent), proposedContent: target.proposedContent,
    createdByUserId: user.id, createdBy: user.username, createdAt: now, updatedAt: now,
  }
  db.transaction((tx) => {
    tx.update(teamRoomMemoryProposals).set({ status: 'superseded', updatedAt: now }).where(and(
      eq(teamRoomMemoryProposals.organizationId, organizationId), eq(teamRoomMemoryProposals.roomId, roomId), eq(teamRoomMemoryProposals.status, 'draft'), eq(teamRoomMemoryProposals.workspaceId, roomWorkspaceId(room)),
    )).run()
    tx.insert(teamRoomMemoryProposals).values(proposal).run()
    recordEvent(new HubDatabaseAdapter(db, organizationId), user.username, '', 'team.room.memory.rollback_proposed', 'team_room_memory_proposal', proposal.id, {
      room_id: roomId, workspace_id: roomWorkspaceId(room), source_proposal_id: target.id, source_applied_at: target.appliedAt,
    }, tx)
  })
  return c.json(memoryProposalJson(db.select().from(teamRoomMemoryProposals).where(eq(teamRoomMemoryProposals.id, proposal.id)).get()!), 201)
})

// A group has one timeline. Work selection belongs to the work panel only.
router.get('/:id/work-activity', (c) => {
  const user = requireUser(c)
  const { organizationId, roomId } = requireRoomPermission(user, c.req.param('id'))
  const adapter = new HubDatabaseAdapter(getDatabase(), organizationId)
  const items = linkedWorkItems(organizationId, roomId, user.username, true).flatMap(work => {
    if (!work) return []
    try { requireRunPermission(user, work.process_run_id) } catch { return [] }
    const workTasks = adapter.queryTasks({ runId: work.process_run_id })
    const task = workTasks.find(task => task.id === work.active_task_id) || workTasks.sort((a,b) => (b.updated_at || b.created_at || '').localeCompare(a.updated_at || a.created_at || '') || b.id.localeCompare(a.id))[0]
    if (!task) return []
    return [{ work_item_id: work.id, work_title: work.title, workspace_id: work.workspace_id, task_ids: workTasks.map(task => task.id), task: { id: task.id, status: task.status, to_agent: task.to_agent, to_user: task.to_user, updated_at: task.updated_at || task.created_at, failure_message: task.failure_message } }]
  })
  return c.json({ items })
})

router.get('/:id/agent-jobs', (c) => {
  const user = requireUser(c)
  const { organizationId, roomId } = requireRoomPermission(user, c.req.param('id'))
  const db = getDatabase()
  // Background badges need active identities, not historical tool transcripts.
  const activeOnly = c.req.query('active_only') === '1'
  const { progressJson: _progress, ...summaryColumns } = getTableColumns(teamRoomAgentJobs)
  const jobs = db.select({ job: activeOnly ? summaryColumns : getTableColumns(teamRoomAgentJobs), agentName: agents.name })
    .from(teamRoomAgentJobs).leftJoin(agents, and(eq(agents.organizationId, organizationId), eq(agents.id, teamRoomAgentJobs.agentId)))
    .where(and(eq(teamRoomAgentJobs.organizationId, organizationId), eq(teamRoomAgentJobs.roomId, roomId),
      activeOnly ? inArray(teamRoomAgentJobs.status, ['queued', 'retry_wait', 'running', 'cancel_requested']) : undefined)).all()
  // Fetch durable timelines once for the room, rather than once per job.
  const history = new Map<string, Array<typeof runtimeMessages.$inferSelect>>()
  if (!activeOnly && jobs.length) {
    const rows = db.select().from(runtimeMessages).where(and(
      eq(runtimeMessages.organizationId, organizationId),
      inArray(runtimeMessages.runId, db.select({ id: teamRoomAgentJobs.runId }).from(teamRoomAgentJobs).where(and(
        eq(teamRoomAgentJobs.organizationId, organizationId), eq(teamRoomAgentJobs.roomId, roomId)))),
      inArray(runtimeMessages.role, ['assistant', 'reasoning', 'toolCall', 'toolResult']),
    )).orderBy(asc(runtimeMessages.id)).all()
    for (const row of rows) { const list = history.get(row.runId) || []; list.push(row); history.set(row.runId, list) }
  }
  const sources = new Map((getRawDatabase().prepare(`SELECT job_id,source_message_id FROM room_followups
    WHERE organization_id=? AND job_id IN (SELECT id FROM team_room_agent_jobs WHERE organization_id=? AND room_id=?)`)
    .all(organizationId, organizationId, roomId) as Array<{ job_id: string; source_message_id: string }>).map(row => [row.job_id, row.source_message_id]))
  const items = jobs.map(({ job, agentName }) => {
    const storedProgress = activeOnly ? {} : metadata((job as typeof teamRoomAgentJobs.$inferSelect).progressJson)
    const durableEvents = activeOnly ? [] : durableJobProgressEvents(history.get(job.runId || '') || [])
    return {
      id: job.id, room_id: job.roomId, message_id: sources.get(job.id) || job.messageId, agent_id: job.agentId, agent_name: agentName || '智能体', status: job.status, work_delegation_id: job.workDelegationId, task_id: job.taskId,
      chain_id: job.chainId || null, hop: job.hop ?? 0, schedule_notification: scheduleNotification(job.chainId), initiated_by: /^(followup|schedule):/.test(job.chainId || '') || (job.hop ?? 0) > 0 ? 'agent' : 'human',
      error: job.error, run_id: job.runId, progress: durableEvents.length ? { ...storedProgress, events: durableEvents } : storedProgress, attempt: job.attempt, max_attempts: job.maxAttempts,
      next_attempt_at: job.nextAttemptAt, last_heartbeat_at: job.lastHeartbeatAt,
      created_at: job.createdAt, started_at: job.startedAt, completed_at: job.completedAt,
    }
  })
  if (activeOnly) return c.json({ items })
  const revision = createHash('sha256').update(JSON.stringify(items)).digest('hex')
  return c.json(c.req.query('revision') === revision ? { items: [], revision, unchanged: true } : { items, revision })
})

router.post('/:id/agent-jobs/:jobId/retry', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId, role } = requireRoomPermission(user, c.req.param('id'))
  const db = getDatabase()
  const job = db.select().from(teamRoomAgentJobs).where(and(
    eq(teamRoomAgentJobs.organizationId, organizationId), eq(teamRoomAgentJobs.roomId, roomId), eq(teamRoomAgentJobs.id, c.req.param('jobId')),
  )).get()
  if (!job) throw new HttpError(404, '群智能体任务不存在。')
  if (job.requestedByUserId !== user.id && role !== 'owner' && role !== 'admin') throw new HttpError(403, '只有任务发起人或群管理员可以重试。')
  if (job.status !== 'failed' && job.status !== 'interrupted' && job.status !== 'cancelled') throw new HttpError(409, '只有失败、中断或已停止的任务可以重试。')
  if (job.chainId?.startsWith('schedule:')) throw new HttpError(409,'定时执行不自动重放，请核对本次结果后，在会话里重新安排。')
  if (followupForJob(job.id)) throw new HttpError(409, '这是一次性跟进，请先核对原执行结果，再在群里重新安排检查。')
  const previousRun=job.runId?db.select().from(runtimeRuns).where(and(eq(runtimeRuns.organizationId,organizationId),eq(runtimeRuns.id,job.runId))).get():undefined
  const previousDelivery=job.runId?new ExecutionNodeService().live(job.runId):undefined
  if(previousRun&&['running','cancel_requested','cancel_failed'].includes(previousRun.state)||previousDelivery&&['queued','claimed','cancel_requested'].includes(previousDelivery.state))throw new HttpError(409,'上一次执行尚未确认结束，请先停止或等待连接回收。')
  const queuedAt = nowIso()
  const changed = db.update(teamRoomAgentJobs).set({
    status: 'queued', error: null, startedAt: null, completedAt: null, nextAttemptAt: queuedAt,
    leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null,
    maxAttempts: Math.max(job.maxAttempts, job.attempt + 1),
    progressJson: JSON.stringify({ phase: 'queued', retry_requested_by: user.username, previous_run_id:job.runId }),
  }).where(and(eq(teamRoomAgentJobs.id, job.id), eq(teamRoomAgentJobs.status, job.status))).run()
  if (!changed.changes) throw new HttpError(409, '任务状态已经变化，请刷新后重试。')
  recordEvent(new HubDatabaseAdapter(db, organizationId), user.username, '', 'team.room.agent_job.retry_requested', 'team_room_agent_job', job.id, {
    room_id: roomId, agent_id: job.agentId, previous_status: job.status, attempt: job.attempt + 1,
  })
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.agent_job', room_id: roomId, job_id: job.id })
  return c.json({ id: job.id, status: 'queued', attempt: job.attempt, next_attempt_at: queuedAt }, 202)
})

router.post('/:id/agent-jobs/:jobId/cancel', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId, role } = requireRoomPermission(user, c.req.param('id'))
  const db = getDatabase()
  const job = db.select().from(teamRoomAgentJobs).where(and(
    eq(teamRoomAgentJobs.organizationId, organizationId), eq(teamRoomAgentJobs.roomId, roomId), eq(teamRoomAgentJobs.id, c.req.param('jobId')),
  )).get()
  if (!job) throw new HttpError(404, '群智能体任务不存在。')
  if (job.requestedByUserId !== user.id && role !== 'owner' && role !== 'admin') throw new HttpError(403, '只有任务发起人或群管理员可以停止。')
  if (job.status === 'cancelled') return c.json({ id: job.id, status: 'cancelled' })
  if (!['queued', 'retry_wait', 'running', 'cancel_requested'].includes(job.status)) throw new HttpError(409, '当前任务已经结束，无法停止。')

  const at = nowIso()
  const previousProgress = metadata(job.progressJson)
  let current = job
  if (job.status === 'queued' || job.status === 'retry_wait') {
    const changed = db.update(teamRoomAgentJobs).set({
      status: 'cancelled', error: null, completedAt: at, nextAttemptAt: null,
      leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null,
      progressJson: JSON.stringify({ ...previousProgress, phase: 'cancelled', cancelled_by: user.username }),
    }).where(and(eq(teamRoomAgentJobs.id, job.id), eq(teamRoomAgentJobs.status, job.status))).run()
    if (changed.changes) {
      recordEvent(new HubDatabaseAdapter(db, organizationId), user.username, '', 'team.room.agent_job.cancelled', 'team_room_agent_job', job.id, { room_id: roomId, agent_id: job.agentId, runtime_run_id: null })
      await wsHub.broadcastGlobal(organizationId, { type: 'team.room.agent_job', room_id: roomId, job_id: job.id })
      return c.json({ id: job.id, status: 'cancelled' })
    }
    current = db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id, job.id)).get()!
    if (current.status === 'cancelled') return c.json({ id: job.id, status: 'cancelled' })
    if (current.status !== 'running' && current.status !== 'cancel_requested') throw new HttpError(409, '任务状态已经变化，请刷新后重试。')
  }

  if (current.status === 'running') {
    const changed = db.update(teamRoomAgentJobs).set({
      status: 'cancel_requested',
      progressJson: JSON.stringify({ ...metadata(current.progressJson), phase: 'cancel_requested', cancelled_by: user.username }),
    }).where(and(eq(teamRoomAgentJobs.id, job.id), eq(teamRoomAgentJobs.status, 'running'))).run()
    if (!changed.changes) throw new HttpError(409, '任务状态已经变化，请刷新后重试。')
    await wsHub.broadcastGlobal(organizationId, { type: 'team.room.agent_job', room_id: roomId, job_id: job.id })
    current = db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id, job.id)).get()!
  }

  if (!current.runId) return c.json({ id: job.id, status: 'cancel_requested' }, 202)
  let finalStatus: 'completed' | 'cancelled'
  try {
    await runtimeLifecycle.cancelRuntimeRun(current.runId, 'cancelled_by_user', { finalizeIfNotStarted: true, actorUser: user.username, source: 'room' })
    const runtime = db.select().from(runtimeRuns).where(and(eq(runtimeRuns.organizationId, organizationId), eq(runtimeRuns.id, current.runId))).get()
    if (runtime?.state !== 'completed' && runtime?.state !== 'cancelled') throw new Error('Runtime cancellation did not reach a terminal state')
    finalStatus = runtime.state
  } catch {
    const runtime = db.select().from(runtimeRuns).where(and(eq(runtimeRuns.organizationId, organizationId), eq(runtimeRuns.id, current.runId))).get()
    if (runtime?.state === 'completed' || runtime?.state === 'cancelled') finalStatus = runtime.state
    else if (runtime?.state === 'failed' || runtime?.state === 'dead_letter') {
      db.update(teamRoomAgentJobs).set({
        status: 'failed', error: '智能体执行已结束，无法再停止。', completedAt: runtime.endedAt || at,
        leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null,
        progressJson: JSON.stringify({ ...metadata(current.progressJson), phase: 'failed' }),
      }).where(and(eq(teamRoomAgentJobs.id, job.id), eq(teamRoomAgentJobs.status, 'cancel_requested'))).run()
      await wsHub.broadcastGlobal(organizationId, { type: 'team.room.agent_job', room_id: roomId, job_id: job.id })
      throw new HttpError(409, '智能体执行已经结束，无法再停止。')
    } else {
      db.update(teamRoomAgentJobs).set({
        status: 'running', error: '停止失败，智能体可能仍在执行，请重试。',
        progressJson: JSON.stringify({ ...metadata(current.progressJson), phase: 'running', cancel_failed: true }),
      }).where(and(eq(teamRoomAgentJobs.id, job.id), eq(teamRoomAgentJobs.status, 'cancel_requested'))).run()
      await wsHub.broadcastGlobal(organizationId, { type: 'team.room.agent_job', room_id: roomId, job_id: job.id })
      throw new HttpError(409, '停止请求没有成功，请重试。')
    }
  }

  const changed = db.update(teamRoomAgentJobs).set({
    status: finalStatus, error: null, completedAt: at, leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null,
    progressJson: JSON.stringify({ ...metadata(current.progressJson), phase: finalStatus, cancelled_by: user.username }),
  }).where(and(eq(teamRoomAgentJobs.id, job.id), inArray(teamRoomAgentJobs.status, ['running', 'cancel_requested']))).run()
  if (!changed.changes) {
    const latest = db.select({ status: teamRoomAgentJobs.status }).from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id, job.id)).get()
    if (latest?.status !== 'completed' && latest?.status !== 'cancelled') throw new HttpError(409, '任务状态已经变化，请刷新后重试。')
    finalStatus = latest.status
  }
  recordEvent(new HubDatabaseAdapter(db, organizationId), user.username, '', finalStatus === 'cancelled' ? 'team.room.agent_job.cancelled' : 'team.room.agent_job.completed', 'team_room_agent_job', job.id, { room_id: roomId, agent_id: job.agentId, runtime_run_id: current.runId })
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.agent_job', room_id: roomId, job_id: job.id })
  return c.json({ id: job.id, status: finalStatus })
})

// A room Agent runs headless: nobody keeps the submit stream open in a browser,
// so a tool approval would otherwise wait out its full timeout invisibly. These
// endpoints surface the pending requests of running room jobs to room members.
async function runningJobApprovals(organizationId: string, roomId: string) {
  const db = getDatabase()
  const approvals = getApprovalService()
  const items: Array<{ job: typeof teamRoomAgentJobs.$inferSelect; request: Awaited<ReturnType<typeof approvals.getPendingRequests>>[number] }> = []
  for (const job of db.select().from(teamRoomAgentJobs).where(and(
    eq(teamRoomAgentJobs.organizationId, organizationId), eq(teamRoomAgentJobs.roomId, roomId), eq(teamRoomAgentJobs.status, 'running'),
  )).all()) {
    if (!job.sessionId) continue
    for (const request of await approvals.getPendingRequests(job.sessionId)) items.push({ job, request })
  }
  return items
}

router.get('/:id/approvals', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId } = requireRoomPermission(user, c.req.param('id'))
  const db = getDatabase()
  const items = await runningJobApprovals(organizationId, roomId)
  return c.json({ items: items.map(({ job, request }) => {
    const agent = db.select().from(agents).where(and(eq(agents.organizationId, organizationId), eq(agents.id, job.agentId))).get()
    return {
      id: request.id, job_id: job.id, agent_id: job.agentId, agent_name: agent?.name || '智能体', session_id: request.sessionId,
      action_digest: request.actionDigest,
      tool_name: request.toolName, tool_input: request.toolInput, severity: request.severity, summary: request.summary,
      created_at: request.createdAt, timeout_ms: request.timeoutMs,
    }
  }) })
})

router.post('/:id/approvals/:approvalId', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId } = requireRoomPermission(user, c.req.param('id'))
  const body = await c.req.json<{ decision?: string; reason?: string }>().catch(() => ({} as { decision?: string; reason?: string }))
  if (body.decision !== 'approved' && body.decision !== 'rejected') throw new HttpError(422, '审批操作无效。')
  const approvals = getApprovalService()
  const target = (await runningJobApprovals(organizationId, roomId)).find(({ request }) => request.id === c.req.param('approvalId'))
  if (!target) throw new HttpError(404, '审批请求不存在或已结束，本次点击未生效。')
  if (body.decision === 'approved') await approvals.approve(target.request.id, String(user.id))
  else await approvals.reject(target.request.id, String(body.reason || ''), String(user.id))
  recordEvent(new HubDatabaseAdapter(getDatabase(), organizationId), user.username, '', 'runtime.tool_approval_decided', 'team_room', roomId, {
    approval_id: target.request.id, action_digest: target.request.actionDigest, decision: body.decision, decided_by: String(user.id), agent_id: target.job.agentId, tool_name: target.request.toolName,
  })
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.approval', room_id: roomId, approval_id: target.request.id })
  return c.json({ approval_id: target.request.id, decision: body.decision })
})

router.get('/:id/assistant-delegations', c => c.json({ items: new WorkAssistantService().teamLinks(requireUser(c), c.req.param('id')) }))

router.post('/:id/messages', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId, room } = requireRoomPermission(user, c.req.param('id'))
  const messageWorkspaceId = roomWorkspaceId(room)
  type MessageBody = { message?: string; thread_key?: string; reply_to_message_id?: string; work_delegation_id?: string }
  const contentType = c.req.header('content-type') || ''
  let body: MessageBody
  let uploadedFiles: File[] = []
  if (contentType.includes('multipart/form-data')) {
    const form = await c.req.formData()
    body = { message: String(form.get('message') || ''), thread_key: String(form.get('thread_key') || 'general'), reply_to_message_id: String(form.get('reply_to_message_id') || '') || undefined, work_delegation_id: String(form.get('work_delegation_id') || '') }
    uploadedFiles = form.getAll('files').filter((entry): entry is File => entry instanceof File)
  } else body = await c.req.json<MessageBody>().catch(() => ({} as MessageBody))
  const workDelegationId = String(body.work_delegation_id || '').trim() || null
  if (workDelegationId) new WorkAssistantService().teamJob(organizationId, roomId, workDelegationId, user.id)
  const text = String(body.message || '').trim()
  if (!text && !uploadedFiles.length) throw new HttpError(422, '消息或附件不能为空。')
  const db = getDatabase()
  const replyToMessageId = body.reply_to_message_id ? String(body.reply_to_message_id).trim() || null : null
  if (replyToMessageId) {
    const parent = db.select().from(teamRoomMessages).where(and(
      eq(teamRoomMessages.organizationId, organizationId), eq(teamRoomMessages.roomId, roomId), eq(teamRoomMessages.id, replyToMessageId),
    )).get()
    if (!parent) throw new HttpError(422, '回复的消息不存在。')
  }
  const now = nowIso()
  const members = db.select().from(teamRoomMembers).where(and(eq(teamRoomMembers.organizationId, organizationId), eq(teamRoomMembers.roomId, roomId), eq(teamRoomMembers.status, 'active'))).all()
  const humanIds = room.spaceMode === 'dedicated'
    ? db.select().from(workspaceMembers).where(and(eq(workspaceMembers.organizationId, organizationId), eq(workspaceMembers.workspaceId, room.workspaceId), eq(workspaceMembers.status, 'active'))).all().map((member) => member.userId)
    : members.filter((member) => member.subjectType === 'user').map((member) => Number(member.subjectId))
  const mentionedUsers = humanIds.flatMap((memberUserId) => {
    const person = db.select().from(users).where(eq(users.id, memberUserId)).get()
    return person && person.id !== user.id && hasMention(text, person.username) ? [person] : []
  })
  const mentionedAgents = members.filter((member) => member.subjectType === 'agent').flatMap((member) => {
    const agent = db.select().from(agents).where(and(eq(agents.id, member.subjectId), eq(agents.organizationId, organizationId))).get()
    return agent && hasMention(text, agent.name) ? [agent.id] : []
  })
  if (room.conversationKind === 'agent_team') {
    if (user.id !== room.createdByUserId) throw new HttpError(403, '仅团队拥有者可以向智能体团队下达任务。')
    if (!mentionedAgents.length) {
      if (!room.stewardAgentId || !db.select().from(agents).where(and(eq(agents.organizationId, organizationId), eq(agents.id, room.stewardAgentId))).get() || !members.some((member) => member.subjectType === 'agent' && member.subjectId === room.stewardAgentId)) throw new HttpError(409, '团队管家不可用，请先调整团队配置。')
      mentionedAgents.push(room.stewardAgentId)
    }
  }
  let created!: typeof teamRoomMessages.$inferSelect
  const messageId = newId()
  const attachments: Array<{ name: string; path: string; size: number; type: string }> = []
  if (uploadedFiles.length > 10) throw new HttpError(413, '单条消息最多上传 10 个附件。')
  for (const file of uploadedFiles) {
    if (file.size > 20 * 1024 * 1024) throw new HttpError(413, `附件 ${file.name} 超过 20MB。`)
    const requestedName = basename(file.name || 'attachment.bin')
    const name = !requestedName || requestedName === '.' || requestedName === '..' ? 'attachment.bin' : requestedName
    const directory = resolveWorkspacePath(roomSharedDir(messageWorkspaceId), `attachments/${roomId}/${messageId}`)
    mkdirSync(directory, { recursive: true })
    const data = Buffer.from(await file.arrayBuffer())
    const target = availableRoomFilePath(directory, name)
    writeFileSync(target, data, { flag: 'wx' })
    attachments.push({ name: basename(target), path: relative(workspaceDir(messageWorkspaceId), target).replace(/\\/g, '/'), size: data.length, type: file.type || 'application/octet-stream' })
  }
  if (roomWorkspaceId(room) !== messageWorkspaceId) throw new HttpError(409, '空间已切换，请重新发送。')
  db.transaction((tx) => {
    const current = tx.select({ value: max(teamRoomMessages.sequence) }).from(teamRoomMessages).where(and(
      eq(teamRoomMessages.organizationId, organizationId), eq(teamRoomMessages.roomId, roomId),
    )).get()?.value || 0
    const values = { id: messageId, organizationId, roomId, sequence: current + 1, senderType: 'human' as const, senderId: user.username, body: text, threadKey: String(body.thread_key || 'general'), replyToMessageId, pinnedAt: null, pinnedByUserId: null, metadataJson: JSON.stringify({ workspace_id: messageWorkspaceId, mentioned_user_ids: mentionedUsers.map((person) => person.publicId), mentioned_agent_ids: mentionedAgents, attachments, ...(workDelegationId ? { work_delegation_id: workDelegationId } : {}) }), createdAt: now }
    tx.insert(teamRoomMessages).values(values).run()
    for (const agentId of mentionedAgents) tx.insert(teamRoomAgentJobs).values({ id: newId(), organizationId, roomId, workspaceId: messageWorkspaceId, messageId: values.id, agentId, workDelegationId, requestedByUserId: user.id, chainId: values.id, hop: 0, status: 'queued', createdAt: now }).run()
    for (const person of mentionedUsers) tx.insert(notifications).values({ id: newId(), organizationId, userId: person.id, kind: 'room_mention', title: `${user.username} 在群聊中提及你`, body: text.slice(0, 200), sourceType: 'room', sourceId: roomId, metadataJson: JSON.stringify({ room_id: roomId, message_id: values.id }), createdAt: now }).run()
    tx.update(teamRooms).set({ updatedAt: now }).where(and(eq(teamRooms.organizationId, organizationId), eq(teamRooms.id, roomId))).run()
    created = values
  })
  try {
    maybeNotifyMemoryThreshold(db, organizationId, roomId, room.name, created.sequence)
  } catch { /* a consolidation reminder must never block message delivery */ }
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.message', room_id: roomId, message_id: created.id, sequence: created.sequence })
  return c.json(messageJson(created), 201)
})

router.post('/:id/messages/read', (c) => {
  const user = requireUser(c)
  const { organizationId, roomId } = requireRoomPermission(user, c.req.param('id'))
  const db = getDatabase()
  const sequence = db.select({ value: max(teamRoomMessages.sequence) }).from(teamRoomMessages).where(and(eq(teamRoomMessages.organizationId, organizationId), eq(teamRoomMessages.roomId, roomId))).get()?.value || 0
  const existing = db.select().from(teamRoomReadCursors).where(and(eq(teamRoomReadCursors.organizationId, organizationId), eq(teamRoomReadCursors.roomId, roomId), eq(teamRoomReadCursors.userId, user.id))).get()
  const now = nowIso()
  if (existing) db.update(teamRoomReadCursors).set({ lastReadSequence: sequence, updatedAt: now }).where(eq(teamRoomReadCursors.id, existing.id)).run()
  else db.insert(teamRoomReadCursors).values({ id: newId(), organizationId, roomId, userId: user.id, lastReadSequence: sequence, updatedAt: now }).run()
  db.update(notifications).set({ readAt: now }).where(and(
    eq(notifications.organizationId, organizationId), eq(notifications.userId, user.id),
    eq(notifications.sourceType, 'room'), eq(notifications.sourceId, roomId),
    inArray(notifications.kind, ['room_mention', 'room_announce']), isNull(notifications.readAt),
  )).run()
  return c.json({ ok: true, last_read_sequence: sequence })
})

const MAX_PINNED_MESSAGES = 5

router.post('/:id/messages/:messageId/pin', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId } = requireRoomPermission(user, c.req.param('id'), 'manage')
  const db = getDatabase()
  const message = db.select().from(teamRoomMessages).where(and(
    eq(teamRoomMessages.organizationId, organizationId), eq(teamRoomMessages.roomId, roomId), eq(teamRoomMessages.id, c.req.param('messageId')),
  )).get()
  if (!message) throw new HttpError(404, '消息不存在。')
  if (message.pinnedAt) return c.json(messageJson(message))
  const pinnedCount = db.select().from(teamRoomMessages).where(and(
    eq(teamRoomMessages.organizationId, organizationId), eq(teamRoomMessages.roomId, roomId),
  )).all().filter((row) => row.pinnedAt).length
  if (pinnedCount >= MAX_PINNED_MESSAGES) throw new HttpError(422, `置顶消息最多 ${MAX_PINNED_MESSAGES} 条，请先取消一条。`)
  const now = nowIso()
  db.transaction((tx) => {
    tx.update(teamRoomMessages).set({ pinnedAt: now, pinnedByUserId: user.id }).where(eq(teamRoomMessages.id, message.id)).run()
    tx.update(teamRooms).set({ updatedAt: now }).where(and(eq(teamRooms.organizationId, organizationId), eq(teamRooms.id, roomId))).run()
    recordEvent(new HubDatabaseAdapter(db, organizationId), user.username, '', 'team.room.message_pinned', 'team_room_message', message.id, { room_id: roomId }, tx)
  })
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.updated', room_id: roomId })
  return c.json(messageJson(db.select().from(teamRoomMessages).where(eq(teamRoomMessages.id, message.id)).get()!))
})

router.post('/:id/messages/:messageId/unpin', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId } = requireRoomPermission(user, c.req.param('id'), 'manage')
  const db = getDatabase()
  const message = db.select().from(teamRoomMessages).where(and(
    eq(teamRoomMessages.organizationId, organizationId), eq(teamRoomMessages.roomId, roomId), eq(teamRoomMessages.id, c.req.param('messageId')),
  )).get()
  if (!message) throw new HttpError(404, '消息不存在。')
  if (!message.pinnedAt) return c.json(messageJson(message))
  const now = nowIso()
  db.transaction((tx) => {
    tx.update(teamRoomMessages).set({ pinnedAt: null, pinnedByUserId: null }).where(eq(teamRoomMessages.id, message.id)).run()
    tx.update(teamRooms).set({ updatedAt: now }).where(and(eq(teamRooms.organizationId, organizationId), eq(teamRooms.id, roomId))).run()
    recordEvent(new HubDatabaseAdapter(db, organizationId), user.username, '', 'team.room.message_unpinned', 'team_room_message', message.id, { room_id: roomId }, tx)
  })
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.updated', room_id: roomId })
  return c.json(messageJson(db.select().from(teamRoomMessages).where(eq(teamRoomMessages.id, message.id)).get()!))
})

const MAX_ANNOUNCEMENT_CHARS = 2000

router.patch('/:id/announcement', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId, room } = requireRoomPermission(user, c.req.param('id'), 'manage')
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  const text = typeof body.announcement === 'string' ? body.announcement.trim() : ''
  if (text.length > MAX_ANNOUNCEMENT_CHARS) throw new HttpError(413, `群公告不能超过 ${MAX_ANNOUNCEMENT_CHARS} 字。`)
  const db = getDatabase()
  const now = nowIso()
  if (!text) {
    db.transaction((tx) => {
      tx.update(teamRooms).set({ announcement: null, announcedByUserId: null, announcedAt: null, updatedAt: now }).where(and(
        eq(teamRooms.organizationId, organizationId), eq(teamRooms.id, roomId),
      )).run()
      recordEvent(new HubDatabaseAdapter(db, organizationId), user.username, '', 'team.room.announcement_cleared', 'team_room', roomId, { room_id: roomId }, tx)
    })
    await wsHub.broadcastGlobal(organizationId, { type: 'team.room.updated', room_id: roomId })
    return c.json(roomJson(db.select().from(teamRooms).where(and(eq(teamRooms.organizationId, organizationId), eq(teamRooms.id, roomId))).get()!, user.id, user.username))
  }
  // Only the first publish pings every member; later edits stay in the stream
  // as a system message so routine edits cannot spam the whole team.
  const firstPublish = !room.announcement
  const memberUserIds = room.spaceMode === 'dedicated'
    ? db.select().from(workspaceMembers).where(and(eq(workspaceMembers.organizationId, organizationId), eq(workspaceMembers.workspaceId, room.workspaceId), eq(workspaceMembers.status, 'active'))).all().map((member) => member.userId)
    : db.select().from(teamRoomMembers).where(and(
      eq(teamRoomMembers.organizationId, organizationId), eq(teamRoomMembers.roomId, roomId), eq(teamRoomMembers.status, 'active'),
    )).all().filter((member) => member.subjectType === 'user').map((member) => Number(member.subjectId))
  db.transaction((tx) => {
    tx.update(teamRooms).set({ announcement: text, announcedByUserId: user.id, announcedAt: now, updatedAt: now }).where(and(
      eq(teamRooms.organizationId, organizationId), eq(teamRooms.id, roomId),
    )).run()
    const current = tx.select({ value: max(teamRoomMessages.sequence) }).from(teamRoomMessages).where(and(
      eq(teamRoomMessages.organizationId, organizationId), eq(teamRoomMessages.roomId, roomId),
    )).get()?.value || 0
    tx.insert(teamRoomMessages).values({
      id: newId(), organizationId, roomId, sequence: current + 1, senderType: 'system', senderId: user.username,
      body: `${user.username} 更新了群公告`, threadKey: 'general', replyToMessageId: null,
      metadataJson: JSON.stringify({ event: 'announcement_updated', announcement: text.slice(0, 500) }), createdAt: now,
    }).run()
    recordEvent(new HubDatabaseAdapter(db, organizationId), user.username, '', 'team.room.announcement_updated', 'team_room', roomId, {
      room_id: roomId, first_publish: firstPublish,
    }, tx)
    if (firstPublish) {
      for (const memberUserId of memberUserIds.filter((id) => id !== user.id)) {
        tx.insert(notifications).values({
          id: newId(), organizationId, userId: memberUserId, kind: 'room_announce',
          title: `「${room.name}」发布了群公告`, body: text.slice(0, 200),
          sourceType: 'room', sourceId: roomId, metadataJson: JSON.stringify({ room_id: roomId }), createdAt: now,
        }).run()
      }
    }
  })
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.updated', room_id: roomId })
  return c.json(roomJson(db.select().from(teamRooms).where(and(eq(teamRooms.organizationId, organizationId), eq(teamRooms.id, roomId))).get()!, user.id, user.username))
})

/** Manual "转传话" entry (room members) and the suggestion-card confirm path.
 * Chain context is derived here — clients never send hop/chain fields. */
router.post('/:id/relay', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId } = requireRoomPermission(user, c.req.param('id'))
  const body = await c.req.json<{ to_agent?: string; intent?: string; content?: string; source_message_id?: string }>().catch(() => ({} as Record<string, string>))
  const intent = body.intent === 'result' || body.intent === 'fyi' ? body.intent : body.intent === 'request' ? 'request' : null
  if (!intent) throw new HttpError(422, '传话类型必须是 request、result 或 fyi。')
  const toAgent = String(body.to_agent || '').trim()
  const sourceMessageId = String(body.source_message_id || '').trim()
  if (!toAgent || !sourceMessageId) throw new HttpError(422, '目标智能体与来源消息不能为空。')
  const result = await relayToAgent({
    organizationId, roomId, fromAgentId: null, requesterUserId: user.id,
    toAgentRef: toAgent, intent, content: String(body.content || ''), sourceMessageId,
  })
  if (!result.ok) throw new HttpError(result.status as 404, result.error)
  return c.json(result, result.alreadyRelayed ? 200 : 201)
})

router.get('/:id/members', (c) => {
  const user = requireUser(c)
  const { organizationId, roomId, room } = requireRoomPermission(user, c.req.param('id'))
  const db = getDatabase()
  const items: Array<Record<string, unknown>> = []
  if (room.spaceMode === 'dedicated') {
    for (const member of db.select().from(workspaceMembers).where(and(
      eq(workspaceMembers.organizationId, organizationId), eq(workspaceMembers.workspaceId, room.workspaceId), eq(workspaceMembers.status, 'active'),
    )).all()) {
      const person = db.select().from(users).where(eq(users.id, member.userId)).get()
      if (person) items.push({ id: member.id, room_id: roomId, subject_type: 'user', subject_id: String(person.id), role: member.role === 'owner' ? 'owner' : member.role === 'manager' ? 'admin' : 'member', status: member.status, user: { user_id: person.publicId, numeric_user_id: person.id, username: person.username, role: person.role, status: person.status, avatar_data_url: person.avatarDataUrl } })
    }
  }
  for (const member of db.select().from(teamRoomMembers).where(and(eq(teamRoomMembers.organizationId, organizationId), eq(teamRoomMembers.roomId, roomId), eq(teamRoomMembers.status, 'active'))).all()) {
    if (member.subjectType === 'agent') {
      const agent = db.select().from(agents).where(and(eq(agents.organizationId, organizationId), eq(agents.id, member.subjectId))).get()
      if (agent) {
        const nodes = new ExecutionNodeService()
        const target = nodes.availability(organizationId, roomId, agent.id, user.id)
        const security = readRuntimeSecurityConfig()
        const binding = getRawDatabase().prepare('SELECT enabled FROM desktop_execution_bindings WHERE organization_id=? AND room_id=? AND agent_id=?').get(organizationId, roomId, agent.id)
        const cloud = security.executionMode === 'sandbox'
        const server = cloud ? roomSandbox.available() && Boolean(roomHubHarness(agent.harnessKind)) : security.unsafeLocalRuntimeAllowed
        const working = db.select({ id: teamRoomAgentJobs.id }).from(teamRoomAgentJobs).where(and(eq(teamRoomAgentJobs.roomId, roomId), eq(teamRoomAgentJobs.agentId, agent.id), inArray(teamRoomAgentJobs.status, ['running', 'cancel_requested']))).get()
        const execution = {
          kind: target ? 'desktop' : server ? 'server' : 'unconfigured',
          location: target?.node.name || (server ? cloud ? '云端沙箱' : '服务器' : '尚未配置'),
          state: working ? 'working' : target ? target.state === 'ready' ? 'online' : target.state === 'busy' ? 'working' : target.state : server ? 'configured' : 'unconfigured',
          configured: Boolean(binding || server),
        }
        const source = agent.createdBy === user.username ? getRawDatabase().prepare('SELECT source_agent_id FROM organization_agent_sources WHERE agent_id=? AND owner_user_id=?').get(agent.id, user.id) as {source_agent_id: string} | undefined : undefined
        items.push({ ...member, room_id: roomId, subject_type: 'agent', subject_id: member.subjectId, agent: { ...agent, sourceAgentId: source?.source_agent_id, roomExecution: execution } })
      }
      continue
    }
    if (room.spaceMode !== 'dedicated') {
      const person = db.select().from(users).where(eq(users.id, Number(member.subjectId))).get()
      if (person) items.push({ ...member, room_id: roomId, subject_type: 'user', subject_id: member.subjectId, user: { user_id: person.publicId, numeric_user_id: person.id, username: person.username, role: person.role, status: person.status, avatar_data_url: person.avatarDataUrl } })
    }
  }
  return c.json({ items })
})

router.post('/:id/members', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId, room, role: inviterRole } = requireRoomPermission(user, c.req.param('id'))
  type MemberBody = { subject_type?: 'user' | 'agent'; subject_id?: string; role?: 'admin' | 'member'; portable_skill_ids?: string[]; memory_entries?: string[] }
  const body = await c.req.json<MemberBody>().catch(() => ({} as MemberBody))
  const subjectType = body.subject_type
  let subjectId = String(body.subject_id || '').trim()
  if (room.conversationKind === 'agent_team' && subjectType === 'user') throw new HttpError(422, '智能体团队不能邀请真人成员，请使用协作群。')
  if (!['agent', 'user'].includes(subjectType || '') || !subjectType || !subjectId) throw new HttpError(422, '成员类型和成员不能为空。')
  if (body.role !== undefined && body.role !== 'member' && body.role !== 'admin') throw new HttpError(422, '无效的群成员角色。')
  if (body.role === 'admin' && inviterRole === 'member') throw new HttpError(403, '只有群主或管理员可以授予管理权限。')
  const db = getDatabase()
  let skillGrants: string[] = []
  let memoryGrantsJson = '[]'
  if (subjectType === 'agent') {
    if (room.conversationKind === 'agent_team') throw new HttpError(409, '请在智能体管理中调整团队成员。')
    const agent = db.transaction(() => roomAgentIdentity(organizationId, subjectId, user))
    subjectId = agent.id
    skillGrants = portableSkillGrants(db, organizationId, subjectId, body.portable_skill_ids)
    memoryGrantsJson = validateMemorySelection(organizationId, subjectId, body.memory_entries)
  } else {
    const numeric = Number(subjectId)
    const person = Number.isInteger(numeric) ? db.select().from(users).where(eq(users.id, numeric)).get() : db.select().from(users).where(eq(users.publicId, subjectId)).get()
    if (!person || !db.select().from(memberships).where(and(eq(memberships.organizationId, organizationId), eq(memberships.userId, person.id), eq(memberships.status, 'active'))).get()) throw new HttpError(404, '组织成员不存在。')
    if (!isSavedContact(organizationId, user.id, person.id)) throw new HttpError(403, '请先将同事添加到通讯录。')
    if (room.spaceMode === 'dedicated') {
      const existingWorkspaceMember = db.select().from(workspaceMembers).where(and(
        eq(workspaceMembers.organizationId, organizationId), eq(workspaceMembers.workspaceId, room.workspaceId), eq(workspaceMembers.userId, person.id),
      )).get()
      const now = nowIso()
      if (existingWorkspaceMember?.status === 'active') return c.json({ room_id: roomId, subject_type: 'user', subject_id: String(person.id), status: 'active' })
      const inviterSpace = requireWorkspacePermission(user, room.workspaceId, 'read')
      const role = inviterSpace.role === 'viewer' ? 'viewer' : body.role === 'admin' ? 'manager' : 'member'
      db.transaction((tx) => {
        if (existingWorkspaceMember) tx.update(workspaceMembers).set({ role, status: 'active', updatedAt: now }).where(eq(workspaceMembers.id, existingWorkspaceMember.id)).run()
        else tx.insert(workspaceMembers).values({ id: newId(), organizationId, workspaceId: room.workspaceId, userId: person.id, role, status: 'active', createdBy: user.username, createdAt: now, updatedAt: now }).run()
        if (existingWorkspaceMember?.status !== 'active') appendRoomEvent(tx, organizationId, roomId, user.username, `${user.username} 邀请了「${person.username}」加入群聊`, { event: 'member_joined', subject_type: 'user', subject_id: String(person.id) })
      })
      await wsHub.broadcastGlobal(organizationId, { type: 'team.room.member', room_id: roomId, subject_type: subjectType, subject_id: String(person.id) })
      return c.json({ room_id: roomId, subject_type: subjectType, subject_id: String(person.id), status: 'active' }, existingWorkspaceMember ? 200 : 201)
    }
    requireInviteeWorkspaceAccess(person, organizationId, room.workspaceId)
    body.subject_id = String(person.id)
  }
  const normalizedSubjectId = subjectType === 'agent' ? subjectId : String(body.subject_id)
  const existing = db.select().from(teamRoomMembers).where(and(eq(teamRoomMembers.organizationId, organizationId), eq(teamRoomMembers.roomId, roomId), eq(teamRoomMembers.subjectType, subjectType), eq(teamRoomMembers.subjectId, normalizedSubjectId))).get()
  if (subjectType === 'user' && existing?.status === 'active') return c.json({ room_id: roomId, subject_type: subjectType, subject_id: normalizedSubjectId, status: 'active' })
  const now = nowIso()
  const assetGrant = subjectType === 'agent' ? { skillGrantsJson: JSON.stringify(skillGrants), memoryGrantsJson } : {}
  db.transaction((tx) => {
    if (existing) tx.update(teamRoomMembers).set({ role: existing.status === 'active' ? existing.role : body.role || 'member', status: 'active', addedByUserId: user.id, addedBy: user.username, ...assetGrant, joinedAt: now, updatedAt: now }).where(eq(teamRoomMembers.id, existing.id)).run()
    else tx.insert(teamRoomMembers).values({ id: newId(), organizationId, roomId, subjectType, subjectId: normalizedSubjectId, role: body.role || 'member', status: 'active', addedByUserId: user.id, addedBy: user.username, ...assetGrant, joinedAt: now, updatedAt: now }).run()
    if (existing?.status !== 'active') {
      const name = subjectType === 'agent' ? tx.select().from(agents).where(eq(agents.id, normalizedSubjectId)).get()?.name : tx.select().from(users).where(eq(users.id, Number(normalizedSubjectId))).get()?.username
      appendRoomEvent(tx, organizationId, roomId, user.username, `${user.username} 邀请了「${name || normalizedSubjectId}」加入群聊`, { event: 'member_joined', subject_type: subjectType, subject_id: normalizedSubjectId, ...(subjectType === 'agent' ? { agent_id: normalizedSubjectId } : {}) })
    }
  })
  if (subjectType === 'agent') recordEvent(new HubDatabaseAdapter(db, organizationId), user.username, '', 'team.room.agent_assets_granted', 'team_room', roomId, { agent_id: normalizedSubjectId, portable_skill_ids: skillGrants, memory_entries: JSON.parse(memoryGrantsJson) })
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.member', room_id: roomId, subject_type: subjectType, subject_id: normalizedSubjectId })
  return c.json({ room_id: roomId, subject_type: subjectType, subject_id: normalizedSubjectId, status: 'active', portable_skill_ids: skillGrants, memory_entries: JSON.parse(memoryGrantsJson) }, existing ? 200 : 201)
})

router.get('/:id/members/agent/:agentId/memory', c => {
  const { organizationId, roomId } = requireRoomPermission(requireUser(c), c.req.param('id'))
  return c.json(roomAgentMemory(organizationId, roomId, c.req.param('agentId')))
})

router.patch('/:id/members/agent/:agentId/assets', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId } = requireRoomPermission(user, c.req.param('id'), 'manage')
  const agentId = c.req.param('agentId')
  const db = getDatabase()
  const agent = db.select().from(agents).where(and(eq(agents.organizationId, organizationId), eq(agents.id, agentId))).get()
  if (!agent || !canUseAgent(agent, user)) throw new HttpError(404, 'Agent not found or not manageable by this user.')
  const member = db.select().from(teamRoomMembers).where(and(
    eq(teamRoomMembers.organizationId, organizationId), eq(teamRoomMembers.roomId, roomId),
    eq(teamRoomMembers.subjectType, 'agent'), eq(teamRoomMembers.subjectId, agentId), eq(teamRoomMembers.status, 'active'),
  )).get()
  if (!member) throw new HttpError(404, 'Agent is not an active member of this room.')
  const body = await c.req.json<{ portable_skill_ids?: string[]; memory_entries?: string[] }>().catch(() => ({}) as { portable_skill_ids?: string[]; memory_entries?: string[] })
  const skillGrants = portableSkillGrants(db, organizationId, agentId, body.portable_skill_ids)
  const memoryGrantsJson = validateMemorySelection(organizationId, agentId, body.memory_entries, member.memoryGrantsJson)
  const now = nowIso()
  db.update(teamRoomMembers).set({ skillGrantsJson: JSON.stringify(skillGrants), memoryGrantsJson, updatedAt: now }).where(eq(teamRoomMembers.id, member.id)).run()
  recordEvent(new HubDatabaseAdapter(db, organizationId), user.username, '', 'team.room.agent_assets_granted', 'team_room', roomId, { agent_id: agentId, portable_skill_ids: skillGrants, memory_entries: JSON.parse(memoryGrantsJson) })
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.member', room_id: roomId, subject_type: 'agent', subject_id: agentId })
  return c.json({ room_id: roomId, agent_id: agentId, portable_skill_ids: skillGrants, memory_entries: JSON.parse(memoryGrantsJson), updated_at: now })
})

router.delete('/:id/members/:subjectType/:subjectId', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId, room } = requireRoomPermission(user, c.req.param('id'), 'manage')
  const subjectType = c.req.param('subjectType') as 'user' | 'agent'
  const requestedSubjectId = c.req.param('subjectId')
  if (room.conversationKind === 'agent_team') throw new HttpError(409, '请在智能体管理中调整团队成员。')
  const db = getDatabase()
  let subjectId = requestedSubjectId
  if (subjectType === 'user') {
    const numeric = Number(requestedSubjectId)
    const person = Number.isInteger(numeric) ? db.select().from(users).where(eq(users.id, numeric)).get() : db.select().from(users).where(eq(users.publicId, requestedSubjectId)).get()
    if (!person) throw new HttpError(404, '组织成员不存在。')
    subjectId = String(person.id)
    if (room.spaceMode === 'dedicated') {
      const member = db.select().from(workspaceMembers).where(and(
        eq(workspaceMembers.organizationId, organizationId), eq(workspaceMembers.workspaceId, room.workspaceId), eq(workspaceMembers.userId, person.id), eq(workspaceMembers.status, 'active'),
      )).get()
      if (!member) throw new HttpError(404, '群聊中没有这个成员。')
      if (member.role === 'owner') throw new HttpError(409, '不能移除群主。')
      db.transaction((tx) => {
        tx.update(workspaceMembers).set({ status: 'removed', updatedAt: nowIso() }).where(eq(workspaceMembers.id, member.id)).run()
        appendRoomEvent(tx, organizationId, roomId, user.username, `${user.username} 将「${person.username}」移出了群聊`, { event: 'member_removed', subject_type: 'user', subject_id: subjectId })
      })
      await wsHub.broadcastGlobal(organizationId, { type: 'team.room.member_removed', room_id: roomId, subject_type: subjectType, subject_id: subjectId })
      return c.json({ ok: true })
    }
  }
  const member = db.select().from(teamRoomMembers).where(and(eq(teamRoomMembers.organizationId, organizationId), eq(teamRoomMembers.roomId, roomId), eq(teamRoomMembers.subjectType, subjectType), eq(teamRoomMembers.subjectId, subjectId), eq(teamRoomMembers.status, 'active'))).get()
  if (!member) throw new HttpError(404, '群聊中没有这个成员。')
  if (member.role === 'owner') throw new HttpError(409, '不能移除群主。')
  db.transaction((tx) => {
    tx.update(teamRoomMembers).set({ status: 'removed', updatedAt: nowIso() }).where(eq(teamRoomMembers.id, member.id)).run()
    const name = subjectType === 'agent' ? tx.select().from(agents).where(eq(agents.id, subjectId)).get()?.name : tx.select().from(users).where(eq(users.id, Number(subjectId))).get()?.username
    appendRoomEvent(tx, organizationId, roomId, user.username, `${user.username} 将「${name || subjectId}」移出了群聊`, { event: 'member_removed', subject_type: subjectType, subject_id: subjectId })
  })
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.member_removed', room_id: roomId, subject_type: subjectType, subject_id: subjectId })
  return c.json({ ok: true })
})

router.post('/:id/work-items', async (c) => {
  const user = requireUser(c)
  // Any room member can bring work into the room — that is how work flows
  // between people. Linking someone else's existing work still needs run
  // manage rights below, so this cannot pull in work the member cannot see.
  const { organizationId, roomId, room } = requireRoomPermission(user, c.req.param('id'), 'read')
  type LinkBody = { work_item_id?: string; create?: { title?: string; description?: string; actor_user?: string; actor_agent?: string } }
  const body = await c.req.json<LinkBody>().catch(() => ({} as LinkBody))
  const now = nowIso()
  const db = getDatabase()
  let workItemId = ''
  let workItemTitle = ''
  let messageId: string | null = null
  let existing: typeof teamRoomWorkItems.$inferSelect | undefined
  db.transaction(() => {
  if (body.create?.actor_agent) {
    const member = db.select().from(teamRoomMembers).where(and(eq(teamRoomMembers.organizationId, organizationId), eq(teamRoomMembers.roomId, roomId), eq(teamRoomMembers.subjectType, 'agent'), eq(teamRoomMembers.subjectId, body.create.actor_agent), eq(teamRoomMembers.status, 'active'))).get()
    if (!member) throw new HttpError(403, '请选择本群的有效智能体。')
  }
  if (body.create && String(body.create.title || '').trim()) {
    // Create-and-link in one call: the permission chain above must reject a
    // member before anything is written, or the room would fill up with
    // orphan work items the user cannot see.
    const created = createSelfWork({
      organizationId, workspaceId: roomWorkspaceId(room),
      title: String(body.create.title || ''), description: String(body.create.description || ''),
      actorUser: String(body.create.actor_user || ''), actorAgent: String(body.create.actor_agent || ''),
    }, user)
    workItemId = created.workItem.id
    workItemTitle = created.workItem.title
  } else {
    workItemId = String(body.work_item_id || '').trim()
    const item = db.select().from(workItems).where(and(eq(workItems.organizationId, organizationId), eq(workItems.id, workItemId))).get()
    if (!item) throw new HttpError(404, '工作不存在。')
    requireRunPermission(user, item.processRunId, 'manage')
    if (item.workspaceId !== roomWorkspaceId(room)) throw new HttpError(409, '工作与群聊不在同一个 Workspace。')
    workItemTitle = item.title
  }
  existing = db.select().from(teamRoomWorkItems).where(and(eq(teamRoomWorkItems.organizationId, organizationId), eq(teamRoomWorkItems.roomId, roomId), eq(teamRoomWorkItems.workItemId, workItemId))).get()
  if (!existing) db.transaction((tx) => {
    tx.insert(teamRoomWorkItems).values({ id: newId(), organizationId, roomId, workItemId, linkedByUserId: user.id, linkedBy: user.username, linkedAt: now }).run()
    const current = tx.select({ value: max(teamRoomMessages.sequence) }).from(teamRoomMessages).where(and(eq(teamRoomMessages.organizationId, organizationId), eq(teamRoomMessages.roomId, roomId))).get()?.value || 0
    messageId = newId()
    tx.insert(teamRoomMessages).values({
      id: messageId, organizationId, roomId, sequence: current + 1, senderType: 'system', senderId: user.username,
      body: body.create ? `${user.username} 创建了工作「${workItemTitle}」${body.create.actor_agent ? '' : `，交给「${body.create.actor_user || user.username}」处理`}` : `${user.username} 关联了工作「${workItemTitle}」`, threadKey: 'general', replyToMessageId: null,
      metadataJson: JSON.stringify({ event: 'work_linked', work_item_id: workItemId, work_item_title: workItemTitle }), createdAt: now,
    }).run()
    tx.update(teamRooms).set({ updatedAt: now }).where(and(eq(teamRooms.organizationId, organizationId), eq(teamRooms.id, roomId))).run()
  })
  if (body.create?.actor_agent) {
    const createdTask = new HubDatabaseAdapter(db, organizationId).queryTasks({ runId: db.select().from(workItems).where(eq(workItems.id, workItemId)).get()!.processRunId })[0]
    new RoomWorkService().enqueue(user, roomId, createdTask.id)
  }
  })
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.work_linked', room_id: roomId, work_item_id: workItemId })
  return c.json({ room_id: roomId, work_item_id: workItemId, linked_at: existing?.linkedAt || now, message_id: messageId }, existing ? 200 : 201)
})

router.post('/:id/work-items/:workId/execute', async (c) => {
  const user = requireUser(c), { organizationId, roomId } = requireRoomPermission(user, c.req.param('id'))
  const db = getDatabase(), work = db.select().from(workItems).where(and(eq(workItems.organizationId, organizationId), eq(workItems.id, c.req.param('workId')))).get()
  if (!work) throw new HttpError(404, '工作不存在。')
  const task = new HubDatabaseAdapter(db, organizationId).queryTasks({ runId: work.processRunId }).find(task => task.to_agent && ['pending', 'running'].includes(task.status))
  if (!task) throw new HttpError(409, '工作没有待执行的智能体任务。')
  const job = new RoomWorkService().enqueue(user, roomId, task.id)
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.agent_job', room_id: roomId, job_id: job.id })
  return c.json({ job_id: job.id, task_id: task.id })
})

router.post('/:id/artifacts/:artifactId/save', async (c) => {
  const user = requireUser(c)
  const { organizationId, roomId, room } = requireRoomPermission(user, c.req.param('id'))
  requireWorkspacePermission(user, roomWorkspaceId(room), 'write')
  const db = getDatabase()
  const artifact = db.select().from(artifacts).where(and(
    eq(artifacts.organizationId, organizationId), eq(artifacts.id, c.req.param('artifactId')),
  )).get()
  if (!artifact) throw new HttpError(404, '产物不存在。')
  const linkedRunIds = new Set(linkedWorkItems(organizationId, roomId, user.username).map((item) => item.process_run_id))
  if (!artifact.runId || !linkedRunIds.has(artifact.runId)) throw new HttpError(403, '该产物不属于本群工作。')
  const body = await c.req.json<{ target_path?: string }>().catch(() => ({} as { target_path?: string }))
  const artifactMetadata = metadata(artifact.metadataJson)
  const roomFiles = artifactMetadata.room_files as Record<string, { workspace_id: string; path: string }> | undefined
  const saved = roomFiles?.[roomId]
  if (!body.target_path && saved?.path && saved.workspace_id === roomWorkspaceId(room)) {
    if (artifact.taskId && updateWorkDeliveryNotice(room, artifact.taskId)) {
      await wsHub.broadcastGlobal(organizationId, { type: 'team.room.message', room_id: roomId, sender_type: 'system' })
    }
    return c.json({ room_id: roomId, workspace_id: saved.workspace_id, artifact_id: artifact.id, path: saved.path })
  }
  let data: Buffer | null = null
  if (artifact.blobRef.startsWith('workspace/')) {
    const sourceWorkspaceId = String(artifactMetadata.workspace_id || '')
    const sourcePath = String(artifactMetadata.workspace_path || '')
    if (sourceWorkspaceId && sourcePath) {
      const source = resolveWorkspacePath(workspaceDir(sourceWorkspaceId), sourcePath)
      if (existsSync(source) && !statSync(source).isDirectory()) data = readFileSync(source)
    }
  } else data = await getBlobBackend().get(artifact.blobRef)
  if (!data) throw new HttpError(404, '产物文件已不存在。')
  if (artifactMetadata.sha256 && createHash('sha256').update(data).digest('hex') !== artifactMetadata.sha256) throw new HttpError(409, '成果文件已变化，请重新提交。')
  const { path: savedPath, created } = saveRoomArtifactFile(room, artifact.id, data, String(body.target_path || '').trim() || undefined)
  if (artifact.taskId && updateWorkDeliveryNotice(room, artifact.taskId)) {
    await wsHub.broadcastGlobal(organizationId, { type: 'team.room.message', room_id: roomId, sender_type: 'system' })
  }
  if (created) recordEvent(new HubDatabaseAdapter(db, organizationId), user.username, '', 'team.artifact_saved_to_files', 'artifact', artifact.id, { room_id: roomId, workspace_id: roomWorkspaceId(room), path: savedPath })
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.file', room_id: roomId, path: savedPath })
  return c.json({ room_id: roomId, workspace_id: roomWorkspaceId(room), artifact_id: artifact.id, path: savedPath }, created ? 201 : 200)
})

export default router
