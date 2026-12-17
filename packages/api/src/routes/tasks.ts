/**
 * Task routes — list / get / messages / claim / start / submit / acknowledge / reject.
 */

import { Hono } from 'hono'
import { getDatabase } from '@synbeat/core'
import {
  tasks as tasksTable,
  artifacts,
  taskMessages,
  taskApprovals,
  taskTransitions,
  workItemMessages,
  workItemReadCursors,
  pipelineRuns,
  runs as runtimeRuns,
  workstations,
  teamRoomAgentJobs,
  roomWorkflowRuns,
  teamRoomMessages,
  agentEndpoints,
  events,
  blobs,
  teamRoomWorkItems,
  workItems,
} from '@synbeat/core'
import { eq, and, desc, asc, inArray, or, isNull } from 'drizzle-orm'
import { pipelineParticipantUsernames, requireRunPermission, requireRoomPermission, requireTaskPermission, requireUser, requireScope, requireWorkspacePermission, organizationIdForUser } from '../middleware/auth.js'
import type { AuthUserRow } from '@synbeat/core'
import {
  HttpError,
  taskToDict,
  parseMessagesJson,
  parseVariablesJson,
  validateFormSubmission,
  advanceGraph,
  createTask,
  ensureBlob,
  recordEvent,
  runIsDone,
  nowIso,
  newId,
  latestRound,
  type HubDatabase,
} from '@synbeat/core'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { emitTaskEvent, emitRunEvent } from '../ws/hub.js'
import { getBlobBackend } from '../storage/blobStore.js'
import { notifyTaskAssignment, notifyTaskMessage } from '../notifications.js'
import { WorkItemService } from '../services/workItemService.js'
import { evaluateRuntimeAuthorization, persistRuntimeAuthorizationDecision, type RuntimeAuthorizationInput, type RuntimeAuthorizationResult } from '../runtimeAuthorization.js'
import { WorkerRuntimeEvidenceService, type WorkerEvidenceRef } from '../services/workerRuntimeEvidenceService.js'
import { clampLeaseSeconds, leaseExpiryAt, renewTaskLease } from '../services/taskLeaseService.js'
import { stationNameFromSnapshot, taskSpaceDir } from '../workspacePaths.js'
import { collectWorkspaceDeliverables } from '../services/workspaceDeliverableService.js'
import { reviewPlanForTask, taskWithReview } from '../deliveryReview.js'
import { createSelfWork } from '../services/selfWorkService.js'
import { createHash } from 'node:crypto'
import { workAssistantDelegations } from '@synbeat/core'
import { RoomWorkService } from '../services/roomWorkService.js'
import type { RoomDeliverable } from '../services/roomDeliverableService.js'
import { WorkAssistantService } from '../services/workAssistantService.js'
import { appendWorkRoomEvent, deliveryRelativePath, publishWorkDelivery } from '../services/workDeliveryService.js'

const router = new Hono()

