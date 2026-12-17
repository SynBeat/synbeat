import {
  getDatabase,
  deliveryReviewPlan,
  parseVariablesJson,
  newId,
  nowIso,
  pipelineRuns,
  recordEvent,
  tasks,
  workItemMessages,
  workItemReadCursors,
  workItems,
} from '@synbeat/core'
import { and, desc, eq, inArray, isNull } from 'drizzle-orm'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { emitRunEvent } from '../ws/hub.js'
import { runtimeLifecycle } from './runtimeLifecycleService.js'

export interface CreateWorkItemInput {
  organizationId: string
  workspaceId: string
  processRunId: string
  title: string
  description?: string
  creator: string
  creatorUserId?: number
  source?: 'process' | 'self_created'
}

export interface ListWorkItemsInput {
  organizationId: string
  workspaceId?: string
  userId: number
  username: string
  include?: (item: any) => boolean
}

function stationTypesOf(run: any): Map<string, string> {
  const index = new Map<string, string>()
  if (!run?.snapshotJson) return index
  try {
    const snapshot = JSON.parse(run.snapshotJson) as { stations?: Array<{ id: string; type?: string }> }
    for (const station of snapshot?.stations ?? []) index.set(String(station.id), String(station.type || 'human_task'))
  } catch { /* malformed snapshot falls back to pending semantics */ }
  return index
}

function projectedState(runStatus: string, active?: any, stationTypes?: Map<string, string>): 'open' | 'offered' | 'active' | 'waiting' | 'review' | 'completed' | 'cancelled' {
  if (runStatus === 'done') return 'completed'
  if (runStatus === 'cancelled') return 'cancelled'
  if (runStatus === 'paused') return 'waiting'
  if (active?.status === 'submitted') return 'review'
  if (active?.status === 'pending') {
    if (stationTypes?.get(active.stationId) === 'wait_task') return 'waiting'
    if (active.toAgent && active.acceptedBy) return 'waiting'
    return 'offered'
  }
  if (active?.status === 'claimed' || active?.status === 'running' || runStatus === 'running') return 'active'
  return 'open'
}

function project(row: any, run: any, runTasks: any[], unreadCount: number, username = '') {
  const stationTypes = stationTypesOf(run)
  const activeRows = [...runTasks]
    .filter((task) => !['acknowledged', 'rejected'].includes(task.status))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  const active = activeRows[0] ?? null
  // A completed Work Item still needs an entry point into its final task room.
  // Keep the active projection semantics intact, but expose the latest task
  // when the run has finished so completed work remains inspectable.
  const latest = [...runTasks]
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0] ?? null
  const reviewPlans = new Map<string, string[]>()
  if (run?.snapshotJson) {
    try {
      const graph = JSON.parse(run.snapshotJson)
      const variables = parseVariablesJson(run.variablesJson || '{}')
      for (const task of activeRows.filter((item) => item.status === 'submitted')) {
        reviewPlans.set(task.id, deliveryReviewPlan(graph, String(task.stationId), String(run.creator || ''), String(task.route || ''), variables).reviewers)
      }
    } catch { /* malformed legacy graph: no personalized review action */ }
  }
  const acceptsActions = !['done', 'cancelled', 'paused'].includes(String(run?.status || ''))
  const myReviewTask = acceptsActions ? activeRows.find((task) => task.status === 'submitted' && reviewPlans.get(task.id)?.includes(username)) : null
  const myWorkTask = acceptsActions ? activeRows.find((task) => task.toUser === username && ['pending', 'claimed', 'running', 'retry_wait'].includes(task.status)) : null
  const actionTask = myReviewTask ?? myWorkTask ?? null
  const roomTask = actionTask ?? active ?? (run?.status === 'done' ? latest : null)
  const reviewers = active?.status === 'submitted' ? reviewPlans.get(active.id) || [] : []
  const myAction = myReviewTask
    ? 'review'
    : myWorkTask?.status === 'pending' && !(myWorkTask.toAgent && myWorkTask.acceptedBy)
      ? 'receive'
      : myWorkTask
        ? 'work'
        : null
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    process_run_id: row.processRunId,
    source: row.source,
    title: row.title,
    description: row.description,
    state: projectedState(run?.status || row.state, active, stationTypes),
    run_status: run?.status || null,
    creator: row.creator,
    active_task_id: roomTask?.id ?? null,
    active_task_status: roomTask?.status ?? null,
    active_assignee: acceptsActions ? (active?.status === 'submitted' ? reviewers.join('、') || null : roomTask?.toUser ?? null) : null,
    active_assignee_type: roomTask ? (roomTask.toAgent ? 'agent' : 'user') : null,
    requires_my_action: Boolean(myAction),
    my_action: myAction,
    reviewers,
    unread_count: unreadCount,
    archived_at: row.archivedAt,
    created_at: row.createdAt,
    updated_at: run?.updatedAt || row.updatedAt,
  }
}

/** Application service for the user-facing Work Item aggregate. */
export class WorkItemService {
  constructor(private readonly db: ReturnType<typeof getDatabase> = getDatabase()) {}

