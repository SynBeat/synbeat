import {
  agentCatalogUsages,
  getDatabase,
  messages,
  recordEvent,
  runs as runtimeRuns,
  sessions,
  workItems,
} from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { handleTaskExecutionFailure } from './taskExecutionService.js'

export interface WorkerEvidenceStartInput {
  organizationId: string
  workspaceId: string
  task: any
  agentId: string
  userId: number
  actorUser: string
  workstationId: string
  policyDecisionId: string
  catalogBindings: Array<{ item_id: string; version: string; kind: 'skill' | 'mcp'; source?: 'workspace_pool' | 'agent_binding' | 'agent_portable' }>
}

export interface WorkerEvidenceEvent {
  type: string
  toolName?: string
  toolCallId?: string
  arguments?: string
  content?: string
  isError?: boolean
}

export interface WorkerEvidenceRef {
  system_session_id: string
  runtime_run_id: string
  state: string
}

function workerMetadata(raw: string | null | undefined): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw || 'null')
    return parsed && typeof parsed === 'object' && parsed.mode === 'worker' ? parsed : null
  } catch {
    return null
  }
}

/** Persists the same Runtime evidence model for autonomous Worker execution. */
export class WorkerRuntimeEvidenceService {
  constructor(private readonly db: ReturnType<typeof getDatabase> = getDatabase()) {}

  findForTask(organizationId: string, taskId: string, workstationId: string, runner: any = this.db): WorkerEvidenceRef | null {
    const matchingSessions = runner.select().from(sessions).where(and(
      eq(sessions.organizationId, organizationId),
      eq(sessions.taskId, taskId),
    )).all().filter((row: any) => workerMetadata(row.runtimeSessionJson)?.workstation_id === workstationId)
    const candidates = matchingSessions.flatMap((session: any) => runner.select().from(runtimeRuns).where(and(
      eq(runtimeRuns.organizationId, organizationId), eq(runtimeRuns.sessionId, session.id),
    )).all().map((run: any) => ({ session, run })))
      .sort((a: any, b: any) => String(b.run.startedAt).localeCompare(String(a.run.startedAt)))
    const latest = candidates[0]
    return latest ? { system_session_id: latest.session.id, runtime_run_id: latest.run.id, state: latest.run.state } : null
  }

  start(input: WorkerEvidenceStartInput, runner: any = this.db): WorkerEvidenceRef {
    const existing = this.findForTask(input.organizationId, input.task.id, input.workstationId, runner)
    if (existing?.state === 'running') return existing

    const workItem = runner.select().from(workItems).where(and(
      eq(workItems.organizationId, input.organizationId),
      eq(workItems.processRunId, input.task.run_id),
    )).get()
    if (!workItem) throw new Error(`Task ${input.task.id} has no Work Item binding`)

    const sessionId = randomUUID()
    const runId = randomUUID()
    const now = new Date().toISOString()
    runner.insert(sessions).values({
      id: sessionId,
      organizationId: input.organizationId,
      agentId: input.agentId,
      userId: input.userId,
      workspaceId: input.workspaceId,
      workItemId: workItem.id,
      taskId: input.task.id,
      runtimeSessionJson: JSON.stringify({
        mode: 'worker', type: 'worker', id: input.workstationId,
        workstation_id: input.workstationId, policy_decision_id: input.policyDecisionId,
      }),
      createdAt: now,
    }).run()
    runner.insert(runtimeRuns).values({
      id: runId,
      organizationId: input.organizationId,
      sessionId,
      workspaceId: input.workspaceId,
      state: 'running',
      attempt: Number(input.task.attempt || input.task.round || 1),
      taskId: input.task.id,
      startedAt: now,
    }).run()
    if (String(input.task.message || '').trim()) {
      runner.insert(messages).values({
        organizationId: input.organizationId, runId, role: 'user', content: String(input.task.message), createdAt: now,
      }).run()
    }
    for (const binding of input.catalogBindings) {
      runner.insert(agentCatalogUsages).values({
        id: randomUUID(), organizationId: input.organizationId, runId, sessionId, agentId: input.agentId,
        workspaceId: input.workspaceId, itemId: binding.item_id, version: binding.version,
        usageType: binding.source === 'workspace_pool' ? 'workspace_pool' : 'binding_snapshot', createdAt: now,
      }).run()
    }
    recordEvent(new HubDatabaseAdapter(this.db, input.organizationId), input.actorUser, input.workstationId, 'runtime.run.created', 'runtime_run', runId, {
      execution_mode: 'worker', session_id: sessionId, task_id: input.task.id, workspace_id: input.workspaceId,
      agent_id: input.agentId, policy_decision_id: input.policyDecisionId, catalog_bindings: input.catalogBindings,
    }, runner)
    return { system_session_id: sessionId, runtime_run_id: runId, state: 'running' }
  }

