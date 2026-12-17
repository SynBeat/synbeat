/**
 * Pipeline routes — defs + runs.
 */

import { Hono } from 'hono'
import { getDatabase } from '@synbeat/core'
import { artifacts, memberships, pipelineDefs, pipelineRuns, tasks, events, taskTransitions, taskApprovals, nodeActivations, edgeTraversals, runs as runtimeRuns, users, workspaceMembers, workItemMessages, workItemReadCursors, workItems, workspaces } from '@synbeat/core'
import { eq, and, desc, asc, inArray, isNull, like } from 'drizzle-orm'
import { authorizeWorkspace, pipelineParticipantUsernames, requireRunPermission, requireUser, requireWorkspacePermission, organizationIdForUser } from '../middleware/auth.js'
import type { AuthUserRow } from '@synbeat/core'
import {
  HttpError,
  validateGraph,
  applyRunStatus,
  createRunFromDef,
  startRun,
  advanceGraph,
  runIsDone,
  runToDict,
  taskToDict,
  stationIsTask,
  latestRound,
  createTask,
  recordEvent,
  newId,
  nowIso,
  type PipelineGraph,
  type HubDatabase,
} from '@synbeat/core'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { emitTaskEvent, emitRunEvent } from '../ws/hub.js'
import { notifyTaskAssignment, notifyWorkItemMessage } from '../notifications.js'
import { runtimeLifecycle } from '../services/runtimeLifecycleService.js'
import { WorkItemService } from '../services/workItemService.js'
import { taskWithReview } from '../deliveryReview.js'

const router = new Hono()

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Constructed per call — a cached adapter would outlive database re-initialization.
function getAdapter(organizationId = ''): HubDatabaseAdapter {
  return new HubDatabaseAdapter(getDatabase(), organizationId || null)
}

function guardDefOwner(def: any, user: AuthUserRow): void {
  const createdBy = def.createdBy ?? def.created_by
  if (createdBy !== user.username && user.role !== 'admin') {
    throw new HttpError(403, '只有创建者或 admin 可修改流程')
  }
}

function guardRunOwner(run: any, user: AuthUserRow): void {
  requireRunPermission(user, String(run.id), 'manage')
}

function requireDefinitionParticipants(organizationId: string, workspaceId: string, snapshotJson: string): void {
  const usernames = pipelineParticipantUsernames(snapshotJson)
  if (!usernames.length) return
  const db = getDatabase()
  const workspace = db.select().from(workspaces).where(and(
    eq(workspaces.id, workspaceId),
    eq(workspaces.organizationId, organizationId),
  )).get()
  const organizationWide = workspace?.visibility === 'organization'
  const userRows = db.select().from(users).where(inArray(users.username, usernames)).all()
  const valid = new Set<string>()
  for (const participant of userRows) {
    const organizationMember = db.select({ id: memberships.id }).from(memberships).where(and(
      eq(memberships.organizationId, organizationId),
      eq(memberships.userId, participant.id),
      eq(memberships.status, 'active'),
    )).get()
    const workspaceMember = db.select({ id: workspaceMembers.id }).from(workspaceMembers).where(and(
      eq(workspaceMembers.organizationId, organizationId),
      eq(workspaceMembers.workspaceId, workspaceId),
      eq(workspaceMembers.userId, participant.id),
      eq(workspaceMembers.status, 'active'),
    )).get()
    if (organizationMember && (organizationWide || workspaceMember)) valid.add(participant.username)
  }
  const missing = usernames.filter((username) => !valid.has(username))
  if (missing.length) {
    throw new HttpError(422, `以下负责人尚未加入当前 Workspace：${missing.join('、')}。请先邀请并等待对方接受。`)
  }
}

function defDetail(d: any): Record<string, unknown> {
  const graph: PipelineGraph = JSON.parse(d.stationsGraphJson ?? d.stations_graph_json)
  return {
    id: d.id,
    name: d.name,
    version: d.version,
    stations_graph: graph,
    created_by: d.createdBy ?? d.created_by,
    created_at: (d.createdAt ?? d.created_at)
      ? new Date(d.createdAt ?? d.created_at).toISOString()
      : null,
    updated_at: (d.updatedAt ?? d.updated_at)
      ? new Date(d.updatedAt ?? d.updated_at).toISOString()
      : null,
  }
}

/** Drizzle rows are camelCase; runToDict speaks the engine's snake_case. Route
 * responses that read pipelineRuns directly must convert first, or clients get
 * undefined def_id/created_at fields (which crashed the web UI). */