function requireTeamWorkflowAccess(user: AuthUserRow, runId: string, organizationId: string) {
  const link = getDatabase().select().from(roomWorkflowRuns).where(and(eq(roomWorkflowRuns.organizationId, organizationId), eq(roomWorkflowRuns.runId, runId))).get()
  if (link) {
    const { room } = requireRoomPermission(user, link.roomId)
    requireWorkspacePermission(user, room.workspaceId, 'participate')
    const run = getDatabase().select().from(pipelineRuns).where(eq(pipelineRuns.id, runId)).get()
    if (room.status !== 'active' || run?.status !== 'running' || run.archivedAt || run.deletedAt) throw new HttpError(409, '流程已暂停、归档或结束，请先恢复流程。')
  }
  return link
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Constructed per call — a cached adapter would outlive database re-initialization.
function getAdapter(organizationId = ''): HubDatabaseAdapter {
  return new HubDatabaseAdapter(getDatabase(), organizationId || null)
}

function requireTask(db: ReturnType<typeof getDatabase>, taskId: string, organizationId: string): any {
  const row = getAdapter(organizationId).getTask(taskId)
  if (!row) throw new HttpError(404, '任务不存在')
  return row
}

function loadRun(db: ReturnType<typeof getDatabase>, runId: string, organizationId: string): any {
  const row = getAdapter(organizationId).getRun(runId)
  if (!row) throw new HttpError(404, '流程实例不存在')
  return row
}

/** Runs inside route transactions: accepts either the database or its transaction handle. */
type TransitionRunner = Pick<ReturnType<typeof getDatabase>, 'insert'>

function recordTransition(
  db: TransitionRunner,
  organizationId: string,
  input: { runId: string; fromTaskId?: string | null; toTaskId?: string | null; kind: string; reason?: string; actorUser?: string; actorWorkstation?: string; round?: number | null; metadata?: Record<string, unknown> },
): void {
  db.insert(taskTransitions).values({
    id: newId(), organizationId, runId: input.runId, fromTaskId: input.fromTaskId ?? null, toTaskId: input.toTaskId ?? null,
    kind: input.kind, reason: input.reason ?? '', actorUser: input.actorUser ?? '', actorWorkstation: input.actorWorkstation ?? '',
    round: input.round ?? null, metadataJson: JSON.stringify(input.metadata ?? {}), createdAt: nowIso(),
  }).run()
}

function taskMessageRows(db: ReturnType<typeof getDatabase>, organizationId: string, task: any): any[] {
  const rows = db.select().from(taskMessages).where(and(
    eq(taskMessages.organizationId, organizationId),
    eq(taskMessages.taskId, task.id),
  )).orderBy(asc(taskMessages.createdAt), asc(taskMessages.id)).all()
  return rows
}

function taskMessageToDict(row: any): Record<string, unknown> {
  let metadata: Record<string, unknown> = {}
  try {
    const value = JSON.parse(row.metadataJson || '{}')
    if (value && typeof value === 'object' && !Array.isArray(value)) metadata = value
  } catch { /* preserve the message even if metadata is malformed */ }
  return {
    id: row.id,
    user: row.senderId,
    ts: row.createdAt,
    text: row.body,
    sender_type: row.senderType,
    sender_id: row.senderId,
    metadata,
  }
}

function ownsWorkstation(
  db: ReturnType<typeof getDatabase>,
  username: string,
  workstationId: string,
  organizationId: string,
): boolean {
  if (!workstationId) return false
  const ws = db
    .select()
    .from(workstations)
    .where(and(eq(workstations.workstationId, workstationId), eq(workstations.organizationId, organizationId)))
    .get()
  return Boolean(ws && ws.approved && ws.ownerUser === username)
}

function guardWorkstation(
  db: ReturnType<typeof getDatabase>,
  username: string,
  workstationId: string,
  organizationId: string,
): any {
  if (!workstationId) {
    throw new HttpError(400, '缺少 workstation_id')
  }
  if (!ownsWorkstation(db, username, workstationId, organizationId)) {
    throw new HttpError(403, `工位 ${workstationId} 不属于你（先注册并作为 owner）。`)
  }
  const ws = db
    .select()
    .from(workstations)
    .where(and(eq(workstations.workstationId, workstationId), eq(workstations.organizationId, organizationId)))
    .get()
  if (!ws) {
    throw new HttpError(403, `工位 ${workstationId} 不存在。`)
  }
  return ws
}

function guardTaskAssignee(task: any, username: string): void {
  if (task.to_user !== username) {
    throw new HttpError(403, '任务未分配给当前用户。')
  }
}

function taskRequiredCapabilities(task: any): Set<string> {
  let parsed: unknown[]
  try {
    parsed = JSON.parse(task.required_capabilities_json || '[]')
  } catch {
    parsed = []
  }
  return new Set(parsed.map((v) => String(v).trim().toLowerCase()).filter((v) => v.length > 0))
}

function workstationCapabilities(ws: any): Set<string> {
  let parsed: unknown[]
  try {
    parsed = JSON.parse(ws.capabilities_json || ws.capabilitiesJson || '[]')
  } catch {
    parsed = []
  }
  return new Set(parsed.map((v) => String(v).trim().toLowerCase()).filter((v) => v.length > 0))
}

function workstationMatchesTask(
  db: ReturnType<typeof getDatabase>,
  task: any,
  workstation: any,
  organizationId: string,
): boolean {
  if (task.target_workstation_id && task.target_workstation_id !== workstation.workstationId) {
    return false
  }

  const available = workstationCapabilities(workstation)

  if (task.target_agent_endpoint_id) {
    const epRow = db
      .select()
      .from(agentEndpoints)
      .where(and(eq(agentEndpoints.id, task.target_agent_endpoint_id), eq(agentEndpoints.organizationId, organizationId)))
      .get()
    if (!epRow || !epRow.enabled || epRow.workstationId !== workstation.workstationId) {
      return false
    }
    let endpointCaps: unknown[]
    try {
      endpointCaps = JSON.parse((epRow.capabilitiesJson as string) || '[]')
    } catch {
      endpointCaps = []
    }
    for (const cap of endpointCaps) {
      const v = String(cap).trim().toLowerCase()
      if (v) available.add(v)
    }
  }

  const required = taskRequiredCapabilities(task)
  return required.size === 0 || [...required].every((cap) => available.has(cap))
}

function guardTaskTarget(
  db: ReturnType<typeof getDatabase>,
  task: any,
  workstation: any,
  organizationId: string,
): void {
  if (!workstation.remoteDispatchEnabled && !task.claimed_by) {
    throw new HttpError(403, '该设备已关闭远程派发。')
  }
  if (!workstationMatchesTask(db, task, workstation, organizationId)) {
    throw new HttpError(403, '工位不满足任务的设备、Agent 或能力要求。')
  }
}

// ---------------------------------------------------------------------------
// Task List
// ---------------------------------------------------------------------------

router.get('/', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()

  const mine = c.req.query('mine') !== 'false' // default true
  const runId = c.req.query('run_id') || undefined
  const statusFilter = c.req.query('status') || undefined
  const workstationId = c.req.query('workstation_id') || undefined

  let workstation: any = null
  if (workstationId) {
    workstation = guardWorkstation(db, user.username, workstationId, organizationId)
  }

  const allStatuses = ['pending', 'claimed', 'running', 'submitted', 'acknowledged', 'rejected']
  const targetStatuses = statusFilter ? [statusFilter] : allStatuses

  // Query all tasks matching status (via adapter → snake_case rows)
  let allTasks: any[] = []
  for (const st of targetStatuses) {
    const rows = getAdapter(organizationId).queryTasks({ status: st })
    allTasks.push(...rows)
  }

  // Filter by view mode
  if (workstationId && workstation) {
    // Worker view: pending + claimed/running by this workstation
    allTasks = allTasks.filter((t: any) => {
      if (db.select().from(roomWorkflowRuns).where(and(eq(roomWorkflowRuns.organizationId, organizationId), eq(roomWorkflowRuns.runId, t.run_id))).get()) return false
      if (t.claimed_by === workstationId) return true
      if (t.status === 'pending' && t.to_user === user.username) {
        if (db.select().from(teamRoomAgentJobs).where(and(eq(teamRoomAgentJobs.organizationId, organizationId), eq(teamRoomAgentJobs.taskId, t.id))).get()) return false
        if (t.to_agent && !t.accepted_by) return false
        return workstationMatchesTask(db, t, workstation, organizationId)
      }
      return false
    })
  } else if (mine) {
    allTasks = allTasks.filter((t: any) => t.to_user === user.username)
  }

  // Additional filters
  if (runId) {
    allTasks = allTasks.filter((t: any) => t.run_id === runId)
  }

  // Sort by created_at desc
  allTasks.sort((a: any, b: any) => {
    const aTime = a.created_at || ''
    const bTime = b.created_at || ''
    return bTime.localeCompare(aTime)
  })

  const runIds = [...new Set(allTasks.map((task: any) => String(task.run_id || '')).filter(Boolean))]
  const runRows = runIds.length > 0
    ? db.select({ id: pipelineRuns.id, defId: pipelineRuns.defId, name: pipelineRuns.name, status: pipelineRuns.status, workspaceId: pipelineRuns.workspaceId, snapshotJson: pipelineRuns.snapshotJson }).from(pipelineRuns).where(and(eq(pipelineRuns.organizationId, organizationId), inArray(pipelineRuns.id, runIds))).all()
    : []
  const runMeta = new Map(runRows.map((run) => [run.id, run]))
  const messageRows = runIds.length > 0
    ? db.select({ runId: workItemMessages.runId, senderId: workItemMessages.senderId, createdAt: workItemMessages.createdAt }).from(workItemMessages).where(and(eq(workItemMessages.organizationId, organizationId), inArray(workItemMessages.runId, runIds))).all()
    : []
  const cursorRows = runIds.length > 0
    ? db.select({ runId: workItemReadCursors.runId, lastReadAt: workItemReadCursors.lastReadAt }).from(workItemReadCursors).where(and(eq(workItemReadCursors.organizationId, organizationId), eq(workItemReadCursors.userId, user.id), inArray(workItemReadCursors.runId, runIds))).all()
    : []
  const cursorByRun = new Map(cursorRows.map((cursor) => [cursor.runId, cursor.lastReadAt]))
  const unreadByRun = new Map<string, number>()
  for (const message of messageRows) {
    const lastReadAt = cursorByRun.get(message.runId)
    if (message.senderId !== user.username && (!lastReadAt || message.createdAt > lastReadAt)) unreadByRun.set(message.runId, (unreadByRun.get(message.runId) || 0) + 1)
  }
  return c.json({ items: allTasks.map((task: any) => {
    const run = runMeta.get(task.run_id)
    return { ...taskToDict(task), station_name: stationNameFromSnapshot(run?.snapshotJson, String(task.station_id || '')), station_space_id: `${String(run?.defId || task.run_id)}:${String(task.station_id || '')}`, run_name: run?.name || '', run_status: run?.status || null, workspace_id: run?.workspaceId || null, work_item_unread_count: unreadByRun.get(task.run_id) || 0 }
  }) })
})

// ---------------------------------------------------------------------------
// Self-created work — a task room without an upstream pipeline
// ---------------------------------------------------------------------------

router.post('/self', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const body = await c.req.json<{ workspace_id?: string; title?: string; description?: string; actor_user?: string; actor_agent?: string }>()
  const { run, task, workItem } = createSelfWork({
    organizationId,
    workspaceId: String(body.workspace_id || '').trim(),
    title: String(body.title || ''),
    description: String(body.description || ''),
    actorUser: String(body.actor_user || ''),
    actorAgent: String(body.actor_agent || ''),
  }, user)
  return c.json({ ...taskToDict(task), run_name: run.name, run_status: run.status, workspace_id: run.workspace_id, work_item_id: workItem.id }, 201)
})

// ---------------------------------------------------------------------------
// Get Task
// ---------------------------------------------------------------------------

router.get('/:id', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const taskId = c.req.param('id')
  const task = requireTask(db, taskId, organizationId)
  requireTaskPermission(user, taskId)
  const run = loadRun(db, task.run_id, organizationId)
  return c.json(taskWithReview(task, run, user.username))
})

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

router.get('/:id/messages', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const taskId = c.req.param('id')
  const task = requireTask(db, taskId, organizationId)
  requireTaskPermission(user, taskId)
  return c.json({ items: taskMessageRows(db, organizationId, task).map(taskMessageToDict) })
})

router.get('/:id/transitions', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const taskId = c.req.param('id')
  const task = requireTask(getDatabase(), taskId, organizationId)
  requireTaskPermission(user, taskId)
  const rows = getDatabase().select().from(taskTransitions).where(and(
    eq(taskTransitions.organizationId, organizationId),
    or(eq(taskTransitions.fromTaskId, taskId), eq(taskTransitions.toTaskId, taskId)),
  )).all()
  return c.json({ items: rows, run_id: task.run_id })
})