  async complete(input: {
    organizationId: string
    runtimeRunId: string
    workstationId: string
    actorUser: string
    success: boolean
    text?: string
    error?: string
    events?: WorkerEvidenceEvent[]
  }): Promise<WorkerEvidenceRef | null> {
    const run = this.db.select().from(runtimeRuns).where(and(
      eq(runtimeRuns.id, input.runtimeRunId),
      eq(runtimeRuns.organizationId, input.organizationId),
    )).get()
    if (!run) return null
    const session = this.db.select().from(sessions).where(and(
      eq(sessions.id, run.sessionId),
      eq(sessions.organizationId, input.organizationId),
    )).get()
    const metadata = workerMetadata(session?.runtimeSessionJson)
    if (!session || metadata?.workstation_id !== input.workstationId) return null
    if (run.state !== 'running') return { system_session_id: session.id, runtime_run_id: run.id, state: run.state }

    const now = new Date().toISOString()
    const state = input.success ? 'completed' as const : 'failed' as const
    this.db.transaction((tx) => {
      for (const event of (input.events || []).slice(0, 1000)) {
        if (event.type === 'tool_call') {
          tx.insert(messages).values({
            organizationId: input.organizationId, runId: run.id, role: 'toolCall',
            content: String(event.arguments || '').slice(0, 100_000), toolName: event.toolName || null,
            toolCallId: event.toolCallId || null, isError: false, createdAt: now,
          }).run()
        } else if (event.type === 'tool_result') {
          tx.insert(messages).values({
            organizationId: input.organizationId, runId: run.id, role: 'toolResult',
            content: String(event.content || '').slice(0, 100_000), toolName: event.toolName || null,
            toolCallId: event.toolCallId || null, isError: Boolean(event.isError), createdAt: now,
          }).run()
        }
      }
      if (String(input.text || '').trim()) {
        tx.insert(messages).values({
          organizationId: input.organizationId, runId: run.id, role: 'assistant',
          content: String(input.text).slice(0, 1_000_000), createdAt: now,
        }).run()
      }
      tx.update(runtimeRuns).set({
        state,
        endedAt: now,
        failureCode: input.success ? null : 'worker_execution_failed',
        failureMessage: input.success ? null : String(input.error || 'Worker execution failed').slice(0, 1000),
        timeoutAt: null,
      }).where(and(eq(runtimeRuns.id, run.id), eq(runtimeRuns.organizationId, input.organizationId))).run()
      recordEvent(new HubDatabaseAdapter(this.db, input.organizationId), input.actorUser, input.workstationId,
        input.success ? 'runtime.run.completed' : 'runtime.run.failed', 'runtime_run', run.id, {
          execution_mode: 'worker', session_id: session.id, task_id: run.taskId,
          ...(input.success ? {} : { failure_code: 'worker_execution_failed', message: input.error || 'Worker execution failed' }),
        }, tx)
    })
    if (!input.success && run.taskId) {
      await handleTaskExecutionFailure({
        organizationId: input.organizationId,
        taskId: run.taskId,
        actor: input.actorUser,
        kind: 'failure',
        failureCode: 'worker_execution_failed',
        failureMessage: String(input.error || 'Worker execution failed'),
      })
    }
    return { system_session_id: session.id, runtime_run_id: run.id, state }
  }
}