function drizzleRunToEngine(row: any) {
  return {
    ...row,
    def_id: row.defId,
    workspace_id: row.workspaceId,
    def_version: row.defVersion,
    run_version: row.runVersion,
    snapshot_json: row.snapshotJson,
    variables_json: row.variablesJson,
    archived_at: row.archivedAt,
    deleted_at: row.deletedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

// ---------------------------------------------------------------------------
// Pipeline Defs
// ---------------------------------------------------------------------------

router.get('/defs', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const name = c.req.query('name') || undefined

  let query = db.select().from(pipelineDefs)
    .where(eq(pipelineDefs.organizationId, organizationId))
    .orderBy(desc(pipelineDefs.updatedAt))
  if (name) {
    query = db.select().from(pipelineDefs)
      .where(and(eq(pipelineDefs.organizationId, organizationId), like(pipelineDefs.name, `%${name}%`)))
      .orderBy(desc(pipelineDefs.updatedAt)) as any
  }

  const defs = query.all()

  return c.json({
    items: defs.map((d: any) => {
      const graph: PipelineGraph = JSON.parse(d.stationsGraphJson)
      return {
        id: d.id,
        name: d.name,
        version: d.version,
        station_count: graph.stations.filter((s: any) => stationIsTask(s)).length,
        created_by: d.createdBy,
        updated_at: d.updatedAt ? new Date(d.updatedAt).toISOString() : null,
      }
    }),
  })
})

router.post('/defs', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const body = await c.req.json<{ name: string; stations_graph: Record<string, unknown> }>()

  if (!body.name || body.name.trim().length === 0) {
    throw new HttpError(422, 'name 不能为空')
  }
  validateGraph(body.stations_graph)

  const now = nowIso()
  const id = newId()

  db.insert(pipelineDefs).values({
    id,
    organizationId,
    name: body.name.trim(),
    version: 1,
    stationsGraphJson: JSON.stringify(body.stations_graph),
    createdBy: user.username,
    createdAt: now,
    updatedAt: now,
  }).run()

  const definition = db.select().from(pipelineDefs)
    .where(and(eq(pipelineDefs.id, id), eq(pipelineDefs.organizationId, organizationId))).get()!

  recordEvent(getAdapter(organizationId), user.username, '', 'def.created', 'pipeline_def', id, {
    name: body.name.trim(),
    version: 1,
    graph: body.stations_graph,
  })

  return c.json(defDetail(definition), 201)
})

router.get('/defs/:id', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const defId = c.req.param('id')

  const definition = db.select().from(pipelineDefs)
    .where(and(eq(pipelineDefs.id, defId), eq(pipelineDefs.organizationId, organizationId))).get()
  if (!definition) {
    throw new HttpError(404, '流程定义不存在')
  }
  return c.json(defDetail(definition))
})

router.patch('/defs/:id', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const defId = c.req.param('id')
  const body = await c.req.json<{ name: string; stations_graph: Record<string, unknown> }>()

  const definition = db.select().from(pipelineDefs)
    .where(and(eq(pipelineDefs.id, defId), eq(pipelineDefs.organizationId, organizationId))).get()
  if (!definition) {
    throw new HttpError(404, '流程定义不存在')
  }
  guardDefOwner(definition, user)

  if (!body.name || body.name.trim().length === 0) {
    throw new HttpError(422, 'name 不能为空')
  }
  validateGraph(body.stations_graph)

  const oldVersion = (definition as any).version
  const newVersion = oldVersion + 1

  db.update(pipelineDefs)
    .set({
      name: body.name.trim(),
      version: newVersion,
      stationsGraphJson: JSON.stringify(body.stations_graph),
      updatedAt: nowIso(),
    })
    .where(and(eq(pipelineDefs.id, defId), eq(pipelineDefs.organizationId, organizationId)))
    .run()

  recordEvent(getAdapter(organizationId), user.username, '', 'def.updated', 'pipeline_def', defId, {
    old_version: oldVersion,
    new_version: newVersion,
    graph: body.stations_graph,
  })

  const updated = db.select().from(pipelineDefs)
    .where(and(eq(pipelineDefs.id, defId), eq(pipelineDefs.organizationId, organizationId))).get()!
  return c.json(defDetail(updated))
})

router.delete('/defs/:id', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const defId = c.req.param('id')

  const definition = db.select().from(pipelineDefs)
    .where(and(eq(pipelineDefs.id, defId), eq(pipelineDefs.organizationId, organizationId))).get()
  if (!definition) {
    throw new HttpError(404, '流程定义不存在')
  }
  guardDefOwner(definition, user)

  // Instances are managed through their definition's row in the pipeline
  // dialog — orphaned instances would have no management entry. Deleting a
  // definition therefore cascades: every instance is soft-deleted (execution,
  // conversation, and audit records stay in the database) together with its
  // Work Item. Live instances must be cancelled first.
  const runRows = db.select().from(pipelineRuns)
    .where(and(eq(pipelineRuns.defId, defId), eq(pipelineRuns.organizationId, organizationId))).all()
  const activeRuns = runRows.filter((run) => ['running', 'paused'].includes(run.status))
  if (activeRuns.length) {
    throw new HttpError(409, `还有 ${activeRuns.length} 个实例在运行或暂停，请先取消或等待结束后再删除流水线。`)
  }

  const now = nowIso()
  getDatabase().transaction((tx) => {
    for (const run of runRows) {
      tx.update(pipelineRuns)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(eq(pipelineRuns.id, run.id), eq(pipelineRuns.organizationId, organizationId)))
        .run()
      tx.update(workItems)
        .set({ archivedAt: now, updatedAt: now })
        .where(and(eq(workItems.processRunId, run.id), eq(workItems.organizationId, organizationId)))
        .run()
    }
    tx.delete(pipelineDefs).where(and(eq(pipelineDefs.id, defId), eq(pipelineDefs.organizationId, organizationId))).run()
    recordEvent(getAdapter(organizationId), user.username, '', 'def.deleted', 'pipeline_def', defId, {
      name: (definition as any).name,
      version: (definition as any).version,
      deleted_run_count: runRows.length,
    }, tx)
  })

  return c.json({ ok: true, deleted_runs: runRows.length })
})

// ---------------------------------------------------------------------------
// Pipeline Runs
// ---------------------------------------------------------------------------