router.post('/:id/messages', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const taskId = c.req.param('id')
  const body = await c.req.json<{ message: string; sender_type?: 'human' | 'agent' | 'system'; sender_id?: string; recipient_user?: string }>()

  if (!body.message || body.message.trim().length === 0) {
    throw new HttpError(422, 'message 不能为空')
  }
  if (body.message.length > 2000) {
    throw new HttpError(422, 'message 不能超过 2000 字符')
  }

  const task = requireTask(db, taskId, organizationId)
  requireTaskPermission(user, taskId)
  const senderType = body.sender_type || 'human'
  const senderId = senderType === 'agent' ? String(body.sender_id || '') : user.username
  if (senderType === 'agent' && senderId !== task.to_agent) {
    throw new HttpError(403, 'Agent sender is not assigned to this task')
  }
  if (senderType === 'system') {
    throw new HttpError(403, 'System messages are reserved for runtime events')
  }
  const run = getAdapter(organizationId).getRun(task.run_id)
  const participants = [...new Set([
    ...pipelineParticipantUsernames((run as any)?.snapshot_json),
    ...getAdapter(organizationId).queryTasks({ runId: task.run_id })
      .map((item: any) => String(item.to_user || '').trim())
      .filter(Boolean),
  ])]
  const recipientUser = String(body.recipient_user || '').trim()
  if (recipientUser && !participants.includes(recipientUser)) {
    throw new HttpError(403, 'recipient_user 不是该流程的参与人')
  }
  const msgs = parseMessagesJson(task.messages)
  const entry = {
    user: senderId,
    ts: nowIso(),
    text: body.message.trim(),
    sender_type: senderType,
    sender_id: senderId,
  }
  msgs.push(entry)

  const messageId = newId()
  db.insert(taskMessages).values({
    id: messageId,
    organizationId,
    taskId: task.id,
    senderType,
    senderId,
    body: entry.text,
    metadataJson: JSON.stringify({}),
    createdAt: entry.ts,
  }).run()

  db.update(tasksTable)
    .set({ messages: JSON.stringify(msgs), updatedAt: nowIso() })
    .where(and(eq(tasksTable.id, taskId), eq(tasksTable.organizationId, organizationId)))
    .run()

  recordEvent(getAdapter(organizationId), user.username, '', 'task.message', 'task', task.id, { user: entry.user })
  recordTransition(db, organizationId, { runId: task.run_id, fromTaskId: task.id, toTaskId: task.id, kind: 'message', actorUser: user.username, metadata: { user: entry.user } })
  await emitTaskEvent(organizationId, { ...task, messages: JSON.stringify(msgs), updated_at: entry.ts }, 'task.message', { user: entry.user })
  notifyTaskMessage(
    task,
    organizationId,
    entry.text,
    recipientUser ? [recipientUser] : [String(task.to_user || '')],
    senderType === 'human' ? user.username : '',
  )

  return c.json({ ...entry, id: messageId, sender_type: senderType, sender_id: senderId, metadata: {} }, 201)
})

// ---------------------------------------------------------------------------
// Claim (CAS)
// ---------------------------------------------------------------------------

router.post('/:id/claim', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const adapter = getAdapter(organizationId)
  const taskId = c.req.param('id')
  const body = await c.req.json<{ workstation_id: string; lease_seconds?: number }>()

  if (!body.workstation_id || body.workstation_id.trim().length === 0) {
    throw new HttpError(422, 'workstation_id 不能为空')
  }
  // Workers pass a short lease and renew it via heartbeat; human claims keep
  // the long default so an abandoned Task Room does not strand a station.
  const leaseSeconds = clampLeaseSeconds(body.lease_seconds)

  const task = requireTask(db, taskId, organizationId)
  requireTaskPermission(user, taskId)
  if (db.select().from(roomWorkflowRuns).where(and(eq(roomWorkflowRuns.organizationId, organizationId), eq(roomWorkflowRuns.runId, task.run_id))).get()) throw new HttpError(409, '该流程由群内执行队列调度，请在群内处理。')
  if (db.select().from(teamRoomAgentJobs).where(and(eq(teamRoomAgentJobs.organizationId, organizationId), eq(teamRoomAgentJobs.taskId, taskId))).get()) throw new HttpError(409, '该任务已交给群内执行队列。')
  const workstation = guardWorkstation(db, user.username, body.workstation_id, organizationId)
  guardTaskAssignee(task, user.username)
  guardTaskTarget(db, task, workstation, organizationId)

  if (task.to_agent && !task.accepted_by) {
    throw new HttpError(409, '该任务需先由负责人接收后才可派发执行。')
  }

  if (task.status !== 'pending') {
    throw new HttpError(409, `任务状态 ${task.status}，不可认领。`)
  }

  // CAS inside one transaction: state change, audit, and outbox commit or
  // roll back together (Drizzle sql.js run() doesn't return changes, hence
  // the read-before-write and post-write verification).
  const updatedTask = getDatabase().transaction((tx) => {
    const preCheck = tx
      .select({ status: tasksTable.status })
      .from(tasksTable)
      .where(and(eq(tasksTable.id, taskId), eq(tasksTable.organizationId, organizationId)))
      .get()
    if (!preCheck || preCheck.status !== 'pending') {
      throw new HttpError(409, '任务已被他人认领。')
    }

    const now = nowIso()
    tx.update(tasksTable)
      .set({
        status: 'claimed',
        claimedBy: body.workstation_id,
        leaseExpiresAt: leaseExpiryAt(leaseSeconds),
        updatedAt: now,
      })
      .where(and(eq(tasksTable.id, taskId), eq(tasksTable.organizationId, organizationId), eq(tasksTable.status, 'pending')))
      .run()
    new WorkItemService().updateStateForRun(organizationId, task.run_id, 'active', tx)

    const postCheck = tx
      .select({ status: tasksTable.status, claimedBy: tasksTable.claimedBy })
      .from(tasksTable)
      .where(and(eq(tasksTable.id, taskId), eq(tasksTable.organizationId, organizationId)))
      .get()
    if (!postCheck || postCheck.status !== 'claimed') {
      throw new HttpError(409, '任务已被他人认领。')
    }

    recordEvent(getAdapter(organizationId), user.username, body.workstation_id, 'task.claimed', 'task', task.id, {
      run_id: task.run_id,
      station_id: task.station_id,
    }, tx)
    appendWorkRoomEvent(tx, organizationId, task.run_id, user.username, 'work_claimed', '领取了', task.id)
    recordTransition(tx, organizationId, { runId: task.run_id, fromTaskId: task.id, toTaskId: task.id, kind: 'claim', actorUser: user.username, actorWorkstation: body.workstation_id, round: task.round })

    return getAdapter(organizationId).getTask(taskId)!
  })

  await emitTaskEvent(organizationId, updatedTask, 'task.claimed')

  return c.json(taskToDict(updatedTask))
})

// ---------------------------------------------------------------------------
// Receive — 负责人接收 Agent 任务；未接收前 worker 不得认领执行
// ---------------------------------------------------------------------------

