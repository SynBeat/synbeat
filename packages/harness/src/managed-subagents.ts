import { randomUUID } from 'node:crypto'
import type { AgentConfig, RuntimeDriver, RuntimeSessionRef, RuntimeStreamEvent, RuntimeSubmitHandle, TokenUsage, ApprovalService } from '@synbeat/types'

export const SUBAGENT_TOOL = 'delegate_tasks'
export const SUBAGENT_DESCRIPTION = 'Delegate 1–3 independent tasks to temporary subagents in this private conversation. Supply relevant context explicitly; children do not see chat history. They inherit your model, output budget, tools, permissions and authorized execution environment. They cannot manage memory, send messages, schedule work or delegate further. Assign non-overlapping edits to parallel tasks. A file is owned by its first child writer for this turn; conflicting writes fail. Commands reserve the entire mutation scope because their write paths cannot be predicted. Report conflicts to the parent for a reread and merge after all children finish. Waits for all results; check and synthesize their work. Use existing team collaboration in groups.'
export type Subtask = { label: string; task: string }
export type SubtaskResult = Subtask & { id: string; status: 'completed' | 'failed' | 'cancelled'; output: string }

/** One owner per parent turn. No durable agents, independent credentials or background work. */
export class ManagedSubagents {
  private count = 0
  private running = 0
  private readonly controller = new AbortController()
  private readonly pending = new Set<Promise<SubtaskResult>>()
  constructor(private readonly options: {
    agent: AgentConfig; workspace: string; parentSessionId: string; parentRunId: string
    systemPrompt?: string; timeoutMs?: number; parentDeadlineAt?: number
    createDriver(childId: string): RuntimeDriver
    emit(event: RuntimeStreamEvent): void
    usage(usage: TokenUsage): void
  }) {}

  async execute(input: unknown, signal?: AbortSignal): Promise<{ results: SubtaskResult[] }> {
    this.controller.signal.throwIfAborted()
    signal?.throwIfAborted()
    const tasks = (input as { tasks?: unknown })?.tasks
    if (!Array.isArray(tasks) || tasks.length < 1 || tasks.length > 3 || tasks.some(t => !t || typeof t.label !== 'string' || !t.label.trim() || t.label.length > 80 || typeof t.task !== 'string' || !t.task.trim() || t.task.length > 12000)) throw new Error('Supply 1–3 tasks with a label (1–80 characters) and task (1–12000 characters).')
    if (this.running + tasks.length > 3 || this.count + tasks.length > 6) throw new Error('Subagent limit reached: at most 3 concurrent and 6 total per turn. Complete the remaining work yourself.')
    this.count += tasks.length
    this.running += tasks.length
    const results = tasks.map(task => {
      const pending = this.run(task, signal).finally(() => { this.running--; this.pending.delete(pending) })
      this.pending.add(pending)
      return pending
    })
    return { results: await Promise.all(results) }
  }

  async stop() {
    this.controller.abort()
    await Promise.allSettled([...this.pending])
  }

  private async run(task: Subtask, parentSignal?: AbortSignal): Promise<SubtaskResult> {
    const id = randomUUID(), o = this.options
    const timeout = new AbortController()
    const deadlineAt = Math.min(Date.now() + (o.timeoutMs ?? 600_000), (o.parentDeadlineAt ?? Infinity) - 30_000)
    const remaining = deadlineAt - Date.now()
    const limit = new Error('子任务时间预算已用完，请根据已有结果完成父任务。')
    if (remaining <= 0) timeout.abort(limit)
    const timer = setTimeout(() => timeout.abort(limit), Math.max(0, remaining))
    timer.unref()
    const signal = AbortSignal.any([this.controller.signal, timeout.signal, ...(parentSignal ? [parentSignal] : [])])
    const emit = (event: Record<string, unknown>) => o.emit({ runId: o.parentRunId, source: 'pi', subagentId: id, ...event } as RuntimeStreamEvent)
    let driver: RuntimeDriver | undefined, ref: RuntimeSessionRef | undefined, turn: RuntimeSubmitHandle | undefined
    let lastUpdate = 0
    let output = '', status: SubtaskResult['status'] = 'failed'
    const cancel = () => { void turn?.cancel().catch(() => undefined) }
    emit({ type: 'subagent_started', parentSessionId: o.parentSessionId, label: task.label, task: task.task, mode: 'foreground', harness: 'pi' })
    try {
      signal.throwIfAborted()
      driver = o.createDriver(id)
      ref = await driver.createSession({
        systemSessionId: id, workspace: o.workspace, deadlineAt,
        agentConfig: { ...o.agent,
          harnessConfig: { ...o.agent.harnessConfig, subagentsEnabled: false, subagentChild: true } },
      })
      signal.throwIfAborted()
      turn = driver.submit(ref, { query: task.task, deadlineAt, systemPrompt: [o.systemPrompt || '',
        'You are a temporary subagent. Work only on the explicit task below using the inherited tools, permission mode and authorized execution environment. Do not delegate, access memory tools, send messages, schedule work or act as the team steward. Coordinate through your parent: report changed files, validation, findings and uncertainties. Avoid changing files assigned to other children.'].join('\n\n') })
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) cancel()
      for await (const event of turn.events) {
        if (event.type === 'run.completed') output = event.finalText || output
        if (event.type === 'text_delta') {
          output = (output + event.delta).slice(-64000)
          if(Date.now()-lastUpdate>=150){emit({type:'subagent_status',status:'running',summary:output});lastUpdate=Date.now()}
        }
      }
      const result = await turn.result
      if (result.usage) o.usage(result.usage)
      if (signal.aborted) throw signal.reason
      if (result.error) throw new Error(result.error)
      output = result.outputText || output || ''
      if (!output.trim()) throw new Error('Subagent returned no findings.')
      status = 'completed'
      emit({ type: 'subagent_completed', output })
    } catch (error) {
      status = this.controller.signal.aborted || parentSignal?.aborted ? 'cancelled' : 'failed'
      const reason = timeout.signal.aborted ? limit.message : error instanceof Error ? error.message : String(error)
      output = [output.trim().slice(-62000), reason].filter(Boolean).join('\n')
      emit({ type: 'subagent_status', status, summary: output })
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      if (ref) await driver?.closeSession?.(ref).catch(() => undefined)
    }
    return { id, ...task, status, output }
  }
}

/** Child approvals appear in the owning chat; stopping one child never cancels siblings. */
export function childApprovals(service: ApprovalService, parentSessionId: string): ApprovalService {
  const owned = new Set<string>()
  return {
    createRequest: async request => {
      const result = await service.createRequest({ ...request, sessionId: parentSessionId })
      owned.add(result.id)
      return result
    },
    waitForDecision: (id, timeout) => service.waitForDecision(id, timeout),
    approve: (id, by) => service.approve(id, by),
    reject: (id, reason, by) => service.reject(id, reason, by),
    getPendingRequests: async () => (await service.getPendingRequests(parentSessionId)).filter(request => owned.has(request.id)),
    cancelAllPending: async () => {
      const pending = (await service.getPendingRequests(parentSessionId)).filter(request => owned.has(request.id))
      await Promise.all(pending.map(request => service.cancelRequest ? service.cancelRequest(request.id, 'Child stopped') : service.reject(request.id, 'Child stopped')))
    },
    ...(service.cancelRequest ? { cancelRequest: (id: string, reason?: string) => service.cancelRequest!(id, reason) } : {}),
  }
}