router.post('/defs/:id/runs', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const adapter = getAdapter(organizationId)
  const defId = c.req.param('id')
  const body = await c.req.json<{ workspace_id?: string }>().catch(() => ({} as { workspace_id?: string }))
  const workspaceId = String(body.workspace_id || '').trim()

  const definition = db.select().from(pipelineDefs)
    .where(and(eq(pipelineDefs.id, defId), eq(pipelineDefs.organizationId, organizationId))).get()
  if (!definition) {
    throw new HttpError(404, '流程定义不存在')
  }
  guardDefOwner(definition, user)
  if (!workspaceId) throw new HttpError(422, 'workspace_id is required')
  requireWorkspacePermission(user, workspaceId, 'participate')
  requireDefinitionParticipants(organizationId, workspaceId, definition.stationsGraphJson)

  // Convert drizzle camelCase row to engine snake_case PipelineDefRow.
  const defRow = {
    id: definition.id,
    name: definition.name,
    version: definition.version,
    stations_graph_json: definition.stationsGraphJson,
    created_by: definition.createdBy,
    created_at: definition.createdAt,
    updated_at: definition.updatedAt,
  }

  const { run, workItem } = getDatabase().transaction((tx) => {
    const createdRun = createRunFromDef(adapter, defRow as any, user.username, workspaceId)
    const item = new WorkItemService().create({ organizationId, workspaceId, processRunId: createdRun.id, title: definition.name, creator: user.username, creatorUserId: user.id })
    recordEvent(getAdapter(organizationId), user.username, '', 'run.created', 'pipeline_run', createdRun.id, {
      def_id: (definition as any).id,
      def_version: (definition as any).version,
      workspace_id: workspaceId,
    }, tx)
    return { run: createdRun, workItem: item }
  })

  return c.json({ ...runToDict(run as any, true), work_item_id: workItem.id }, 201)
})

router.get('/runs', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()

  const defId = c.req.query('def_id') || undefined
  const status = c.req.query('status') || undefined
  const includeArchived = c.req.query('include_archived') === 'true'

  const conditions: any[] = [eq(pipelineRuns.organizationId, organizationId), isNull(pipelineRuns.deletedAt)]
  if (!includeArchived) conditions.push(isNull(pipelineRuns.archivedAt))
  if (defId) conditions.push(eq(pipelineRuns.defId, defId))
  if (status) conditions.push(eq(pipelineRuns.status, status as any))

  const runs = db
    .select()
    .from(pipelineRuns)
    .where(and(...conditions))
    .orderBy(desc(pipelineRuns.updatedAt))
    .all()
    .filter((run) => {
      if (!run.workspaceId) return run.creator === user.username
      const authorization = authorizeWorkspace(user, run.workspaceId)
      if (!authorization) return false
      if (authorization.permission === 'manage' || run.creator === user.username) return true
      try { requireRunPermission(user, run.id); return true } catch { return false }
    })
  const runIds = runs.map((run) => run.id)
  const itemRows = runIds.length ? db.select({ id: workItems.id, processRunId: workItems.processRunId }).from(workItems).where(and(
    eq(workItems.organizationId, organizationId),
    inArray(workItems.processRunId, runIds),
  )).all() : []
  const workItemByRun = new Map(itemRows.map((item) => [item.processRunId, item.id]))

  return c.json({ items: runs.map((r: any) => ({ ...runToDict(drizzleRunToEngine(r)), work_item_id: workItemByRun.get(r.id) ?? null })) })
})

router.get('/runs/:id', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const runId = c.req.param('id')

  const run = getAdapter(organizationId).getRun(runId)
  if (!run) {
    throw new HttpError(404, '流程实例不存在')
  }
  requireRunPermission(user, runId)

  const taskRows = getAdapter(organizationId)
    .queryTasks({ runId })
    .sort((a: any, b: any) => a.round - b.round || a.station_id.localeCompare(b.station_id))

  const workItem = db.select({ id: workItems.id }).from(workItems).where(and(
    eq(workItems.organizationId, organizationId),
    eq(workItems.processRunId, runId),
  )).get()
  return c.json({
    ...runToDict(run as any, true),
    work_item_id: workItem?.id ?? null,
    tasks: taskRows.map((task: any) => taskWithReview(task, run, user.username)),
  })
})