router.post('/:id/receive', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const adapter = getAdapter(organizationId)
  const taskId = c.req.param('id')
  const task = requireTask(db, taskId, organizationId)
  requireTaskPermission(user, taskId)
  guardTaskAssignee(task, user.username)

  if (!task.to_agent) throw new HttpError(409, '该任务由负责人直接处理，无需单独接收。')
  if (task.accepted_by) throw new HttpError(409, `任务已被 ${task.accepted_by} 接收。`)
  if (task.status !== 'pending') throw new HttpError(409, `任务状态 ${task.status}，不可接收。`)

  const updatedTask = getDatabase().transaction((tx) => {
    const preCheck = tx
      .select({ status: tasksTable.status, acceptedBy: tasksTable.acceptedBy })
      .from(tasksTable)
      .where(and(eq(tasksTable.id, taskId), eq(tasksTable.organizationId, organizationId)))
      .get()
    if (!preCheck || preCheck.status !== 'pending' || preCheck.acceptedBy) {
      throw new HttpError(409, '任务已被其他操作接收。')
    }
    const now = nowIso()
    tx.update(tasksTable)
      .set({ acceptedBy: user.username, updatedAt: now })
      .where(and(
        eq(tasksTable.id, taskId),
        eq(tasksTable.organizationId, organizationId),
        eq(tasksTable.status, 'pending'),
        or(eq(tasksTable.acceptedBy, ''), isNull(tasksTable.acceptedBy)),
      ))
      .run()
    const postCheck = tx
      .select({ status: tasksTable.status, acceptedBy: tasksTable.acceptedBy })
      .from(tasksTable)
      .where(and(eq(tasksTable.id, taskId), eq(tasksTable.organizationId, organizationId)))
      .get()
    if (!postCheck || postCheck.status !== 'pending' || postCheck.acceptedBy !== user.username) {
      throw new HttpError(409, '任务已被其他操作接收。')
    }
    new WorkItemService().updateStateForRun(organizationId, task.run_id, 'active', tx)
    recordEvent(adapter, user.username, '', 'task.received', 'task', task.id, {
      run_id: task.run_id,
      station_id: task.station_id,
    }, tx)
    recordTransition(tx, organizationId, { runId: task.run_id, fromTaskId: task.id, toTaskId: task.id, kind: 'receive', actorUser: user.username, round: task.round })
    return adapter.getTask(taskId)!
  })

  void emitTaskEvent(organizationId, updatedTask, 'task.received')

  return c.json(taskToDict(updatedTask))
})

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

router.post('/:id/start', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const taskId = c.req.param('id')
  const body = await c.req.json<{ workstation_id: string; lease_seconds?: number }>()

  if (!body.workstation_id || body.workstation_id.trim().length === 0) {
    throw new HttpError(422, 'workstation_id 不能为空')
  }

  const task = requireTask(db, taskId, organizationId)
  requireTaskPermission(user, taskId)
  const workstation = guardWorkstation(db, user.username, body.workstation_id, organizationId)
  guardTaskAssignee(task, user.username)
  guardTaskTarget(db, task, workstation, organizationId)

  const taskRun = loadRun(db, task.run_id, organizationId)
  const taskGraph = JSON.parse(taskRun.snapshot_json) as { stations?: Array<{ id: string; execution_policy?: { timeout_seconds?: number } }> }
  const executionPolicy = taskGraph.stations?.find((item) => String(item.id) === task.station_id)?.execution_policy
  const timeoutAt = executionPolicy?.timeout_seconds
    ? new Date(Date.now() + Number(executionPolicy.timeout_seconds) * 1000).toISOString()
    : null

  if ((user as any).token_use === 'worker' && task.status === 'running' && task.claimed_by === body.workstation_id) {
    const evidence = new WorkerRuntimeEvidenceService().findForTask(organizationId, task.id, body.workstation_id)
    if (evidence) {
      return c.json({
        ...taskToDict(task),
        runtime_run_id: evidence.runtime_run_id,
        system_session_id: evidence.system_session_id,
      })
    }
  }
  if (task.status !== 'claimed') {
    throw new HttpError(409, `任务状态 ${task.status}，不可开工。`)
  }
  if (task.claimed_by !== body.workstation_id) {
    throw new HttpError(403, '非认领工位不可开工。')
  }

  let runtimeAuthorization: RuntimeAuthorizationResult | null = null
  let runtimeAuthorizationInput: RuntimeAuthorizationInput | null = null
  if (task.to_agent) {
    const run = loadRun(db, task.run_id, organizationId)
    const workspaceId = String(run.workspace_id || '').trim()
    if (!workspaceId) throw new HttpError(409, 'Agent 任务未绑定 Workspace。')
    requireWorkspacePermission(user, workspaceId, 'participate')
    const agent = getAdapter(organizationId).getAgent(task.to_agent)
    if (!agent) throw new HttpError(409, `Agent ${task.to_agent} 不存在或不属于当前组织。`)
    runtimeAuthorizationInput = {
      organizationId,
      workspaceId,
      agent,
      workspaceAccess: true,
      actorUser: user.username,
      taskId: task.id,
    }
    runtimeAuthorization = evaluateRuntimeAuthorization(runtimeAuthorizationInput)
    if (!runtimeAuthorization.allowed) {
      getDatabase().transaction((tx) => {
        const policyDecisionId = persistRuntimeAuthorizationDecision(runtimeAuthorizationInput!, runtimeAuthorization!, tx)
        recordEvent(getAdapter(organizationId), user.username, body.workstation_id, 'runtime.policy_denied', 'task', task.id, {
          reason: runtimeAuthorization!.reason,
          policy_decision_id: policyDecisionId,
          workspace_id: workspaceId,
          policy_source: runtimeAuthorization!.policySource,
          checks: runtimeAuthorization!.checks,
        }, tx)
      })
      throw new HttpError(403, runtimeAuthorization.reason)
    }
  }

  const { updatedTask, workerEvidence } = getDatabase().transaction((tx) => {
    tx.update(tasksTable)
      .set({
        status: 'running',
        timeoutAt,
        failureCode: null,
        failureMessage: null,
        updatedAt: nowIso(),
        // Starting work renews the claim; workers pass their own short TTL,
        // human claims keep the lease they were granted at claim time.
        ...(body.lease_seconds ? { leaseExpiresAt: leaseExpiryAt(clampLeaseSeconds(body.lease_seconds)) } : {}),
      })
      .where(and(eq(tasksTable.id, taskId), eq(tasksTable.organizationId, organizationId)))
      .run()

    const policyDecisionId = runtimeAuthorization && runtimeAuthorizationInput
      ? persistRuntimeAuthorizationDecision(runtimeAuthorizationInput, runtimeAuthorization, tx)
      : null
    let workerEvidence: WorkerEvidenceRef | null = null
    if ((user as any).token_use === 'worker' && runtimeAuthorization && runtimeAuthorizationInput && policyDecisionId) {
      workerEvidence = new WorkerRuntimeEvidenceService().start({
        organizationId,
        workspaceId: runtimeAuthorizationInput.workspaceId,
        task,
        agentId: task.to_agent,
        userId: user.id,
        actorUser: user.username,
        workstationId: body.workstation_id,
        policyDecisionId,
        catalogBindings: runtimeAuthorization.catalogBindings,
      }, tx)
    }
    recordEvent(getAdapter(organizationId), user.username, body.workstation_id, 'task.started', 'task', task.id, {
      policy_decision_id: policyDecisionId,
      catalog_bindings: runtimeAuthorization?.catalogBindings ?? [],
      policy_source: runtimeAuthorization?.policySource ?? null,
      attempt: task.attempt ?? 1,
      timeout_at: timeoutAt,
    }, tx)
    recordTransition(tx, organizationId, { runId: task.run_id, fromTaskId: task.id, toTaskId: task.id, kind: 'start', actorUser: user.username, actorWorkstation: body.workstation_id, round: task.round })

    return { updatedTask: getAdapter(organizationId).getTask(taskId)!, workerEvidence }
  })

  await emitTaskEvent(organizationId, updatedTask, 'task.started')

  return c.json({
    ...taskToDict(updatedTask),
    runtime_run_id: workerEvidence?.runtime_run_id ?? null,
    system_session_id: workerEvidence?.system_session_id ?? null,
    organization_id: organizationId,
    catalog_bindings: runtimeAuthorization?.catalogBindings ?? [],
  })
})

// ---------------------------------------------------------------------------
// Heartbeat — renew the claim lease (leasable workers)
// ---------------------------------------------------------------------------

router.post('/:id/heartbeat', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const taskId = c.req.param('id')
  const body = await c.req.json<{ workstation_id?: string; lease_seconds?: number }>()

  const workstationId = String(body.workstation_id || '')
  if (!workstationId) throw new HttpError(422, 'workstation_id 不能为空')
  guardWorkstation(db, user.username, workstationId, organizationId)
  const task = requireTask(db, taskId, organizationId)
  if (!['claimed', 'running'].includes(task.status)) {
    throw new HttpError(409, `任务状态 ${task.status}，租约不可续期。`)
  }
  if (task.claimed_by !== workstationId) {
    throw new HttpError(403, '非认领工位不可续期。')
  }
  const expiresAt = renewTaskLease(organizationId, task.id, clampLeaseSeconds(body.lease_seconds))
  return c.json({ task_id: task.id, status: task.status, lease_expires_at: expiresAt })
})

