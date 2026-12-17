import { and, desc, eq, inArray } from 'drizzle-orm'
import {
  advanceGraph,
  events,
  getDatabase,
  graphCommands,
  newId,
  nowIso,
  pipelineRuns,
  recordEvent,
  runIsDone,
  taskTransitions,
  tasks,
} from '@synbeat/core'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { notifyTaskAssignment } from '../notifications.js'
import { WorkItemService } from './workItemService.js'

export interface RecoveredGraphAdvance {
  organizationId: string
  run: any
  sourceTask: any
  activated: any[]
}

/** Upgrade old loop-limit pauses to the new bounded-loop completion semantic. */
export function recoverPausedLoopCompletions(): Array<{ organizationId: string; run: any }> {
  const db = getDatabase()
  const pausedRuns = db.select().from(pipelineRuns).where(eq(pipelineRuns.status, 'paused')).all() as any[]
  const completed: Array<{ organizationId: string; run: any }> = []
  for (const row of pausedRuns) {
    const limitEvent = db.select().from(events).where(and(
      eq(events.organizationId, row.organizationId),
      eq(events.objectType, 'pipeline_run'),
      eq(events.objectId, row.id),
      eq(events.action, 'run.loop_limit_reached'),
    )).orderBy(desc(events.ts)).get()
    if (!limitEvent) continue
    let payload: Record<string, unknown> = {}
    try { payload = JSON.parse(limitEvent.payloadJson || '{}') } catch { /* malformed legacy event */ }
    if (payload.action !== 'paused') continue
    const active = db.select({ id: tasks.id }).from(tasks).where(and(
      eq(tasks.organizationId, row.organizationId),
      eq(tasks.runId, row.id),
      inArray(tasks.status, ['pending', 'retry_wait', 'claimed', 'running', 'submitted']),
    )).get()
    if (active) continue

    const changed = db.transaction((tx) => {
      const updated = tx.update(pipelineRuns).set({ status: 'done', updatedAt: nowIso() }).where(and(
        eq(pipelineRuns.organizationId, row.organizationId),
        eq(pipelineRuns.id, row.id),
        eq(pipelineRuns.status, 'paused'),
      )).run()
      if (Number(updated.changes) !== 1) return false
      new WorkItemService(db).updateStateForRun(row.organizationId, row.id, 'completed', tx)
      recordEvent(new HubDatabaseAdapter(db, row.organizationId), 'hub-recovery', '', 'run.loop_limit_completed', 'pipeline_run', row.id, {
        migrated_from: 'paused', max_rounds: payload.max_rounds ?? null,
      }, tx)
      return true
    })
    if (changed) completed.push({ organizationId: row.organizationId, run: { ...row, status: 'done' } })
  }
  return completed
}

/**
 * Replays acknowledged task completions that have no committed graph command.
 * The command ledger is written in the same transaction as downstream tasks,
 * runtime facts, audit and run state, so this is safe across repeated sweeps.
 */
export function recoverPendingGraphAdvancements(): RecoveredGraphAdvance[] {
  const db = getDatabase()
  const runningRuns = db.select().from(pipelineRuns).where(eq(pipelineRuns.status, 'running')).all() as any[]
  if (runningRuns.length === 0) return []
  const runIds = runningRuns.map((run) => run.id)
  const acknowledgedTasks = db.select().from(tasks).where(and(
    inArray(tasks.runId, runIds),
    eq(tasks.status, 'acknowledged'),
  )).all() as any[]
  const recovered: RecoveredGraphAdvance[] = []

  for (const row of acknowledgedTasks) {
    const result = db.transaction((tx) => {
      const commandKey = `advance:${row.id}`
      const existing = tx.select({ id: graphCommands.id }).from(graphCommands).where(and(
        eq(graphCommands.organizationId, row.organizationId),
        eq(graphCommands.runId, row.runId),
        eq(graphCommands.commandKey, commandKey),
      )).get()
      if (existing) return null

      const adapter = new HubDatabaseAdapter(db, row.organizationId)
      const sourceTask = adapter.getTask(row.id)
      const run = adapter.getRun(row.runId)
      if (!sourceTask || sourceTask.status !== 'acknowledged' || !run || run.status !== 'running') return null
      const activated = advanceGraph(adapter, run, sourceTask, sourceTask.route)
      const done = !run.loop_blocked && runIsDone(adapter, run)
      tx.update(pipelineRuns).set({ status: done ? 'done' : run.loop_blocked ? 'paused' : 'running', updatedAt: nowIso() }).where(and(
        eq(pipelineRuns.organizationId, row.organizationId),
        eq(pipelineRuns.id, row.runId),
      )).run()
      for (const next of activated) tx.insert(taskTransitions).values({
        id: newId(), organizationId: row.organizationId, runId: row.runId,
        fromTaskId: row.id, toTaskId: next.id, kind: 'recovery_advance',
        reason: '恢复未完成的流程推进', actorUser: 'hub-recovery', actorWorkstation: '',
        round: next.round, metadataJson: JSON.stringify({ route: sourceTask.route }), createdAt: nowIso(),
      }).run()
      recordEvent(adapter, 'hub-recovery', '', 'graph.recovered', 'pipeline_run', row.runId, {
        source_task_id: row.id,
        activated: activated.map((task) => ({ task_id: task.id, station_id: task.station_id })),
        run_status: done ? 'done' : run.loop_blocked ? 'paused' : 'running',
      }, tx)
      for (const next of activated) notifyTaskAssignment(next, row.organizationId)
      return { organizationId: row.organizationId, run: { ...run, status: done ? 'done' : run.loop_blocked ? 'paused' : 'running' }, sourceTask, activated }
    })
    if (result) recovered.push(result)
  }
  return recovered
}