router.get('/runs/:id/runtime-state', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const runId = c.req.param('id')
  const adapter = getAdapter(organizationId)
  const run = adapter.getRun(runId)
  if (!run) throw new HttpError(404, '流程实例不存在')
  requireRunPermission(user, runId)

  const graph = JSON.parse(run.snapshot_json) as PipelineGraph
  const taskRows = db.select().from(tasks).where(and(
    eq(tasks.organizationId, organizationId),
    eq(tasks.runId, runId),
  )).orderBy(asc(tasks.createdAt)).all() as any[]
  const taskIds = taskRows.map((task) => task.id)
  const activationRows = db.select().from(nodeActivations).where(and(
    eq(nodeActivations.organizationId, organizationId),
    eq(nodeActivations.runId, runId),
  )).orderBy(asc(nodeActivations.sequence)).all() as any[]
  const traversalRows = db.select().from(edgeTraversals).where(and(
    eq(edgeTraversals.organizationId, organizationId),
    eq(edgeTraversals.runId, runId),
  )).orderBy(asc(edgeTraversals.sequence)).all() as any[]
  const approvalRows = taskIds.length > 0
    ? db.select().from(taskApprovals).where(and(
      eq(taskApprovals.organizationId, organizationId),
      inArray(taskApprovals.taskId, taskIds),
    )).orderBy(asc(taskApprovals.createdAt)).all() as any[]
    : []
  const agentRunRows = taskIds.length > 0
    ? db.select().from(runtimeRuns).where(and(
      eq(runtimeRuns.organizationId, organizationId),
      inArray(runtimeRuns.taskId, taskIds),
    )).orderBy(asc(runtimeRuns.startedAt)).all() as any[]
    : []

  const taskState = (status: string): string => {
    if (status === 'acknowledged') return 'completed'
    if (status === 'rejected') return 'failed'
    if (status === 'pending') return 'pending'
    return status
  }
  const safeJson = (raw: string | null | undefined): Record<string, unknown> => {
    try { return JSON.parse(raw || '{}') }
    catch { return {} }
  }

  const nodes = graph.stations.map((station) => {
    const stationId = String(station.id)
    const stationTasks = taskRows.filter((task) => task.stationId === stationId)
    const stationActivations = activationRows.filter((activation) => activation.stationId === stationId)
    const latestTask = stationTasks[stationTasks.length - 1] ?? null
    const latestActivation = stationActivations[stationActivations.length - 1] ?? null
    const inbound = graph.edges.filter((edge) => String(edge.to) === stationId)
    const arrivals = traversalRows.filter((edge) => edge.toStationId === stationId)
    const arrivedSources = [...new Set(arrivals.map((edge) => edge.fromStationId))]
    const expectedSources = [...new Set(inbound.map((edge) => String(edge.from)))]
    const activationDetails = safeJson(latestActivation?.detailsJson)
    const currentArrivedSources = Array.isArray(activationDetails.delivered_sources)
      ? activationDetails.delivered_sources.map(String)
      : latestActivation?.state === 'completed'
        ? expectedSources
        : arrivedSources
    const policy = station.approval_policy
    const latestApprovals = latestTask
      ? approvalRows.filter((approval) => approval.taskId === latestTask.id)
      : []
    const agentRuns = latestTask
      ? agentRunRows.filter((agentRun) => agentRun.taskId === latestTask.id)
      : []

    return {
      station_id: stationId,
      node_type: String(station.type || 'human_task'),
      state: latestTask ? taskState(latestTask.status) : (latestActivation?.state || 'idle'),
      activation_count: stationActivations.filter((activation) => activation.state !== 'waiting').length,
      arrival_count: arrivals.length,
      current_round: latestTask?.round ?? latestActivation?.round ?? null,
      latest_activation: latestActivation ? {
        state: latestActivation.state,
        task_id: latestActivation.taskId,
        arrival_from_station_id: latestActivation.arrivalFromStationId,
        route: latestActivation.route,
        details: activationDetails,
        created_at: latestActivation.createdAt,
      } : null,
      current_task: latestTask ? taskWithReview(adapter.getTask(latestTask.id)!, run, user.username) : null,
      join: String(station.type || 'human_task') !== 'exclusive_gateway' && expectedSources.length > 1 ? {
        expected: expectedSources.length,
        arrived: currentArrivedSources.length,
        arrived_sources: currentArrivedSources,
        waiting_for: expectedSources.filter((source) => !currentArrivedSources.includes(source)),
        scope: latestActivation ? 'activation' : 'run',
      } : null,
      approval: policy ? {
        mode: policy.mode,
        approvers: policy.approvers,
        approved: latestApprovals.filter((approval) => approval.decision === 'approved').map((approval) => approval.approver),
        rejected: latestApprovals.filter((approval) => approval.decision === 'rejected').map((approval) => approval.approver),
        pending: policy.approvers.filter((approver) => !latestApprovals.some((approval) => approval.approver === approver)),
      } : null,
      wait: latestTask && String(station.type) === 'wait_task' ? {
        mode: station.wait_policy?.mode || 'manual',
        until: latestTask.waitUntil,
      } : null,
      agent: String(station.type) === 'agent_task' ? {
        agent_id: station.actor_agent || latestTask?.toAgent || null,
        runs: agentRuns.map((agentRun) => ({
          id: agentRun.id,
          state: agentRun.state,
          attempt: agentRun.attempt,
          failure_code: agentRun.failureCode,
          failure_message: agentRun.failureMessage,
          started_at: agentRun.startedAt,
          ended_at: agentRun.endedAt,
        })),
      } : null,
    }
  })

  const edges = graph.edges.map((edge) => {
    const traversals = traversalRows.filter((row) =>
      row.fromStationId === String(edge.from)
      && row.toStationId === String(edge.to)
      && row.condition === String(edge.condition || ''),
    )
    const last = traversals[traversals.length - 1]
    return {
      from: String(edge.from),
      to: String(edge.to),
      condition: String(edge.condition || ''),
      default: Boolean(edge.default),
      outcome: edge.outcome || 'success',
      traversed: traversals.length > 0,
      traversal_count: traversals.length,
      last_route: last?.route || null,
      last_traversed_at: last?.createdAt || null,
    }
  })

  const timeline = [
    ...activationRows.map((row) => ({
      id: row.id,
      sequence: row.sequence,
      type: 'node_activation',
      station_id: row.stationId,
      state: row.state,
      task_id: row.taskId,
      round: row.round,
      at: row.createdAt,
    })),
    ...traversalRows.map((row) => ({
      id: row.id,
      sequence: row.sequence,
      type: 'edge_traversal',
      from: row.fromStationId,
      to: row.toStationId,
      route: row.route,
      condition: row.condition,
      at: row.createdAt,
    })),
  ].sort((a, b) => Number(a.sequence) - Number(b.sequence))

  return c.json({
    run_id: runId,
    run_status: run.status,
    variables: safeJson(run.variables_json),
    nodes,
    edges,
    timeline,
  })
})