// ---------------------------------------------------------------------------
// Submit (multipart)
// ---------------------------------------------------------------------------

router.post('/:id/submit', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const adapter = getAdapter(organizationId)
  const taskId = c.req.param('id')

  // Parse multipart form
  const formData = await c.req.formData()
  const workstationId = (formData.get('workstation_id') as string | null) || ''
  const files = [...formData.getAll('files'), ...formData.getAll('file')]
  if (files.length > 100 || files.some(file => typeof file === 'string')) throw new HttpError(422, '最多交付 100 个文件。')
  const uploads = files as File[]
  if (uploads.some(file => file.size > 20 * 1024 * 1024) || uploads.reduce((size, file) => size + file.size, 0) > 100 * 1024 * 1024) throw new HttpError(413, '交付文件单个不能超过 20 MB，合计不能超过 100 MB。')
  let paths: unknown
  try { paths = JSON.parse(String(formData.get('paths') || 'null')) } catch { throw new HttpError(422, '交付文件路径格式无效。') }
  if (paths !== null && (!Array.isArray(paths) || paths.length !== uploads.length || paths.some(path => typeof path !== 'string'))) throw new HttpError(422, '交付文件路径与文件不匹配。')
  const uploadPaths = uploads.map((file, index) => deliveryRelativePath(Array.isArray(paths) ? paths[index] : file.name))
  if (new Set(uploadPaths).size !== uploadPaths.length) throw new HttpError(422, '交付文件包含重复路径，请整理后再提交。')
  const file = uploads[0] || null
  const route = (formData.get('route') as string) || ''
  const message = (formData.get('message') as string) || ''
  const form = (formData.get('form') as string) || ''
  const delegationId = String(formData.get('delegation_id') || '')
  const roomJobId = String(formData.get('room_job_id') || '')

  const task = requireTask(db, taskId, organizationId)
  requireTaskPermission(user, taskId)
  // A workstation-bound Runtime Host submits under its workstation identity;
  // a member delivering from the web supplies none and acts as themselves.
  const workstation = workstationId.trim() ? guardWorkstation(db, user.username, workstationId, organizationId) : null
  guardTaskAssignee(task, user.username)
  if (workstation) guardTaskTarget(db, task, workstation, organizationId)

  const roomJob = roomJobId ? db.select().from(teamRoomAgentJobs).where(and(eq(teamRoomAgentJobs.organizationId, organizationId), eq(teamRoomAgentJobs.id, roomJobId))).get() : null
  const teamWorkflow = requireTeamWorkflowAccess(user, task.run_id, organizationId)
  if (teamWorkflow && task.to_agent && !roomJobId) throw new HttpError(409, '流程智能体节点须由群内执行器提交成果。')
  if (roomJobId) {
    if (!roomJob || roomJob.taskId !== taskId || roomJob.agentId !== task.to_agent || roomJob.requestedByUserId !== user.id || workstation || delegationId) throw new HttpError(403, '群工作交付关联不匹配。')
    new RoomWorkService().assertJob(roomJob, false)
    const completed = roomJob.runId && db.select().from(runtimeRuns).where(and(eq(runtimeRuns.organizationId, organizationId), eq(runtimeRuns.id, roomJob.runId))).get()
    if (!completed || completed.state !== 'completed') throw new HttpError(409, '智能体尚未执行完成。')
    if (['submitted', 'acknowledged'].includes(task.status)) return c.json(taskToDict(task), 200)
    if (!new RoomWorkService().canDeliver(roomJob)) throw new HttpError(409, '正在等待协作成员返回结果。')
    if (!message.trim() || (file && file.size > 20 * 1024 * 1024)) throw new HttpError(422, '群工作成果无效或超过大小限制。')
  }

  const assistantService = new WorkAssistantService()
  const delegation = delegationId ? assistantService.owned(user, delegationId) : null
  let deliveryDigest: string | null = null
  const uploadBytes = await Promise.all(uploads.map(file => file.arrayBuffer().then(buffer => Buffer.from(buffer))))
  if (delegation) {
    if (delegation.taskId !== taskId || workstation) throw new HttpError(409, '私人助理交付与工作不匹配。')
    assistantService.source(user, delegation.workItemId, taskId, delegation.roomId, false)
    if (file && file.size > 20 * 1024 * 1024) throw new HttpError(413, '交付文件不能超过 20 MB。')
    deliveryDigest = createHash('sha256').update(JSON.stringify([message.trim(), route.trim(), form, uploadBytes.map((bytes, index) => [uploadPaths[index], createHash('sha256').update(bytes).digest('hex')])])).digest('hex')
    if (delegation.submittedAt) {
      if (delegation.deliveryDigest !== deliveryDigest) throw new HttpError(409, '这次交付已经提交，不能重复提交不同内容。')
      return c.json(taskToDict(task), 200)
    }
    assistantService.assertActive(user, delegation)
    if (!message.trim() && !uploads.length) throw new HttpError(422, '请填写处理说明或选择成果文件。')
  }

  const submittableStatuses = new Set(['running', 'claimed'])
  if (!submittableStatuses.has(task.status)) {
    throw new HttpError(409, `任务状态 ${task.status}，不可提交。`)
  }

  const run = loadRun(db, task.run_id, organizationId)
  if (run.status !== 'running') {
    throw new HttpError(409, `流程状态 ${run.status}，不可提交。`)
  }

  // Validate form values against station schema
  const graph: any = JSON.parse(run.snapshot_json)
  const station = graph.stations.find((s: any) => String(s.id) === task.station_id)
  const values = validateFormSubmission(station?.form_schema ?? null, form)

  // `outputs/` is the delivery boundary. Register files by Workspace path and
  // content hash; no upload or second physical copy is made.
  const taskSpace = !roomJob && run.workspace_id ? taskSpaceDir(
    String(run.workspace_id),
    `${String(run.def_id)}:${String(task.station_id)}`,
    String(station?.name || `工位-${String(task.station_id).slice(0, 8)}`),
  ) : null
  const workspaceDeliverables = !delegation && !roomJob && taskSpace ? await collectWorkspaceDeliverables(taskSpace) : []
  // These immutable blobs were captured by the authorized run, not supplied by the client.
  const roomReply = roomJob ? db.select().from(teamRoomMessages).where(and(
    eq(teamRoomMessages.organizationId, organizationId), eq(teamRoomMessages.roomId, roomJob.roomId),
    eq(teamRoomMessages.senderType, 'agent'), eq(teamRoomMessages.senderId, roomJob.agentId),
  )).orderBy(desc(teamRoomMessages.sequence)).all().find(row => JSON.parse(row.metadataJson || '{}').runtime_run_id === roomJob.runId) : null
  const roomDeliverables: RoomDeliverable[] = roomReply ? JSON.parse(roomReply.metadataJson || '{}').deliverables || [] : []
  if (roomJob && !file && !roomDeliverables.length) throw new HttpError(422, '群工作尚无可提交的成果。')

  // Read the deliverable bytes and store the blob before opening the
  // transaction: object-storage writes are async, and a content-addressed
  // blob left behind by a rolled-back submit is harmless.
  const storedDeliverables = await Promise.all(uploadBytes.map(async (bytes, index) => ({ name: uploadPaths[index], blob: await getBlobBackend().put('deliverable', uploadPaths[index], bytes) })))

  const submitted = getDatabase().transaction((tx) => {
    // Async storage above must not let a cancelled or already submitted task slip through.
    const currentTask = tx.select().from(tasksTable).where(eq(tasksTable.id, taskId)).get()
    const currentRun = tx.select().from(pipelineRuns).where(eq(pipelineRuns.id, task.run_id)).get()
    if (delegation) {
      const current = assistantService.owned(user, delegation.id)
      if (current.submittedAt) {
        if (current.deliveryDigest !== deliveryDigest) throw new HttpError(409, '这次交付已经提交。')
        return getAdapter(organizationId).getTask(taskId)!
      }
      assistantService.assertActive(user, current)
    }
    if (roomJob) new RoomWorkService().assertJob(roomJob)
    if (!currentTask || !['running', 'claimed'].includes(currentTask.status) || currentRun?.status !== 'running') throw new HttpError(409, '工作状态已经变化，请刷新后重试。')
    let blobRef = ''
    let artifactId = ''
    for (const { name, blob } of storedDeliverables) {
      ensureBlob(adapter, blob as any)
      const id = newId()
      if (!blobRef) { blobRef = blob.ref; artifactId = id }
      tx.insert(artifacts).values({ id, organizationId, blobRef: blob.ref, name, kind: 'deliverable', sourceType: 'task', sourceId: task.id, runId: task.run_id, taskId: task.id, createdBy: user.username,
        metadataJson: JSON.stringify({ original_name: name, sha256: blob.sha256, size: blob.size, ...(roomJob ? { room_job_id: roomJob.id, runtime_run_id: roomJob.runId } : {}) }), createdAt: nowIso() }).run()
    }
    const workspaceArtifactIds: string[] = []
    for (const output of roomDeliverables) {
      ensureBlob(adapter, output.blob as any)
      const id = newId()
      tx.insert(artifacts).values({
        id, organizationId, blobRef: output.blob.ref, name: output.name, kind: 'deliverable',
        sourceType: 'task', sourceId: task.id, runId: task.run_id, taskId: task.id, createdBy: user.username,
        metadataJson: JSON.stringify({ room_job_id: roomJob!.id, runtime_run_id: roomJob!.runId, original_name: output.name, sha256: output.blob.sha256, size: output.blob.size }), createdAt: nowIso(),
      }).run()
      if (output === roomDeliverables[0]) { blobRef = output.blob.ref; artifactId = id }
    }
    for (const output of workspaceDeliverables) {
      const workspaceArtifactId = newId()
      workspaceArtifactIds.push(workspaceArtifactId)
      tx.insert(artifacts).values({
        id: workspaceArtifactId,
        organizationId,
        blobRef: output.blobRef,
        name: output.name,
        kind: 'deliverable',
        sourceType: 'task',
        sourceId: task.id,
        runId: task.run_id,
        taskId: task.id,
        createdBy: user.username,
        metadataJson: JSON.stringify({
          storage: 'workspace',
          workspace_id: run.workspace_id,
          workspace_path: output.workspacePath,
          station_path: taskSpace!.stationFolder,
          output_path: output.relativePath,
          sha256: output.sha256,
          size: output.size,
          mtime: output.mtime,
          round: task.round,
          ...(output.sourcePath ? { copied_from: output.sourcePath } : {}),
        }),
        createdAt: nowIso(),
      }).run()
    }
    if (!blobRef && workspaceDeliverables[0]) blobRef = workspaceDeliverables[0].blobRef

    // Build task updates
    const taskUpdates: Record<string, any> = {
      status: 'submitted',
      message: message.trim(),
      updatedAt: nowIso(),
    }

    if (blobRef) {
      taskUpdates.deliverableRef = blobRef
    }

    // Route from form values overrides the route parameter
    if ('route' in values) {
      taskUpdates.route = String(values.route).trim()
    } else {
      taskUpdates.route = route.trim()
    }

    taskUpdates.formValuesJson = JSON.stringify(values)

    tx.update(tasksTable).set(taskUpdates)
      .where(and(eq(tasksTable.id, taskId), eq(tasksTable.organizationId, organizationId))).run()
    new WorkItemService().updateStateForRun(organizationId, task.run_id, 'review', tx)
    if (delegation) tx.update(workAssistantDelegations).set({ deliveryDigest, submittedAt: nowIso() }).where(eq(workAssistantDelegations.id, delegation.id)).run()

    // Merge form values into run variables
    if (Object.keys(values).length > 0) {
      const merged = parseVariablesJson(run.variables_json)
      Object.assign(merged, values)
      const now = nowIso()
      tx.update(pipelineRuns)
        .set({ variablesJson: JSON.stringify(merged), updatedAt: now })
        .where(and(eq(pipelineRuns.id, task.run_id), eq(pipelineRuns.organizationId, organizationId)))
        .run()
    }

    // Audit event
    const payload: Record<string, unknown> = {
      blob: blobRef ? { ref: blobRef, artifact_id: artifactId || workspaceArtifactIds[0] || null } : null,
      workspace_deliverables: workspaceDeliverables.map((output, index) => ({
        artifact_id: workspaceArtifactIds[index],
        path: output.workspacePath,
        sha256: output.sha256,
        size: output.size,
      })),
      route: taskUpdates.route,
      form: values,
    }
    if (Object.keys(values).length > 0) {
      const updatedRun = tx.select().from(pipelineRuns)
        .where(and(eq(pipelineRuns.id, task.run_id), eq(pipelineRuns.organizationId, organizationId))).get()
      payload.variables = parseVariablesJson(updatedRun?.variablesJson)
    }

    recordEvent(getAdapter(organizationId), user.username, workstationId, 'task.submitted', 'task', task.id, payload, tx)
    recordTransition(tx, organizationId, { runId: task.run_id, fromTaskId: task.id, toTaskId: task.id, kind: 'submit', actorUser: user.username, actorWorkstation: workstationId, round: task.round, metadata: { deliverable_ref: blobRef } })

    return getAdapter(organizationId).getTask(taskId)!
  })

  const publication = await publishWorkDelivery(organizationId, task.run_id, taskId, user.username, message, roomReply)
  await emitTaskEvent(organizationId, submitted, 'task.submitted')

  return c.json({ ...taskToDict(submitted), publication_errors: publication || [] }, 201)
})

