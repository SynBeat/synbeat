import type { RuntimeSubmitHandle } from '@synbeat/types'
import { approvalRequests, getDatabase, getRawDatabase, recordEvent, runGrants, runs as runtimeRuns, tasks } from '@synbeat/core'
import { and, eq, inArray } from 'drizzle-orm'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { emitTaskEvent } from '../ws/hub.js'
import { handleTaskExecutionFailure } from './taskExecutionService.js'

export type RuntimeCancellationReason =
  | 'pipeline_paused'
  | 'pipeline_cancelled'
  | 'cancelled_by_user'
  | 'aborted_by_user'
  | 'steered'
  | 'stream_closed'
  | 'source_work_unavailable'
export interface RuntimeTaskLink {
  organizationId: string
  task: any
  actor: string
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function completesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then(() => true, () => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function cancellationDetails(reason: RuntimeCancellationReason): { failureCode: string | null; failureMessage: string | null } {
  switch (reason) {
    case 'source_work_unavailable': return { failureCode: reason, failureMessage: '来源工作已不可执行，已停止本次处理。' }
    case 'pipeline_cancelled': return { failureCode: reason, failureMessage: 'Pipeline cancelled by user' }
    case 'pipeline_paused': return { failureCode: reason, failureMessage: 'Pipeline paused by user' }
    case 'aborted_by_user': return { failureCode: 'aborted', failureMessage: 'Run aborted by user' }
    case 'steered': return { failureCode: 'steered', failureMessage: 'Run stopped and restarted with a steering instruction' }
    case 'stream_closed': return { failureCode: null, failureMessage: null }
    case 'cancelled_by_user': return { failureCode: null, failureMessage: null }
  }
}

export async function emitAgentTaskEvent(
  organizationId: string,
  task: any,
  actor: string,
  type: string,
  extra: Record<string, unknown>,
): Promise<void> {
  const payload = { ...extra, task_id: task.id, pipeline_run_id: task.run_id }
  try {
    recordEvent(new HubDatabaseAdapter(getDatabase(), organizationId), actor, '', type, 'task', task.id, payload)
    await emitTaskEvent(organizationId, task, type, payload)
  } catch {
    // Runtime output remains available if an optional notification sink or
    // audit write is temporarily unavailable.
  }
  if (type === 'task.agent.failed') {
    const failureCode = String(extra.failure_code || 'agent_execution_failed')
    await handleTaskExecutionFailure({
      organizationId,
      taskId: task.id,
      actor,
      kind: failureCode === 'timeout' ? 'timeout' : 'failure',
      failureCode,
      failureMessage: String(extra.message || extra.reason || 'Agent execution failed'),
    })
  }
}

/** Process-local registry for live native runtime handles and their Hub links. */
export class RuntimeLifecycleService {
  private readonly handles = new Map<string, RuntimeSubmitHandle>()
  private readonly taskLinks = new Map<string, RuntimeTaskLink>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly timedOutRuns = new Set<string>()

  registerHandle(runId: string, handle: RuntimeSubmitHandle): void {
    this.handles.set(runId, handle)
  }

  getHandle(runId: string): RuntimeSubmitHandle | undefined {
    return this.handles.get(runId)
  }

  deleteHandle(runId: string): void {
    this.handles.delete(runId)
  }

  registerTaskLink(runId: string, link: RuntimeTaskLink): void {
    this.taskLinks.set(runId, link)
  }

  getTaskLink(runId: string): RuntimeTaskLink | undefined {
    return this.taskLinks.get(runId)
  }

  deleteTaskLink(runId: string): void {
    this.taskLinks.delete(runId)
  }

  setTimer(runId: string, timer: ReturnType<typeof setTimeout>): void {
    this.clearTimer(runId)
    this.timers.set(runId, timer)
  }

  clearTimer(runId: string): void {
    const timer = this.timers.get(runId)
    if (timer) clearTimeout(timer)
    this.timers.delete(runId)
  }

  /** Stop any process-local Agent execution linked to a pipeline task timeout. */
  async timeoutTask(taskId: string): Promise<void> {
    const matches = [...this.taskLinks.entries()].filter(([, link]) => link.task.id === taskId)
    await Promise.all(matches.map(async ([runId, link]) => {
      await this.timeoutRuntimeRun(runId, { actorUser: link.actor, source: 'task_timeout' })
    }))
  }

  markTimedOut(runId: string): void {
    this.timedOutRuns.add(runId)
  }

  isTimedOut(runId: string): boolean {
    return this.timedOutRuns.has(runId)
  }

  clearTimedOut(runId: string): void {
    this.timedOutRuns.delete(runId)
  }

  /** Persist timeout before cancellation so a late completion cannot win. */
  async timeoutRuntimeRun(
    runId: string,
    options: { actorUser?: string; source?: string; graceMs?: number } = {},
  ): Promise<boolean> {
    const db = getDatabase()
    const run = db.select().from(runtimeRuns).where(eq(runtimeRuns.id, runId)).get()
    if (!run || !['running', 'cancel_requested', 'cancel_failed'].includes(run.state)) return false
    const message = 'Agent Run 超过配置的时间限制'
    this.markTimedOut(runId)
    this.clearTimer(runId)
    db.update(runtimeRuns).set({
      state: 'failed', endedAt: new Date().toISOString(), failureCode: 'timeout', failureMessage: message, timeoutAt: null,
    }).where(eq(runtimeRuns.id, runId)).run()
    try {
      recordEvent(new HubDatabaseAdapter(db, run.organizationId), options.actorUser || 'runtime', '', 'runtime.run.failed', 'runtime_run', runId, {
        session_id: run.sessionId, task_id: run.taskId || null, failure_code: 'timeout', message,
        source: options.source || 'runtime',
      })
    } catch { /* terminal database state remains authoritative */ }
    const link = this.taskLinks.get(runId)
    const notifyTask = async () => {
      if (!link) return
      await emitAgentTaskEvent(link.organizationId, link.task, options.actorUser || link.actor, 'task.agent.failed', {
        runtime_run_id: runId, agent_id: link.task.to_agent || '', source: options.source || 'runtime',
        reason: message, failure_code: 'timeout',
      })
    }
    const handle = this.handles.get(runId)
    if (!handle) {
      await notifyTask()
      this.cleanup(runId)
      return true
    }
    const graceMs = Math.max(100, options.graceMs ?? 5_000)
    const settled = await completesWithin(
      Promise.resolve().then(() => handle.cancel()).then(() => handle.result),
      graceMs,
    )
    if (!settled && handle.forceTerminate) await completesWithin(handle.forceTerminate(message), graceMs)
    await notifyTask()
    return true
  }

  cleanup(runId: string, options: { keepHandle?: boolean } = {}): void {
    if (!options.keepHandle) this.handles.delete(runId)
    this.taskLinks.delete(runId)
    this.clearTimer(runId)
    this.timedOutRuns.delete(runId)
  }

  async cancelRuntimeRun(
    runId: string,
    reason: RuntimeCancellationReason,
    options: { finalizeIfNotStarted?: boolean; actorUser?: string; source?: string; graceMs?: number } = {},
  ): Promise<boolean> {
    const db = getDatabase()
    const run = db.select().from(runtimeRuns).where(eq(runtimeRuns.id, runId)).get()
    if (!run || run.state === 'cancelled') return false
    if (!['running', 'cancel_requested', 'cancel_failed'].includes(run.state)) return false

    const finalState = cancellationDetails(reason)
    db.update(runtimeRuns).set({
      state: 'cancel_requested',
      endedAt: null,
      failureCode: reason,
      failureMessage: `Cancellation requested: ${finalState.failureMessage || reason}`,
      timeoutAt: null,
    }).where(eq(runtimeRuns.id, runId)).run()

    const handle = this.handles.get(runId)
    if (!handle) {
      if (options.finalizeIfNotStarted) {
        // Interactive runs can be cancelled while their adapter is still
        // loading. No native side effect exists yet, so finalize immediately;
        // the submit path re-checks this state before creating a handle.
        db.update(runtimeRuns).set({
          state: 'cancelled',
          endedAt: new Date().toISOString(),
          failureCode: finalState.failureCode,
          failureMessage: finalState.failureMessage,
          timeoutAt: null,
        }).where(eq(runtimeRuns.id, runId)).run()
        try {
          recordEvent(new HubDatabaseAdapter(db, run.organizationId), options.actorUser || 'runtime', '', 'runtime.run.cancelled', 'runtime_run', runId, {
            session_id: run.sessionId, task_id: run.taskId || null, reason, source: options.source || 'runtime',
          })
        } catch { /* cancellation state is already durable */ }
        this.cleanup(runId)
        return true
      }
      // Pipeline-owned work may be running in another Runtime Host. Keep the
      // durable request visible for reconciliation instead of claiming it was
      // cancelled locally.
      throw new Error(`Runtime handle unavailable for ${runId}; cancellation remains requested`)
    }

    try {
      const graceMs = Math.max(100, options.graceMs ?? 5_000)
      let cancellationError: unknown
      const settled = await completesWithin(
        Promise.resolve().then(() => handle.cancel()).catch((error) => {
          cancellationError = error
          throw error
        }).then(() => handle.result),
        graceMs,
      )
      if (!settled) {
        if (cancellationError) throw cancellationError
        if (!handle.forceTerminate) throw new Error(`Runtime ${runId} did not stop within ${graceMs}ms`)
        if (!await completesWithin(handle.forceTerminate(`Runtime cancellation grace period exceeded: ${reason}`), graceMs)) {
          throw new Error(`Runtime ${runId} could not be force-terminated`)
        }
      }
    } catch (error) {
      db.update(runtimeRuns).set({
        state: 'cancel_failed',
        failureCode: `${reason}_failed`,
        failureMessage: errorMessage(error).slice(0, 1_000),
      }).where(eq(runtimeRuns.id, runId)).run()
      throw error
    }

    // The request is durable before the external side effect. If this final
    // write fails, cancel_requested remains available for reconciliation.
    db.update(runtimeRuns).set({
      state: 'cancelled',
      endedAt: new Date().toISOString(),
      failureCode: finalState.failureCode,
      failureMessage: finalState.failureMessage,
      timeoutAt: null,
    }).where(eq(runtimeRuns.id, runId)).run()
    try {
      recordEvent(new HubDatabaseAdapter(db, run.organizationId), options.actorUser || 'runtime', '', 'runtime.run.cancelled', 'runtime_run', runId, {
        session_id: run.sessionId, task_id: run.taskId || null, reason, source: options.source || 'runtime',
      })
    } catch { /* cancellation state is already durable */ }
    this.cleanup(runId)
    return true
  }

  async cancelPipeline(
    organizationId: string,
    pipelineRunId: string,
    actorUser: string,
    reason: RuntimeCancellationReason = 'pipeline_paused',
  ): Promise<number> {
    const db = getDatabase()
    const pipelineTasks = db.select().from(tasks).where(and(
      eq(tasks.organizationId, organizationId),
      eq(tasks.runId, pipelineRunId),
    )).all()
    const taskById = new Map(pipelineTasks.map((task) => [task.id, task]))
    const persistedRuns = pipelineTasks.length > 0
      ? db.select().from(runtimeRuns).where(and(
        eq(runtimeRuns.organizationId, organizationId),
        inArray(runtimeRuns.taskId, pipelineTasks.map((task) => task.id)),
        inArray(runtimeRuns.state, ['running', 'cancel_requested', 'cancel_failed']),
      )).all()
      : []
    const candidateIds = new Set([
      ...persistedRuns.map((run) => run.id),
      ...[...this.taskLinks.entries()]
        .filter(([, link]) => link.organizationId === organizationId && link.task.run_id === pipelineRunId)
        .map(([runId]) => runId),
    ])
    let cancelled = 0
    const failures: string[] = []
    for (const runtimeRunId of candidateIds) {
      const registeredLink = this.taskLinks.get(runtimeRunId)
      const persistedRun = persistedRuns.find((run) => run.id === runtimeRunId)
      const persistedTask = persistedRun?.taskId ? taskById.get(persistedRun.taskId) : undefined
      const link = registeredLink ?? (persistedTask ? {
        organizationId,
        actor: actorUser,
        task: { id: persistedTask.id, run_id: persistedTask.runId, to_agent: persistedTask.toAgent },
      } : undefined)
      try {
        if (!await this.cancelRuntimeRun(runtimeRunId, reason, { actorUser, source: 'pipeline' })) continue
        if (link) {
          await emitAgentTaskEvent(link.organizationId, link.task, actorUser || link.actor, 'task.agent.cancelled', {
            runtime_run_id: runtimeRunId,
            agent_id: link.task.to_agent || '',
            source: 'runtime',
            reason,
          })
        }
        cancelled += 1
      } catch (error) {
        failures.push(`${runtimeRunId}: ${errorMessage(error)}`)
      }
    }
    if (failures.length > 0) {
      throw new Error(`Runtime cancellation incomplete: ${failures.join('; ')}`)
    }
    return cancelled
  }

  /** Test/server-shutdown hook; does not mutate persisted run state. */
  reset(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.handles.clear()
    this.taskLinks.clear()
    this.timers.clear()
    this.timedOutRuns.clear()
  }
}

export const runtimeLifecycle = new RuntimeLifecycleService()

/**
 * All native runs (pi/dsh adapters, room/schedule loopbacks) execute inside
 * the Hub process. After a restart nothing can finish a run left `running`
 * in the database, and its session stays locked against new submits. Fail
 * such runs once at boot so the sessions unlock.
 */
export function reapRunsOrphanedByRestart(): number {
  const db = getDatabase()
  const orphaned = db.select().from(runtimeRuns).where(inArray(runtimeRuns.state, ['running', 'cancel_requested', 'cancel_failed'])).all().filter(run=>!getRawDatabase().prepare("SELECT 1 FROM remote_tool_runs WHERE run_id=? AND state IN ('active','review') AND owner_lease>? AND deadline_at>?").get(run.id,Date.now(),Date.now()))
  const endedAt = new Date().toISOString()
  for (const run of orphaned) {
    const expired = Boolean(run.timeoutAt && Date.parse(run.timeoutAt) <= Date.parse(endedAt))
    const failureCode = expired ? 'timeout' : 'hub_restart_interrupted'
    const failureMessage = expired ? 'Agent Run 超过配置的时间限制' : 'Hub 重启导致运行中断，运行无法安全恢复。'
    db.update(runtimeRuns).set({
      state: 'failed',
      endedAt,
      failureCode,
      failureMessage,
      timeoutAt: null,
    }).where(eq(runtimeRuns.id, run.id)).run()
    db.update(approvalRequests).set({ status: 'cancelled', decidedAt: Date.now(), decisionReason: 'Hub 重启，原运行已中断。' }).where(and(eq(approvalRequests.runId, run.id), eq(approvalRequests.status, 'pending'))).run()
    db.update(runGrants).set({
      status: 'revoked',
      revokedAt: endedAt,
    }).where(and(eq(runGrants.runId, run.id), eq(runGrants.status, 'issued'))).run()
    try {
      recordEvent(new HubDatabaseAdapter(db, run.organizationId), 'runtime', '', 'runtime.run.failed', 'runtime_run', run.id, {
        session_id: run.sessionId, task_id: run.taskId || null, failure_code: failureCode, message: failureMessage,
        source: expired ? 'restart_timeout_reconciliation' : 'hub_restart',
      })
    } catch { /* recovery state and grant revocation are already durable */ }
  }
  // Older tools-only launches could fail before recording an instance and
  // still leave an issued grant when the model finished with a text reply.
  getRawDatabase().prepare(`
    UPDATE run_grants SET status='revoked', revoked_at=?
    WHERE status='issued' AND expires_at<=? AND json_extract(payload_json,'$.harness')='tools-only'
      AND NOT EXISTS (SELECT 1 FROM sandbox_instances WHERE run_id=run_grants.run_id)
      AND NOT EXISTS (SELECT 1 FROM sandbox_run_bindings WHERE run_id=run_grants.run_id)
  `).run(endedAt, endedAt)
  return orphaned.length
}