router.get('/runs/:id/artifacts', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const runId = c.req.param('id')
  const run = getAdapter(organizationId).getRun(runId)
  if (!run) throw new HttpError(404, '流程实例不存在')
  requireRunPermission(user, runId)
  const rows = db.select().from(artifacts).where(and(
    eq(artifacts.organizationId, organizationId),
    eq(artifacts.runId, runId),
  )).orderBy(desc(artifacts.createdAt)).all()
  return c.json({
    run_id: runId,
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

router.get('/runs/:id/messages', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const runId = c.req.param('id')
  const run = getAdapter(organizationId).getRun(runId)
  if (!run) throw new HttpError(404, '流程实例不存在')
  requireRunPermission(user, runId)
  const threadKey = String(c.req.query('thread_key') || '').trim()
  const conditions = [eq(workItemMessages.organizationId, organizationId), eq(workItemMessages.runId, runId)]
  if (threadKey) conditions.push(eq(workItemMessages.threadKey, threadKey))
  const rows = getDatabase().select().from(workItemMessages).where(and(...conditions)).orderBy(asc(workItemMessages.createdAt)).all()
  const cursor = getDatabase().select().from(workItemReadCursors).where(and(
    eq(workItemReadCursors.organizationId, organizationId),
    eq(workItemReadCursors.runId, runId),
    eq(workItemReadCursors.userId, user.id),
  )).get()
  const unreadCount = rows.filter((row: any) => row.senderId !== user.username && (!cursor || row.createdAt > cursor.lastReadAt)).length
  return c.json({ run_id: runId, thread_key: threadKey || null, unread_count: unreadCount, items: rows.map((row: any) => ({ id: row.id, user: row.senderId, ts: row.createdAt, text: row.body, sender_type: row.senderType, sender_id: row.senderId, thread_key: row.threadKey, reply_to_message_id: row.replyToMessageId || null, metadata: JSON.parse(row.metadataJson || '{}') })) })
})

router.post('/runs/:id/messages', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const runId = c.req.param('id')
  const run = getAdapter(organizationId).getRun(runId)
  if (!run) throw new HttpError(404, '流程实例不存在')
  requireRunPermission(user, runId)
  const body = await c.req.json<{ message?: string; recipient_user?: string; thread_key?: string; reply_to_message_id?: string }>()
  const message = String(body.message || '').trim()
  if (!message) throw new HttpError(422, 'message 不能为空')
  if (message.length > 2000) throw new HttpError(422, 'message 不能超过 2000 字符')
  const participants = [...new Set([
    ...pipelineParticipantUsernames((run as any).snapshot_json),
    ...getAdapter(organizationId).queryTasks({ runId }).map((task: any) => String(task.to_user || '').trim()).filter(Boolean),
  ])]
  const recipientUser = String(body.recipient_user || '').trim()
  if (recipientUser && !participants.includes(recipientUser)) throw new HttpError(403, 'recipient_user 不是该流程的参与人')
  const threadKey = String(body.thread_key || 'general').trim().slice(0, 100) || 'general'
  const replyToMessageId = String(body.reply_to_message_id || '').trim() || null
  if (replyToMessageId) {
    const parent = getDatabase().select({ id: workItemMessages.id }).from(workItemMessages).where(and(
      eq(workItemMessages.id, replyToMessageId),
      eq(workItemMessages.organizationId, organizationId),
      eq(workItemMessages.runId, runId),
    )).get()
    if (!parent) throw new HttpError(422, 'reply_to_message_id 不属于该 Work Item')
  }
  const now = nowIso()
  const messageId = newId()
  getDatabase().insert(workItemMessages).values({ id: messageId, organizationId, runId, senderType: 'human', senderId: user.username, body: message, threadKey, replyToMessageId, metadataJson: JSON.stringify({ recipient_user: recipientUser || null }), createdAt: now }).run()
  recordEvent(getAdapter(organizationId), user.username, '', 'work_item.message', 'pipeline_run', runId, { message_id: messageId, recipient_user: recipientUser || null, thread_key: threadKey, reply_to_message_id: replyToMessageId })
  await emitRunEvent(organizationId, run, 'work_item.message', { message_id: messageId, sender_id: user.username, recipient_user: recipientUser || null, thread_key: threadKey })
  notifyWorkItemMessage(runId, organizationId, message, recipientUser ? [recipientUser] : participants, user.username, Boolean(recipientUser))
  return c.json({ id: messageId, user: user.username, ts: now, text: message, sender_type: 'human', sender_id: user.username, thread_key: threadKey, reply_to_message_id: replyToMessageId, metadata: { recipient_user: recipientUser || null } }, 201)
})

router.post('/runs/:id/messages/read', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const runId = c.req.param('id')
  const run = getAdapter(organizationId).getRun(runId)
  if (!run) throw new HttpError(404, '流程实例不存在')
  requireRunPermission(user, runId)
  const db = getDatabase()
  const latest = db.select().from(workItemMessages).where(and(
    eq(workItemMessages.organizationId, organizationId),
    eq(workItemMessages.runId, runId),
  )).orderBy(desc(workItemMessages.createdAt)).get()
  const now = nowIso()
  const existing = db.select().from(workItemReadCursors).where(and(
    eq(workItemReadCursors.organizationId, organizationId),
    eq(workItemReadCursors.runId, runId),
    eq(workItemReadCursors.userId, user.id),
  )).get()
  if (existing) {
    db.update(workItemReadCursors).set({ lastReadMessageId: latest?.id || existing.lastReadMessageId, lastReadAt: latest?.createdAt || now, updatedAt: now }).where(eq(workItemReadCursors.id, existing.id)).run()
  } else {
    db.insert(workItemReadCursors).values({ id: newId(), organizationId, runId, userId: user.id, lastReadMessageId: latest?.id || null, lastReadAt: latest?.createdAt || now, updatedAt: now }).run()
  }
  // Let other surfaces (workbench unread badges) refresh their projections.
  await emitRunEvent(organizationId, run, 'work_item.read', { user_id: user.username })
  return c.json({ run_id: runId, last_read_message_id: latest?.id || null, last_read_at: latest?.createdAt || now })
})