// ---------------------------------------------------------------------------
// Acknowledge
// ---------------------------------------------------------------------------

router.post('/:id/acknowledge', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const adapter = getAdapter(organizationId)
  const taskId = c.req.param('id')
  const body = await c.req.json<{ workstation_id?: string; message?: string }>()

  const workstationId = body.workstation_id ?? ''

  const task = requireTask(db, taskId, organizationId)
  requireRunPermission(user, task.run_id)

  if (workstationId) {
    guardWorkstation(db, user.username, workstationId, organizationId)
  }

  if (task.status !== 'submitted') {
    throw new HttpError(409, `任务状态 ${task.status}，不可确认。`)
  }

  const run = loadRun(db, task.run_id, organizationId)

  const reviewPlan = reviewPlanForTask(run, task)
  if (requireTeamWorkflowAccess(user, run.id, organizationId) && task.to_agent && !new RoomWorkService().completedWorkflowDelivery(run.id, task.id)) throw new HttpError(409, '智能体节点尚未完成有效交付。')
  if (!reviewPlan.reviewers.includes(user.username)) {
    throw new HttpError(403, `该交付应由下游 ${reviewPlan.reviewers.join('、') || '负责人'} 验收。`)
  }

  const graph = JSON.parse(run.snapshot_json) as { stations?: Array<Record<string, unknown>> }
  const station = graph.stations?.find((item) => String(item.id) === task.station_id)
  const approvalPolicy = String(station?.type || '') === 'approval_task'
    ? (station?.approval_policy ?? {}) as { mode?: 'any' | 'all'; approvers?: unknown }
    : null

  if (approvalPolicy) {
    const approvers = Array.isArray(approvalPolicy.approvers) && approvalPolicy.approvers.length > 0
      ? approvalPolicy.approvers.map((item) => String(item))
      : [String(station?.actor_user || task.to_user)]
    if (!approvers.includes(user.username)) {
      throw new HttpError(403, '当前用户不是该审批节点的审批人。')
    }
    const required = approvalPolicy.mode === 'any' ? 1 : approvers.length
    const approval = getDatabase().transaction((tx) => {
      const existing = tx.select().from(taskApprovals).where(and(
        eq(taskApprovals.organizationId, organizationId),
        eq(taskApprovals.taskId, task.id),
        eq(taskApprovals.approver, user.username),
      )).get()
      if (!existing) {
        tx.insert(taskApprovals).values({
          id: newId(),
          organizationId,
          taskId: task.id,
          approver: user.username,
          decision: 'approved',
          comment: body.message ?? '',
          createdAt: nowIso(),
        }).run()
      }
      const approvals = tx.select().from(taskApprovals).where(and(
        eq(taskApprovals.organizationId, organizationId),
        eq(taskApprovals.taskId, task.id),
        eq(taskApprovals.decision, 'approved'),
      )).all()
      const approvedBy = approvals.map((item: any) => item.approver)
      const complete = approvedBy.filter((item) => approvers.includes(item)).length >= required
      recordEvent(adapter, user.username, workstationId, complete ? 'approval.completed' : 'approval.recorded', 'task', task.id, {
        decision: 'approved',
        approver: user.username,
        approved_by: approvedBy,
        required,
        complete,
      }, tx)
      return { approvedBy, complete }
    })
    if (!approval.complete) {
      await emitTaskEvent(organizationId, task, 'approval.recorded', { approved_by: approval.approvedBy, required, complete: false })
      return c.json({ ...taskToDict(task), approval: { mode: approvalPolicy.mode === 'any' ? 'any' : 'all', approved_by: approval.approvedBy, required, complete: false } })
    }
  }

  // State change, graph advancement, audit, and outbox commit atomically.
  const outcome = getDatabase().transaction((tx) => {
    const acknowledged = tx.update(tasksTable)
      .set({ status: 'acknowledged', updatedAt: nowIso() })
      .where(and(eq(tasksTable.id, taskId), eq(tasksTable.organizationId, organizationId), eq(tasksTable.status, 'submitted')))
      .run()
    if (Number(acknowledged.changes) !== 1) throw new HttpError(409, '任务已被确认或状态已变化，请刷新后重试。')

    const freshTask = getAdapter(organizationId).getTask(taskId)!
    const activated = advanceGraph(adapter, run, freshTask, freshTask.route)
    const loopPolicy = (JSON.parse(run.snapshot_json) as { loop_policy?: { max_rounds?: number } }).loop_policy

    if (run.loop_limit_reached) {
      recordEvent(adapter, user.username, workstationId, 'run.loop_limit_reached', 'pipeline_run', run.id, {
        station_id: run.loop_limit_station_id,
        round: run.loop_limit_round,
        max_rounds: loopPolicy?.max_rounds ?? null,
        task_id: freshTask.id,
        action: 'completed',
      }, tx)
      recordTransition(tx, organizationId, {
        runId: task.run_id,
        fromTaskId: freshTask.id,
        kind: 'loop_limit',
        reason: '受控循环达到轮数上限，停止重复并正常完成',
        actorUser: user.username,
        actorWorkstation: workstationId,
        round: freshTask.round,
        metadata: { station_id: run.loop_limit_station_id, max_rounds: loopPolicy?.max_rounds ?? null },
      })
    }

    if (run.loop_blocked) {
      recordEvent(adapter, user.username, workstationId, 'run.loop_limit_reached', 'pipeline_run', run.id, {
        station_id: run.loop_blocked_station_id,
        round: run.loop_blocked_round,
        max_rounds: loopPolicy?.max_rounds ?? null,
        task_id: freshTask.id,
        action: 'paused',
      }, tx)
      recordTransition(tx, organizationId, {
        runId: task.run_id,
        fromTaskId: freshTask.id,
        kind: 'loop_limit',
        reason: '受控循环达到轮次上限，流程已暂停，等待人工处理',
        actorUser: user.username,
        actorWorkstation: workstationId,
        round: freshTask.round,
        metadata: { station_id: run.loop_blocked_station_id, max_rounds: loopPolicy?.max_rounds ?? null },
      })
    }

    recordEvent(adapter, user.username, workstationId, 'task.acknowledged', 'task', task.id, {
      route: freshTask.route,
      activated: activated.map((t: any) => ({ task_id: t.id, station_id: t.station_id })),
      graph: JSON.parse(run.snapshot_json),
    }, tx)
    if (activated.length === 0 && !run.loop_blocked) {
      recordTransition(tx, organizationId, { runId: task.run_id, fromTaskId: freshTask.id, kind: 'complete', actorUser: user.username, actorWorkstation: workstationId, round: freshTask.round })
    } else {
      for (const next of activated) recordTransition(tx, organizationId, { runId: task.run_id, fromTaskId: freshTask.id, toTaskId: next.id, kind: 'advance', actorUser: user.username, actorWorkstation: workstationId, round: next.round, metadata: { route: freshTask.route } })
    }

    if (run.loop_blocked) {
      tx.update(pipelineRuns)
        .set({ status: 'paused', updatedAt: run.updated_at ?? nowIso() })
        .where(and(eq(pipelineRuns.id, run.id), eq(pipelineRuns.organizationId, organizationId)))
        .run()
    } else if (runIsDone(adapter, run)) {
      tx.update(pipelineRuns)
        .set({ status: 'done', updatedAt: nowIso() })
        .where(and(eq(pipelineRuns.id, run.id), eq(pipelineRuns.organizationId, organizationId)))
        .run()
      recordEvent(adapter, user.username, workstationId, 'run.done', 'pipeline_run', run.id, {
        graph: JSON.parse(run.snapshot_json),
      }, tx)
    } else {
      tx.update(pipelineRuns)
        .set({ updatedAt: nowIso() })
        .where(and(eq(pipelineRuns.id, run.id), eq(pipelineRuns.organizationId, organizationId)))
        .run()
    }

    const updatedRun = tx.select().from(pipelineRuns)
      .where(and(eq(pipelineRuns.id, run.id), eq(pipelineRuns.organizationId, organizationId))).get()!
    new WorkItemService().updateStateForRun(organizationId, run.id, updatedRun.status === 'done' ? 'completed' : updatedRun.status === 'paused' ? 'waiting' : 'active', tx)
    for (const next of activated) notifyTaskAssignment(next, organizationId)

    return { freshTask, activated, updatedRun }
  })

  await emitTaskEvent(organizationId, outcome.freshTask, 'task.acknowledged', { activated: outcome.activated.map((t: any) => t.id), run_status: outcome.updatedRun.status })
  await Promise.all(outcome.activated.map((t: any) => emitTaskEvent(organizationId, t, 'task.assigned')))
  await emitRunEvent(
    organizationId,
    outcome.updatedRun,
    outcome.updatedRun.status === 'done' ? 'run.done' : outcome.updatedRun.status === 'paused' ? 'run.paused' : 'run.updated',
  )

  return c.json({ ...taskToDict(outcome.freshTask), run_status: outcome.updatedRun.status })
})

