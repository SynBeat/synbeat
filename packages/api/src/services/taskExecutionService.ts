import { and, eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import {
  advanceGraph,
  getDatabase,
  nowIso,
  pipelineRuns,
  recordEvent,
  runIsDone,
  taskTransitions,
  tasks,
  type ExecutionPolicy,
} from '@synbeat/core'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { notifyTaskAssignment } from '../notifications.js'
import { emitRunEvent, emitTaskEvent } from '../ws/hub.js'

export type ExecutionFailureKind = 'failure' | 'timeout'

export interface TaskExecutionOutcome {
  organizationId: string
  task: any
  run: any
  state: 'ignored' | 'retry_wait' | 'failed' | 'timed_out'
  activated: any[]
  retryAt: string | null
}

function stationPolicy(run: any, stationId: string): ExecutionPolicy {
  try {
    const graph = JSON.parse(run.snapshot_json) as { stations?: Array<{ id: string; execution_policy?: ExecutionPolicy }> }
    return graph.stations?.find((station) => String(station.id) === stationId)?.execution_policy ?? {}
  } catch {
    return {}
  }
}

function retryDelaySeconds(policy: ExecutionPolicy, currentAttempt: number): number {
  const retry = policy.retry
  if (!retry) return 0
  const base = Math.max(0, Number(retry.delay_seconds ?? 0))
  const raw = retry.strategy === 'exponential' ? base * (2 ** Math.max(0, currentAttempt - 1)) : base
  return Math.min(raw, Number(retry.max_delay_seconds ?? 86400))
}

/**
 * Atomically maps an execution-layer failure onto the durable pipeline task.
 * Retries keep the same task identity and use `attempt` independently from the
 * workflow loop `round`; only the exhausted attempt traverses an exception edge.
 */
export async function handleTaskExecutionFailure(input: {
  organizationId: string
  taskId: string
  actor: string
  kind: ExecutionFailureKind
  failureCode: string
  failureMessage: string
}): Promise<TaskExecutionOutcome | null> {
  const db = getDatabase()
  const outcome = db.transaction((tx) => {
    const adapter = new HubDatabaseAdapter(db, input.organizationId)
    const task = adapter.getTask(input.taskId) as any
    if (!task) return null
    const run = adapter.getRun(task.run_id) as any
    if (!run) return null
    if (!['claimed', 'running', 'submitted'].includes(String(task.status))) {
      return { organizationId: input.organizationId, task, run, state: 'ignored' as const, activated: [], retryAt: null }
    }

    const policy = stationPolicy(run, task.station_id)
    const attempt = Math.max(1, Number(task.attempt || 1))
    const maxAttempts = Math.max(1, Number(policy.retry?.max_attempts || 1))
    const now = nowIso()
    if (attempt < maxAttempts) {
      const retryAt = new Date(Date.now() + retryDelaySeconds(policy, attempt) * 1000).toISOString()
      const changed = tx.update(tasks).set({
        status: 'retry_wait', retryAt, timeoutAt: null,
        failureCode: input.failureCode, failureMessage: input.failureMessage.slice(0, 1000),
        claimedBy: '', claimedByMembershipId: null, leaseExpiresAt: null, updatedAt: now,
      }).where(and(eq(tasks.id, task.id), eq(tasks.organizationId, input.organizationId), eq(tasks.status, task.status as any))).run()
      if (Number(changed.changes) !== 1) return null
      recordEvent(adapter, input.actor, '', 'task.retry_scheduled', 'task', task.id, {
        attempt, max_attempts: maxAttempts, retry_at: retryAt,
        failure_code: input.failureCode, failure_message: input.failureMessage,
      }, tx)
      tx.insert(taskTransitions).values({
        id: randomUUID().replace(/-/g, '').slice(0, 16), organizationId: input.organizationId,
        runId: task.run_id, fromTaskId: task.id, toTaskId: task.id, kind: 'retry_scheduled',
        reason: input.failureMessage.slice(0, 1000), actorUser: input.actor, actorWorkstation: '', round: task.round,
        metadataJson: JSON.stringify({ attempt, max_attempts: maxAttempts, retry_at: retryAt, failure_code: input.failureCode }), createdAt: now,
      }).run()
      return { organizationId: input.organizationId, task: adapter.getTask(task.id)!, run, state: 'retry_wait' as const, activated: [], retryAt }
    }

    const terminalStatus: 'timed_out' | 'failed' = input.kind === 'timeout' ? 'timed_out' : 'failed'
    const changed = tx.update(tasks).set({
      status: terminalStatus, retryAt: null, timeoutAt: null,
      failureCode: input.failureCode, failureMessage: input.failureMessage.slice(0, 1000), leaseExpiresAt: null, updatedAt: now,
    }).where(and(eq(tasks.id, task.id), eq(tasks.organizationId, input.organizationId), eq(tasks.status, task.status as any))).run()
    if (Number(changed.changes) !== 1) return null
    const freshTask = adapter.getTask(task.id)!
    const activated = advanceGraph(adapter, run, freshTask, freshTask.route, input.kind)
    const graph = JSON.parse(run.snapshot_json) as { edges?: Array<{ from: string; outcome?: string }> }
    const hasExceptionPath = graph.edges?.some((edge) => edge.from === task.station_id && (edge.outcome === input.kind || edge.outcome === 'always')) ?? false
    const done = hasExceptionPath && runIsDone(adapter, run)
    const nextRunStatus = done ? 'done' : hasExceptionPath ? 'running' : 'paused'
    tx.update(pipelineRuns).set({ status: nextRunStatus, updatedAt: now }).where(and(
      eq(pipelineRuns.id, run.id), eq(pipelineRuns.organizationId, input.organizationId),
    )).run()
    recordEvent(adapter, input.actor, '', input.kind === 'timeout' ? 'task.timed_out' : 'task.failed', 'task', task.id, {
      attempt, max_attempts: maxAttempts, failure_code: input.failureCode,
      failure_message: input.failureMessage, exception_path: hasExceptionPath,
      activated: activated.map((item) => item.id), run_status: nextRunStatus,
    }, tx)
    tx.insert(taskTransitions).values({
      id: randomUUID().replace(/-/g, '').slice(0, 16), organizationId: input.organizationId,
      runId: task.run_id, fromTaskId: task.id, toTaskId: activated[0]?.id ?? null,
      kind: input.kind, reason: input.failureMessage.slice(0, 1000), actorUser: input.actor,
      actorWorkstation: '', round: task.round,
      metadataJson: JSON.stringify({ attempt, max_attempts: maxAttempts, failure_code: input.failureCode, exception_path: hasExceptionPath }), createdAt: now,
    }).run()
    for (const next of activated) notifyTaskAssignment(next, input.organizationId)
    return { organizationId: input.organizationId, task: freshTask, run: { ...run, status: nextRunStatus }, state: terminalStatus as 'timed_out' | 'failed', activated, retryAt: null }
  })

  if (!outcome || outcome.state === 'ignored') return outcome
  await emitTaskEvent(input.organizationId, outcome.task, outcome.state === 'retry_wait' ? 'task.retry_scheduled' : `task.${outcome.state}`, {
    retry_at: outcome.retryAt, failure_code: input.failureCode, failure_message: input.failureMessage,
    activated: outcome.activated.map((item) => item.id),
  })
  await Promise.all(outcome.activated.map((item) => emitTaskEvent(input.organizationId, item, 'task.assigned')))
  await emitRunEvent(input.organizationId, outcome.run, outcome.run.status === 'done' ? 'run.done' : outcome.run.status === 'paused' ? 'run.paused' : 'run.updated')
  return outcome
}