router.get('/runs/:id/metrics', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const runId = c.req.param('id')
  const run = getAdapter(organizationId).getRun(runId)
  if (!run) throw new HttpError(404, '流程实例不存在')
  requireRunPermission(user, runId)

  const taskRows = db.select().from(tasks)
    .where(and(eq(tasks.runId, runId), eq(tasks.organizationId, organizationId)))
    .all() as any[]
  const taskIds = taskRows.map((task) => task.id)
  const eventRows = db.select().from(events)
    .where(taskIds.length > 0
      ? and(eq(events.organizationId, organizationId), inArray(events.objectId, [runId, ...taskIds]))
      : and(eq(events.organizationId, organizationId), eq(events.objectId, runId)))
    .orderBy(asc(events.id))
    .all() as any[]

  const timestamps = eventRows
    .map((event) => event.ts)
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
  const runStart = eventRows.find((event) => event.objectId === runId && event.action === 'run.started')?.ts
    || eventRows.find((event) => event.objectId === runId && event.action === 'run.created')?.ts
    || run.created_at
  const lastActivity = timestamps[timestamps.length - 1] || run.updated_at
  const statusCounts: Record<string, number> = {}
  for (const task of taskRows) statusCounts[task.status] = (statusCounts[task.status] || 0) + 1
  const taskMetrics = taskRows.map((task) => {
    const taskEvents = eventRows.filter((event) => event.objectId === task.id)
    const firstEvent = taskEvents[0]?.ts || task.createdAt
    const lastEvent = taskEvents[taskEvents.length - 1]?.ts || task.updatedAt
    const startMs = firstEvent ? Date.parse(firstEvent) : NaN
    const endMs = lastEvent ? Date.parse(lastEvent) : NaN
    return {
      id: task.id,
      station_id: task.stationId,
      round: task.round,
      status: task.status,
      event_count: taskEvents.length,
      first_activity_at: firstEvent || null,
      last_activity_at: lastEvent || null,
      active_seconds: Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, Math.round((endMs - startMs) / 1000)) : null,
    }
  })
  const startMs = runStart ? Date.parse(runStart) : NaN
  const endMs = lastActivity ? Date.parse(lastActivity) : NaN
  const elapsedSeconds = Number.isFinite(startMs) && Number.isFinite(endMs)
    ? Math.max(0, Math.round((endMs - startMs) / 1000))
    : null

  return c.json({
    run_id: runId,
    status: run.status,
    task_count: taskRows.length,
    status_counts: statusCounts,
    event_count: eventRows.length,
    started_at: runStart || null,
    last_activity_at: lastActivity || null,
    elapsed_seconds: elapsedSeconds,
    task_metrics: taskMetrics,
  })
})

router.post('/runs/:id/start', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const adapter = getAdapter(organizationId)
  const runId = c.req.param('id')

  const runRow = getAdapter(organizationId).getRun(runId)
  if (!runRow) {
    throw new HttpError(404, '流程实例不存在')
  }
  const run = runRow as any
  guardRunOwner(run, user)

  const openStatuses = new Set(['open', 'paused'])
  if (!openStatuses.has(run.status)) {
    throw new HttpError(409, `当前状态不可启动: ${run.status}`)
  }

  const created = getDatabase().transaction((tx) => {
    const claimed = tx.update(pipelineRuns)
      .set({ status: 'running', updatedAt: nowIso() })
      .where(and(
        eq(pipelineRuns.id, runId),
        eq(pipelineRuns.organizationId, organizationId),
        eq(pipelineRuns.status, run.status),
      ))
      .run()
    if (Number(claimed.changes) !== 1) throw new HttpError(409, '流程状态已变化，请刷新后重试。')

    let createdTasks: any[]
    if (run.status === 'open') {
      createdTasks = startRun(adapter, run)
    } else {
      applyRunStatus(run, 'running')
      createdTasks = []
    }

    // Persist the engine timestamp after the status CAS above.
    tx.update(pipelineRuns)
      .set({ updatedAt: run.updated_at! })
      .where(and(eq(pipelineRuns.id, runId), eq(pipelineRuns.organizationId, organizationId)))
      .run()
    new WorkItemService().updateStateForRun(organizationId, runId, 'active', tx)

    recordEvent(getAdapter(organizationId), user.username, '', 'run.started', 'pipeline_run', run.id, {
      graph: JSON.parse(run.snapshot_json),
    }, tx)
    for (const task of createdTasks) notifyTaskAssignment(task, organizationId)
    return createdTasks
  })

  await Promise.all(created.map((task) => emitTaskEvent(organizationId, task, 'task.assigned')))
  await emitRunEvent(organizationId, run, 'run.started', { task_ids: created.map((task) => task.id) })

  return c.json(runToDict(run as any))
})