// Manual wake-up for a durable wait activity. Timer wake-up will reuse this
// transition path once the scheduler is introduced.
router.post('/:id/wake', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const adapter = getAdapter(organizationId)
  const taskId = c.req.param('id')
  const body = await c.req.json<{ workstation_id?: string; reason?: string }>()
  const workstationId = body.workstation_id ?? ''
  const task = requireTask(db, taskId, organizationId)
  requireRunPermission(user, task.run_id, 'manage')
  if (workstationId) guardWorkstation(db, user.username, workstationId, organizationId)

  const run = loadRun(db, task.run_id, organizationId)
  const graph = JSON.parse(run.snapshot_json) as { stations?: Array<Record<string, unknown>> }
  const station = graph.stations?.find((item) => String(item.id) === task.station_id)
  if (String(station?.type || '') !== 'wait_task') throw new HttpError(409, '只有等待节点可以被唤醒。')
  if (!['pending', 'claimed', 'running'].includes(task.status)) throw new HttpError(409, `任务状态 ${task.status}，不可唤醒。`)

  const { freshTask, activated, updatedRun } = getDatabase().transaction((tx) => {
    const acknowledged = tx.update(tasksTable).set({ status: 'acknowledged', updatedAt: nowIso() })
      .where(and(
        eq(tasksTable.id, taskId),
        eq(tasksTable.organizationId, organizationId),
        inArray(tasksTable.status, ['pending', 'claimed', 'running']),
      )).run()
    if (Number(acknowledged.changes) !== 1) throw new HttpError(409, '等待任务已被唤醒或状态已变化，请刷新后重试。')
    const wokenTask = getAdapter(organizationId).getTask(taskId)!
    const activatedTasks = advanceGraph(adapter, run, wokenTask, wokenTask.route)
    recordEvent(adapter, user.username, workstationId, 'task.wait_woken', 'task', task.id, {
      reason: String(body.reason || 'manual_wakeup').slice(0, 500),
      activated: activatedTasks.map((item) => item.id),
    }, tx)
    recordTransition(tx, organizationId, {
      runId: task.run_id,
      fromTaskId: wokenTask.id,
      kind: 'wait_wakeup',
      reason: String(body.reason || 'manual_wakeup').slice(0, 500),
      actorUser: user.username,
      actorWorkstation: workstationId,
      round: wokenTask.round,
    })
    for (const next of activatedTasks) recordTransition(tx, organizationId, {
      runId: task.run_id,
      fromTaskId: wokenTask.id,
      toTaskId: next.id,
      kind: 'advance',
      actorUser: user.username,
      actorWorkstation: workstationId,
      round: next.round,
    })

    const done = runIsDone(adapter, run)
    tx.update(pipelineRuns).set({ status: done ? 'done' : run.status, updatedAt: nowIso() })
      .where(and(eq(pipelineRuns.id, run.id), eq(pipelineRuns.organizationId, organizationId))).run()
    const runRow = tx.select().from(pipelineRuns)
      .where(and(eq(pipelineRuns.id, run.id), eq(pipelineRuns.organizationId, organizationId))).get()!
    for (const next of activatedTasks) notifyTaskAssignment(next, organizationId)
    return { freshTask: wokenTask, activated: activatedTasks, updatedRun: runRow }
  })
  await emitTaskEvent(organizationId, freshTask, 'task.wait_woken', { activated: activated.map((item) => item.id), run_status: updatedRun.status })
  await Promise.all(activated.map((item) => emitTaskEvent(organizationId, item, 'task.assigned')))
  await emitRunEvent(organizationId, updatedRun, updatedRun.status === 'done' ? 'run.done' : 'run.updated')
  return c.json({ ...taskToDict(freshTask), run_status: updatedRun.status }, 200)
})