  find(organizationId: string, itemId: string): any | null {
    return this.db.select().from(workItems).where(and(
      eq(workItems.id, itemId),
      eq(workItems.organizationId, organizationId),
    )).get() ?? null
  }

  list(input: ListWorkItemsInput): any[] {
    const conditions = [eq(workItems.organizationId, input.organizationId), isNull(workItems.archivedAt)]
    if (input.workspaceId) conditions.push(eq(workItems.workspaceId, input.workspaceId))
    const rows = this.db.select().from(workItems).where(and(...conditions)).orderBy(desc(workItems.updatedAt)).all()
      .filter((item) => input.include?.(item) ?? true)
    const runIds = rows.map((row) => row.processRunId)
    const runs = runIds.length ? this.db.select().from(pipelineRuns).where(and(
      eq(pipelineRuns.organizationId, input.organizationId),
      inArray(pipelineRuns.id, runIds),
    )).all() : []
    const runTasks = runIds.length ? this.db.select().from(tasks).where(and(
      eq(tasks.organizationId, input.organizationId),
      inArray(tasks.runId, runIds),
    )).all() : []
    const messages = runIds.length ? this.db.select().from(workItemMessages).where(and(
      eq(workItemMessages.organizationId, input.organizationId),
      inArray(workItemMessages.runId, runIds),
    )).all() : []
    const cursors = runIds.length ? this.db.select().from(workItemReadCursors).where(and(
      eq(workItemReadCursors.organizationId, input.organizationId),
      eq(workItemReadCursors.userId, input.userId),
      inArray(workItemReadCursors.runId, runIds),
    )).all() : []
    const runById = new Map(runs.map((run) => [run.id, run]))
    const cursorByRun = new Map(cursors.map((cursor) => [cursor.runId, cursor.lastReadAt]))
    return rows.map((row) => project(
      row,
      runById.get(row.processRunId),
      runTasks.filter((task) => task.runId === row.processRunId),
      messages.filter((message) => message.runId === row.processRunId && message.senderId !== input.username && (!cursorByRun.get(row.processRunId) || message.createdAt > cursorByRun.get(row.processRunId)!)).length,
      input.username,
    ))
  }

  getProjection(organizationId: string, itemId: string, username = ''): any | null {
    const item = this.find(organizationId, itemId)
    if (!item) return null
    const run = this.db.select().from(pipelineRuns).where(and(
      eq(pipelineRuns.id, item.processRunId),
      eq(pipelineRuns.organizationId, organizationId),
    )).get()
    const runTasks = this.db.select().from(tasks).where(and(
      eq(tasks.runId, item.processRunId),
      eq(tasks.organizationId, organizationId),
    )).all()
    return { ...project(item, run, runTasks, 0, username), tasks: runTasks }
  }

  create(input: CreateWorkItemInput): any {
    const now = nowIso()
    const source = input.source || 'process'
    const item = {
      id: newId(), organizationId: input.organizationId, workspaceId: input.workspaceId,
      processRunId: input.processRunId, source, title: input.title, description: input.description || '',
      state: source === 'self_created' ? 'active' as const : 'open' as const,
      creatorUserId: input.creatorUserId ?? null, creator: input.creator, archivedAt: null,
      createdAt: now, updatedAt: now,
    }
    this.db.insert(workItems).values(item).run()
    return item
  }

  updateStateForRun(
    organizationId: string,
    processRunId: string,
    state: 'open' | 'active' | 'waiting' | 'review' | 'completed' | 'cancelled',
    runner: any = this.db,
  ): void {
    runner.update(workItems).set({ state, updatedAt: nowIso() }).where(and(
      eq(workItems.processRunId, processRunId),
      eq(workItems.organizationId, organizationId),
    )).run()
  }

  async cancel(input: { organizationId: string; itemId: string; actorUser: string }): Promise<any | null> {
    const item = this.find(input.organizationId, input.itemId)
    if (!item) return null
    await runtimeLifecycle.cancelPipeline(input.organizationId, item.processRunId, input.actorUser, 'pipeline_cancelled')
    const now = nowIso()
    this.db.transaction((tx) => {
      tx.update(workItems).set({ state: 'cancelled', updatedAt: now }).where(and(
        eq(workItems.id, item.id),
        eq(workItems.organizationId, input.organizationId),
      )).run()
      tx.update(pipelineRuns).set({ status: 'cancelled', updatedAt: now }).where(and(
        eq(pipelineRuns.id, item.processRunId),
        eq(pipelineRuns.organizationId, input.organizationId),
      )).run()
      recordEvent(new HubDatabaseAdapter(this.db, input.organizationId), input.actorUser, '', 'work_item.cancelled', 'work_item', item.id, {
        process_run_id: item.processRunId,
      }, tx)
    })
    await emitRunEvent(input.organizationId, { id: item.processRunId, status: 'cancelled', updated_at: now }, 'run.status', {
      status: 'cancelled', work_item_id: item.id,
    })
    return { id: item.id, process_run_id: item.processRunId, state: 'cancelled', updated_at: now }
  }
}