router.post('/runs/:id/status', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const adapter = getAdapter(organizationId)
  const runId = c.req.param('id')
  const body = await c.req.json<{ status: string }>()

  const runRow = getAdapter(organizationId).getRun(runId)
  if (!runRow) {
    throw new HttpError(404, '流程实例不存在')
  }
  const run = runRow as any
  guardRunOwner(run, user)

  if (body.status === 'done' && !runIsDone(adapter, run)) {
    throw new HttpError(409, '流程仍有未完成任务，不能手动标记为完成；请继续处理或取消流程。')
  }

  const workItemState = body.status === 'done' ? 'completed' : body.status === 'cancelled' ? 'cancelled' : body.status === 'paused' ? 'waiting' : body.status === 'running' ? 'active' : 'open'

  // DSH has no wire-level pause; its adapter can only stop the owned runtime
  // process. Cancel active turns before exposing the pipeline as paused so the
  // UI state and actual execution state do not diverge.
  if (body.status === 'paused' || body.status === 'cancelled') {
    await runtimeLifecycle.cancelPipeline(organizationId, runId, user.username, body.status === 'cancelled' ? 'pipeline_cancelled' : 'pipeline_paused')
  }

  getDatabase().transaction((tx) => {
    applyRunStatus(run, body.status)
    tx.update(pipelineRuns)
      .set({ status: run.status, updatedAt: run.updated_at! })
      .where(and(eq(pipelineRuns.id, runId), eq(pipelineRuns.organizationId, organizationId)))
      .run()
    new WorkItemService().updateStateForRun(organizationId, runId, workItemState, tx)

    recordEvent(getAdapter(organizationId), user.username, '', 'run.status', 'pipeline_run', run.id, {
      status: run.status,
    }, tx)
  })
  await emitRunEvent(organizationId, run, 'run.status')

  return c.json(runToDict(run as any))
})

// Explicit human takeover for a bounded loop that reached its cap.
router.post('/runs/:id/override-loop', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const adapter = getAdapter(organizationId)
  const runId = c.req.param('id')
  const body = await c.req.json<{ station_id?: string; reason?: string }>()

  const run = adapter.getRun(runId)
  if (!run) throw new HttpError(404, '流程实例不存在')
  guardRunOwner(run, user)
  if (run.status !== 'paused') {
    throw new HttpError(409, `当前状态 ${run.status} 不是暂停状态，不能人工接管循环。`)
  }

  const latestLimitEvent = db.select().from(events)
    .where(and(
      eq(events.organizationId, organizationId),
      eq(events.objectType, 'pipeline_run'),
      eq(events.objectId, runId),
      eq(events.action, 'run.loop_limit_reached'),
    ))
    .orderBy(desc(events.ts))
    .get()
  if (!latestLimitEvent) {
    throw new HttpError(409, '没有找到该运行实例的循环触顶记录，不能直接越过策略。')
  }

  let limitPayload: Record<string, unknown> = {}
  try { limitPayload = JSON.parse(latestLimitEvent.payloadJson || '{}') as Record<string, unknown> } catch { /* legacy event */ }
  const blockedStationId = String(limitPayload.station_id || '')
  const stationId = String(body.station_id || blockedStationId)
  if (!stationId || (blockedStationId && stationId !== blockedStationId)) {
    throw new HttpError(422, `只能从触顶节点 ${blockedStationId || '未知'} 接管循环。`)
  }

  const graph: PipelineGraph = JSON.parse(run.snapshot_json)
  const station = graph.stations.find((item) => String(item.id) === stationId)
  if (!station || !stationIsTask(station)) {
    throw new HttpError(422, `接管节点不是可执行任务节点: ${stationId}`)
  }
  const reason = String(body.reason || '').trim()
  if (!reason || reason.length > 500) {
    throw new HttpError(422, '人工接管必须填写原因（1-500 字符）。')
  }

  const task = getDatabase().transaction((tx) => {
    const round = latestRound(adapter, run.id, stationId) + 1
    const created = createTask(adapter, run, station, round)
    applyRunStatus(run, 'running')
    tx.update(pipelineRuns)
      .set({ status: 'running', updatedAt: run.updated_at! })
      .where(and(eq(pipelineRuns.id, runId), eq(pipelineRuns.organizationId, organizationId)))
      .run()

    recordEvent(adapter, user.username, '', 'run.loop_overridden', 'pipeline_run', run.id, {
      station_id: stationId,
      task_id: created.id,
      round,
      reason,
    }, tx)
    tx.insert(taskTransitions).values({
      id: newId(),
      organizationId,
      runId: run.id,
      fromTaskId: null,
      toTaskId: created.id,
      kind: 'loop_override',
      reason,
      actorUser: user.username,
      actorWorkstation: '',
      round,
      metadataJson: JSON.stringify({ source: 'manual_override', blocked_station_id: stationId }),
      createdAt: nowIso(),
    }).run()
    return created
  })

  notifyTaskAssignment(task, organizationId)
  await emitTaskEvent(organizationId, task, 'task.assigned')
  await emitRunEvent(organizationId, run, 'run.loop_overridden', { task_id: task.id, reason })
  return c.json({ run: runToDict(run as any), task: taskToDict(task) }, 201)
})

router.post('/runs/:id/archive', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const runId = c.req.param('id')

  const runRow = getAdapter(organizationId).getRun(runId)
  if (!runRow) {
    throw new HttpError(404, '流程实例不存在')
  }
  const run = runRow as any
  guardRunOwner(run, user)

  const terminalStatuses = new Set(['done', 'cancelled'])
  if (!terminalStatuses.has(run.status)) {
    throw new HttpError(409, `运行中的实例（${run.status}）不能归档。`)
  }

  if (run.archived_at === null) {
    const now = nowIso()
    getDatabase().transaction((tx) => {
      tx.update(pipelineRuns)
        .set({ archivedAt: now })
        .where(and(eq(pipelineRuns.id, runId), eq(pipelineRuns.organizationId, organizationId)))
        .run()
      tx.update(workItems)
        .set({ archivedAt: now, updatedAt: now })
        .where(and(eq(workItems.processRunId, runId), eq(workItems.organizationId, organizationId)))
        .run()
      recordEvent(getAdapter(organizationId), user.username, '', 'run.archived', 'pipeline_run', run.id, {}, tx)
    })
  }

  const updated = db.select().from(pipelineRuns)
    .where(and(eq(pipelineRuns.id, runId), eq(pipelineRuns.organizationId, organizationId))).get()!
  return c.json(runToDict(drizzleRunToEngine(updated) as any))
})