// ---------------------------------------------------------------------------
// Reject
// ---------------------------------------------------------------------------

router.post('/:id/reject', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const adapter = getAdapter(organizationId)
  const taskId = c.req.param('id')
  const body = await c.req.json<{ workstation_id?: string; message?: string }>()

  const workstationId = body.workstation_id ?? ''
  const rejectMessage = body.message ?? ''

  const task = requireTask(db, taskId, organizationId)
  requireRunPermission(user, task.run_id)

  if (workstationId) {
    guardWorkstation(db, user.username, workstationId, organizationId)
  }

  const rejectableStatuses = new Set(['submitted'])
  if (!rejectableStatuses.has(task.status)) {
    throw new HttpError(409, `任务状态 ${task.status}，不可打回。`)
  }

  const run = loadRun(db, task.run_id, organizationId)
  const reviewPlan = reviewPlanForTask(run, task)
  if (!reviewPlan.reviewers.includes(user.username)) {
    throw new HttpError(403, `该交付应由下游 ${reviewPlan.reviewers.join('、') || '负责人'} 验收。`)
  }
  const graph: any = JSON.parse(run.snapshot_json)
  const station = graph.stations.find((s: any) => String(s.id) === task.station_id)

  const oldStatus = task.status
  const rejectNote = rejectMessage ? `\n[打回] ${rejectMessage}` : ''
  const teamWorkflow = requireTeamWorkflowAccess(user, run.id, organizationId)
  // A Team approval reviews its sole producer. Rework that producer, preserving
  // the rejected approval and every prior artifact; its next delivery reopens review.
  const reworkStation = teamWorkflow && station?.type === 'approval_task'
    ? graph.stations.find((candidate: any) => candidate.id === graph.edges.find((edge: any) => edge.to === station.id)?.from)
    : station

  const { updatedTask, rework } = getDatabase().transaction((tx) => {
    // Mark rejected
    const rejected = tx.update(tasksTable)
      .set({
        status: 'rejected',
        message: (task.message || '') + rejectNote,
        updatedAt: nowIso(),
      })
      .where(and(eq(tasksTable.id, taskId), eq(tasksTable.organizationId, organizationId), eq(tasksTable.status, 'submitted')))
      .run()
    if (!rejected.changes) throw new HttpError(409, '交付状态已变化，请刷新后重试。')
    new WorkItemService().updateStateForRun(organizationId, task.run_id, 'active', tx)

    // Create rework task at round+1
    let reworkTask: any = null
    if (reworkStation != null) {
      const round = latestRound(adapter, run.id, reworkStation.id)
      reworkTask = createTask(adapter, run, reworkStation, round + 1)
      const work = tx.select().from(workItems).where(and(eq(workItems.organizationId, organizationId), eq(workItems.processRunId, run.id))).get()
      const link = work && tx.select().from(teamRoomWorkItems).where(and(eq(teamRoomWorkItems.organizationId, organizationId), eq(teamRoomWorkItems.workItemId, work.id))).get()
      // Self-created human work is handled in Team without a workstation.
      const directHumanRework = work?.source === 'self_created' && !reworkTask.to_agent && Boolean(reworkTask.to_user)
      tx.update(tasksTable).set({
        message: rejectMessage, hint: `${teamWorkflow && station?.type === 'approval_task' ? reworkStation.hint || '' : task.hint || ''}\n修改要求：${rejectMessage}`,
        ...(directHumanRework ? { status: 'running' as const, updatedAt: nowIso() } : {}),
      }).where(and(eq(tasksTable.id, reworkTask.id), eq(tasksTable.organizationId, organizationId))).run()
      reworkTask = adapter.getTask(reworkTask.id)
      if (link && work?.source === 'self_created' && reworkTask.to_agent) new RoomWorkService().enqueue(user, link.roomId, reworkTask.id)
    }

    recordEvent(getAdapter(organizationId), user.username, workstationId, 'task.rejected', 'task', task.id, {
      from_status: oldStatus,
      rework_task_id: reworkTask?.id ?? null,
    }, tx)
    recordTransition(tx, organizationId, { runId: task.run_id, fromTaskId: task.id, toTaskId: reworkTask?.id ?? null, kind: 'rework', reason: rejectMessage, actorUser: user.username, actorWorkstation: workstationId, round: reworkTask?.round ?? task.round + 1 })

    return { updatedTask: getAdapter(organizationId).getTask(taskId)!, rework: reworkTask }
  })

  await emitTaskEvent(organizationId, updatedTask, 'task.rejected', { rework_task_id: rework?.id ?? null })
  if (rework) { notifyTaskAssignment(rework, organizationId, 'task_rework'); await emitTaskEvent(organizationId, rework, 'task.assigned') }

  return c.json({
    rejected: taskToDict(updatedTask),
    rework_task: rework ? taskToDict(rework) : null,
  })
})

router.get('/:id/artifacts', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const task = requireTask(db, c.req.param('id'), organizationId)
  requireTaskPermission(user, task.id)
  const rows = db.select().from(artifacts).where(and(
    eq(artifacts.organizationId, organizationId),
    eq(artifacts.taskId, task.id),
  )).orderBy(desc(artifacts.createdAt)).all()
  return c.json({
    run_id: task.run_id,
    task_id: task.id,
    items: rows.map((artifact: any) => ({
      id: artifact.id,
      blob_ref: artifact.blobRef,
      name: artifact.name,
      kind: artifact.kind,
      source_type: artifact.sourceType,
      source_id: artifact.sourceId,
      run_id: artifact.runId,
      task_id: artifact.taskId,
      agent_run_id: artifact.agentRunId,
      created_by: artifact.createdBy || '',
      metadata: JSON.parse(artifact.metadataJson || '{}'),
      created_at: artifact.createdAt,
    })),
  })
})

export default router