router.post('/runs/:id/restore', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const runId = c.req.param('id')

  const runRow = getAdapter(organizationId).getRun(runId)
  if (!runRow) {
    throw new HttpError(404, '流程实例不存在')
  }
  const run = runRow as any
  guardRunOwner(run, user)

  if (run.archived_at !== null || run.deleted_at !== null) {
    const now = nowIso()
    getDatabase().transaction((tx) => {
      tx.update(pipelineRuns)
        .set({ archivedAt: null, deletedAt: null, updatedAt: now })
        .where(and(eq(pipelineRuns.id, runId), eq(pipelineRuns.organizationId, organizationId)))
        .run()
      tx.update(workItems)
        .set({ archivedAt: null, updatedAt: now })
        .where(and(eq(workItems.processRunId, runId), eq(workItems.organizationId, organizationId)))
        .run()
      recordEvent(getAdapter(organizationId), user.username, '', 'run.restored', 'pipeline_run', run.id, {}, tx)
    })
  }

  const updated = db.select().from(pipelineRuns)
    .where(and(eq(pipelineRuns.id, runId), eq(pipelineRuns.organizationId, organizationId))).get()!
  return c.json(runToDict(drizzleRunToEngine(updated) as any))
})

router.delete('/runs/:id', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const runId = c.req.param('id')

  const runRow = getAdapter(organizationId).getRun(runId)
  if (!runRow) {
    throw new HttpError(404, '流程实例不存在')
  }
  const run = runRow as any
  guardRunOwner(run, user)

  const activeStatuses = new Set(['running', 'paused'])
  if (activeStatuses.has(run.status)) {
    throw new HttpError(409, `运行中的实例（${run.status}）不能删除。`)
  }

  if (run.deleted_at === null) {
    const now = nowIso()
    getDatabase().transaction((tx) => {
      tx.update(pipelineRuns)
        .set({ deletedAt: now })
        .where(and(eq(pipelineRuns.id, runId), eq(pipelineRuns.organizationId, organizationId)))
        .run()
      tx.update(workItems)
        .set({ archivedAt: now, updatedAt: now })
        .where(and(eq(workItems.processRunId, runId), eq(workItems.organizationId, organizationId)))
        .run()
      recordEvent(getAdapter(organizationId), user.username, '', 'run.deleted', 'pipeline_run', run.id, {}, tx)
    })
  }

  const updated = db.select().from(pipelineRuns)
    .where(and(eq(pipelineRuns.id, runId), eq(pipelineRuns.organizationId, organizationId))).get()!
  return c.json(runToDict(drizzleRunToEngine(updated) as any))
})

router.patch('/runs/:id', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const runId = c.req.param('id')
  const body = await c.req.json<{ reassign?: Record<string, string> }>()

  const runRow = getAdapter(organizationId).getRun(runId)
  if (!runRow) {
    throw new HttpError(404, '流程实例不存在')
  }
  const run = runRow as any
  guardRunOwner(run, user)

  const editableStatuses = new Set(['open', 'running', 'paused'])
  if (!editableStatuses.has(run.status)) {
    throw new HttpError(409, '流程已结束，不可修改。')
  }

  const graph: PipelineGraph = JSON.parse(run.snapshot_json)
  const changed: Array<{ station_id: string; task_id: string; to_user: string }> = []

  getDatabase().transaction((tx) => {
    const reassign = body.reassign ?? {}
    for (const [sid, newUser] of Object.entries(reassign)) {
      const normalizedUser = newUser.trim().toLowerCase()

      // Find pending tasks for this station in this run
      const pendingTasks = tx
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.runId, runId),
            eq(tasks.stationId, sid),
            eq(tasks.status, 'pending'),
          ),
        )
        .all()

      for (const t of pendingTasks) {
        tx.update(tasks)
          .set({ toUser: normalizedUser })
          .where(and(eq(tasks.id, (t as any).id), eq(tasks.organizationId, organizationId)))
          .run()

        changed.push({
          station_id: sid,
          task_id: (t as any).id,
          to_user: normalizedUser,
        })
      }

      // Update snapshot actor_user
      const station = graph.stations.find((s: any) => String(s.id) === sid)
      if (station != null) {
        station.actor_user = newUser.trim().toLowerCase()
      }
    }

    if (changed.length > 0) {
      const newVersion = run.run_version + 1
      const newSnapshot = JSON.stringify(graph)

      tx.update(pipelineRuns)
        .set({ runVersion: newVersion, snapshotJson: newSnapshot })
        .where(and(eq(pipelineRuns.id, runId), eq(pipelineRuns.organizationId, organizationId)))
        .run()

      recordEvent(getAdapter(organizationId), user.username, '', 'run.reassigned', 'pipeline_run', run.id, {
        changed,
        graph,
      }, tx)
    }
  })

  const updated = db.select().from(pipelineRuns)
    .where(and(eq(pipelineRuns.id, runId), eq(pipelineRuns.organizationId, organizationId))).get()!
  return c.json(runToDict(drizzleRunToEngine(updated) as any))
})

export default router
