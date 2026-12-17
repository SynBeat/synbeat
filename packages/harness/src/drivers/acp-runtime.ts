import { followupToolBridge } from './followup-tool-bridge.js'
import { getRelayDispatcher } from '../relay-dispatcher.js'
import { outputTokenCap, outputTruncatedMessage } from '../model-capacity.js'
/** Shared ACP session/run semantics; harness-specific policy stays in profiles. */
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { PermissionOption, McpServer, PromptResponse, RequestPermissionRequest, RequestPermissionResponse, SessionConfigOption, SessionNotification } from '@agentclientprotocol/sdk'
import type { AcpClient, AcpClientFactory, AcpClientFactoryOptions } from './acp-client.js'
import { remainingDeadline, withinDeadline } from './acp-client.js'
import type {
  AgentConfig,
  ApprovalService,
  FeatureDeclaration,
  RelayDispatcher,
  RuntimeDriver,
  RuntimeCompactionResult,
  RuntimeDriverDescriptor,
  RuntimeMessageDeliveryMode,
  RuntimeSessionRef,
  RuntimeSessionRequest,
  RuntimeStreamEvent,
  RuntimeSubmitHandle,
  RuntimeSubmitRequest,
  RuntimeTurnResult,
  TokenUsage,
  ToolCallBlock,
} from '@synbeat/types'
import { AsyncEventQueue } from '../runtime-event-queue.js'
type AcpUpdate = SessionNotification['update']
const stringConfig = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
export interface AcpDriverProfile {
  descriptor: RuntimeDriverDescriptor
  features: Record<string, FeatureDeclaration>
  canUse(): { usable: boolean; reason?: string } | Promise<{ usable: boolean; reason?: string }>
  validateConfig?(agent: AgentConfig): void
  restoreMetadataKeys?: string[]
  workerKey(agent: AgentConfig): string
  launchOptions(agent: AgentConfig, workspace: string): Omit<AcpClientFactoryOptions, 'onUpdate' | 'onPermission'>
  sessionMetadata(agent: AgentConfig): Record<string, string>
  mcpServers(agent: AgentConfig): McpServer[]
  configureSession(client: AcpClient, sessionId: string, options: SessionConfigOption[] | null | undefined, agent: AgentConfig): Promise<void>
  compactSession?(client: AcpClient, sessionId: string, instructions?: string): Promise<RuntimeCompactionResult>
}
interface ActiveRun {
  relayContext?: import('@synbeat/types').RelayTurnContext
  runId: string
  queue: AsyncEventQueue<RuntimeStreamEvent>
  result: Promise<RuntimeTurnResult>
  cancelPromise?: Promise<void>
  cancelRequested: boolean
  outputText: string
  answer: string
  nextSegment?: boolean
  messageId?: string
  reasoningText: string
  danglingToolCalls: Map<string, ToolCallBlock>
  completedToolCalls: Set<string>
  pendingMessages: Array<{ message: string; mode: RuntimeMessageDeliveryMode }>
}

interface AcpSession {
  ref: RuntimeSessionRef
  systemSessionId: string
  agentConfig: AgentConfig
  workspace: string
  worker: AcpWorker
  seeded: boolean
  active?: ActiveRun
  tools: Map<string, { name: string; input: Record<string, unknown>; childText?: string }>
}

interface AcpWorker {
  key: string
  client: AcpClient
  sessions: Set<string>
}

function isSubagentTool(name: string, harness: string): boolean {
  // spawn_teammate is the 0.2.x Team-mode delegation tool; harmless to
  // recognize alongside the 0.1.x subagent/subagent_fork names.
  return harness === 'opencode' && name === 'task' || /(?:^|[-_])subagent(?:$|[-_])|delegate|spawn_teammate/i.test(name)
}

function subagentTask(input: Record<string, unknown>): string | undefined {
  const value = input.goal ?? input.task ?? input.prompt ?? input.message ?? input.description
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function subagentLabel(input: Record<string, unknown>, fallback?: string): string {
  // teammate/member carry the spawned member name in the 0.2.x Team mode.
  const value = input.description ?? input.agent ?? input.teammate ?? input.member ?? input.label
  return typeof value === 'string' && value.trim() ? value.trim() : fallback || '子 Agent'
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function safeJson(value: unknown): string {
  if (typeof value === 'string') return value
  try { return JSON.stringify(value ?? {}) }
  catch { return String(value) }
}

function hermesBridgeFailure(content:string, raw:unknown) {
  if(asRecord(raw).synbeat_tool_error===true)return true
  if(!content.trimStart().startsWith('{'))return false
  try{return asRecord(JSON.parse(content)).synbeat_tool_error===true}catch{return false}
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(contentText).join('')
  const record = asRecord(value)
  if (typeof record.text === 'string') return record.text
  if (record.content !== undefined) return contentText(record.content)
  return ''
}

function promptText(request: RuntimeSubmitRequest, seeded: boolean): string {
  if (seeded) return [request.systemPrompt ? `Current system instructions:\n${request.systemPrompt}` : '', request.query].filter(Boolean).join('\n\n')
  if (!request.systemPrompt && (request.history?.length ?? 0) === 0) return request.query
  // Hub-persisted history carries content as a plain string; only assembled
  // histories use content blocks. Normalize both before flattening.
  const history = (request.history || []).map((message) => {
    const content = typeof message.content === 'string'
      ? message.content
      : Array.isArray(message.content)
        ? message.content.map((block) => (
          block.type === 'text' || block.type === 'reasoning' ? contentText(block.text)
            : block.type === 'tool_result' ? contentText(block.content)
              : safeJson(block.arguments)
        )).join('')
        : contentText(message.content)
    return `${message.role}: ${content}`
  }).join('\n')
  return [
    request.systemPrompt ? `System instructions:\n${request.systemPrompt}` : '',
    history ? `Conversation context:\n${history}` : '',
    `Current task:\n${request.query}`,
  ].filter(Boolean).join('\n\n')
}

function tokenUsage(response: PromptResponse): TokenUsage | undefined {
  if (!response.usage) return undefined
  return {
    input: response.usage.inputTokens,
    output: response.usage.outputTokens,
    ...(response.usage.cachedReadTokens == null ? {} : { cacheRead: response.usage.cachedReadTokens }),
    ...(response.usage.cachedWriteTokens == null ? {} : { cacheWrite: response.usage.cachedWriteTokens }),
  }
}

function pickPermission(options: PermissionOption[], allowed: boolean): PermissionOption | undefined {
  const kinds = allowed ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always']
  return kinds.flatMap((kind) => options.filter((option) => option.kind === kind))[0]
}

export class AcpRuntimeDriver implements RuntimeDriver {
  readonly descriptor: RuntimeDriverDescriptor
  readonly features: Record<string, FeatureDeclaration>
  private readonly workers = new Map<string, Promise<AcpWorker>>()
  private readonly sessions = new Map<string, AcpSession>()

  constructor(
    private readonly profile: AcpDriverProfile,
    private readonly clientFactory: AcpClientFactory,
    private readonly approvals: ApprovalService,
    private readonly relay?: RelayDispatcher,
  ) { this.descriptor = profile.descriptor; this.features = profile.features }

  canUse() { return this.profile.canUse() }

  async createSession(request: RuntimeSessionRequest): Promise<RuntimeSessionRef> {
    if (!request.workspace || !isAbsolute(request.workspace)) throw new Error('ACP requires an absolute Workspace')
    this.profile.validateConfig?.(request.agentConfig)
    const prior = request.runtimeSession
    const current = prior ? this.sessions.get(prior.id) : undefined
    // The platform callback belongs to one host conversation. Keep its native
    // worker isolated so simultaneous chats cannot borrow each other's context.
    const key = this.profile.workerKey(request.agentConfig) + (this.relay || getRelayDispatcher()
      ? ':' + JSON.stringify([request.systemSessionId || request.agentConfig.id, request.workspace]) : '')
    if (current && current.worker.key === key && current.workspace === request.workspace) {
      if (current.active) throw new Error(`Runtime session ${prior?.id} is busy`)
      current.agentConfig = request.agentConfig
      return current.ref
    }
    if (current) await this.closeSession(current.ref)

    let worker: AcpWorker | undefined
    let nativeId: string | undefined
    let options: SessionConfigOption[] | null | undefined
    let restored = false
    const mcpServers = this.profile.mcpServers(request.agentConfig)
    try {
      worker = await withinDeadline(
        this.workerFor(key, request.agentConfig, request.workspace, request.deadlineAt),
        request.deadlineAt,
        'ACP worker startup',
      )
      // Native logs pin permission state. Recreate unverified/changed floors and
      // seed from Hub history instead of restoring a potentially wider policy.
      const metadata = this.profile.sessionMetadata(request.agentConfig)
      const isAcpRef = prior?.type === this.descriptor.kind
        && (this.profile.restoreMetadataKeys || Object.keys(metadata)).every((name) => prior.metadata?.[name] === metadata[name])
      if (isAcpRef) {
        try {
          const resumed = await withinDeadline(
            worker.client.resumeSession({ sessionId: prior.id, cwd: request.workspace, mcpServers }),
            request.deadlineAt,
            'ACP session resume',
          )
          nativeId = prior.id
          options = resumed.configOptions
          restored = true
        } catch (resumeError) {
          if (resumeError instanceof Error && resumeError.name === 'RuntimeDeadlineError') throw resumeError
          try {
            const created = await withinDeadline(
              worker.client.newSession({ cwd: request.workspace, mcpServers }),
              request.deadlineAt,
              'ACP session recreation',
            )
            nativeId = created.sessionId
            options = created.configOptions
          } catch (createError) {
            throw new AggregateError([resumeError, createError], `ACP could not resume or recreate session ${prior.id}`)
          }
        }
      } else {
        const created = await withinDeadline(
          worker.client.newSession({ cwd: request.workspace, mcpServers }),
          request.deadlineAt,
          'ACP session creation',
        )
        nativeId = created.sessionId
        options = created.configOptions
      }
      await withinDeadline(
        this.profile.configureSession(worker.client, nativeId, options, request.agentConfig),
        request.deadlineAt,
        'ACP session configuration',
      )
    } catch (error) {
      const deadlineExceeded = error instanceof Error && error.name === 'RuntimeDeadlineError'
      if (worker && nativeId && !deadlineExceeded) await worker.client.closeSession({ sessionId: nativeId }).catch(() => undefined)
      if (worker && worker.sessions.size === 0) {
        this.workers.delete(worker.key)
        await worker.client.dispose().catch(() => undefined)
      }
      throw error
    }
    if (!worker || !nativeId) throw new Error('ACP session initialization did not return a native session')
    const ref: RuntimeSessionRef = {
      type: this.descriptor.kind,
      id: nativeId,
      metadata: this.profile.sessionMetadata(request.agentConfig),
    }
    const session: AcpSession = {
      ref,
      systemSessionId: request.systemSessionId || nativeId,
      agentConfig: request.agentConfig,
      workspace: request.workspace,
      worker,
      seeded: restored,
      tools: new Map(),
    }
    this.sessions.set(nativeId, session)
    worker.sessions.add(nativeId)
    return ref
  }

  submit(ref: RuntimeSessionRef, request: RuntimeSubmitRequest): RuntimeSubmitHandle {
    const session = this.requireSession(ref)
    if (session.active) throw new Error(`Runtime session ${ref.id} already has an active run`)
    const runId = randomUUID()
    const queue = new AsyncEventQueue<RuntimeStreamEvent>()
    const active = {} as ActiveRun
    Object.assign(active, {
      runId,
      relayContext: request.relayContext,
      queue,
      outputText: '', answer: '',
      reasoningText: '',
      cancelRequested: false,
      danglingToolCalls: new Map(),
      completedToolCalls: new Set(),
      pendingMessages: [],
    })
    active.result = Promise.resolve().then(async (): Promise<RuntimeTurnResult> => {
      queue.push({ type: 'run.started', runId, source: this.descriptor.kind, payload: { task: request.query } })
      try {
        let nextPrompt = promptText(request, session.seeded)
        let usage: TokenUsage | undefined
        while (true) {
          const response = await session.worker.client.prompt({
            sessionId: ref.id,
            prompt: [{ type: 'text', text: nextPrompt }],
          })
          session.seeded = true
          const turnUsage = tokenUsage(response)
          if (turnUsage) usage = {
            input: (usage?.input || 0) + turnUsage.input,
            output: (usage?.output || 0) + turnUsage.output,
            ...((usage?.cacheRead || turnUsage.cacheRead) ? { cacheRead: (usage?.cacheRead || 0) + (turnUsage.cacheRead || 0) } : {}),
            ...((usage?.cacheWrite || turnUsage.cacheWrite) ? { cacheWrite: (usage?.cacheWrite || 0) + (turnUsage.cacheWrite || 0) } : {}),
          }
          if (active.cancelRequested) {
            queue.push({ type: 'run.cancelled', runId, source: this.descriptor.kind, reason: 'cancelled' })
            return { outputText: active.outputText, usage, runtimeSessionId: ref.id, error: 'cancelled' }
          }
          if (response.stopReason === 'refusal') {
            const message = active.outputText.trim() || '模型或运行时拒绝了本次请求。'
            queue.push({ type: 'run.failed', runId, source: this.descriptor.kind, message })
            return { outputText: active.outputText, usage, runtimeSessionId: ref.id, error: message }
          }
          // ACP names an output-cap stop max_tokens. The reply is cut short, so
          // publishing it as a completed turn would hide that.
          if (response.stopReason === 'max_tokens') {
            const message = outputTruncatedMessage(outputTokenCap(session.agentConfig))
            queue.push({ type: 'run.failed', runId, source: this.descriptor.kind, message })
            return { outputText: active.outputText, usage, runtimeSessionId: ref.id, error: message }
          }
          const pending = active.pendingMessages.shift()
          if (!pending) {
            queue.push({ type: 'run.completed', runId, source: this.descriptor.kind, usage, finalText: active.answer })
            return { outputText: active.outputText, usage, runtimeSessionId: ref.id }
          }
          queue.push({ type: 'message.delivered', runId, source: this.descriptor.kind, ...pending })
          active.nextSegment = true
          nextPrompt = pending.message
        }
      } catch (error) {
        if (active.cancelRequested) {
          queue.push({ type: 'run.cancelled', runId, source: this.descriptor.kind, reason: 'cancelled' })
          return { outputText: active.outputText, runtimeSessionId: ref.id, error: 'cancelled' }
        }
        const message = error instanceof Error ? error.message : String(error)
        queue.push({ type: 'run.failed', runId, source: this.descriptor.kind, message })
        return { outputText: active.outputText, runtimeSessionId: ref.id, error: message }
      } finally {
        if (session.active?.runId === runId) session.active = undefined
        queue.end()
      }
    })
    session.active = active
    return {
      runId,
      events: queue.iterate(),
      result: active.result,
      cancel: () => this.cancelTurn(ref, runId),
      forceTerminate: (reason) => this.forceTerminateWorker(ref, runId, reason || 'ACP run exceeded its cancellation grace period'),
    }
  }

  private async forceTerminateWorker(ref: RuntimeSessionRef, runId: string, reason: string): Promise<void> {
    const target = this.sessions.get(ref.id)
    if (!target || target.active?.runId !== runId) return
    target.active.cancelRequested = true
    void reason
    const worker = target.worker
    this.workers.delete(worker.key)
    for (const [sessionId, session] of this.sessions) {
      if (session.worker !== worker) continue
      this.sessions.delete(sessionId)
      void this.approvals.cancelAllPending(session.systemSessionId).catch(() => undefined)
    }
    worker.sessions.clear()
    await worker.client.dispose().catch(() => undefined)
  }

  async cancelTurn(ref: RuntimeSessionRef, runId: string): Promise<void> {
    const session = this.sessions.get(ref.id)
    const active = session?.active
    if (!session || !active || active.runId !== runId) return
    if (!active.cancelPromise) {
      active.cancelRequested = true
      active.cancelPromise = Promise.all([
        session.worker.client.cancel({ sessionId: ref.id }),
        this.approvals.cancelAllPending(session.systemSessionId),
      ]).then(() => undefined)
    }
    return active.cancelPromise
  }

  async sendMessage(ref: RuntimeSessionRef, runId: string, message: string, mode: RuntimeMessageDeliveryMode): Promise<void> {
    const session = this.sessions.get(ref.id)
    const active = session?.active
    if (!session || !active || active.runId !== runId) throw new Error(`Runtime run is no longer active: ${runId}`)
    const pending = { message, mode }
    if (mode === 'steer') {
      active.pendingMessages.unshift(pending)
      await session.worker.client.cancel({ sessionId: ref.id })
    } else {
      active.pendingMessages.push(pending)
    }
  }

  async compactSession(ref: RuntimeSessionRef, instructions?: string): Promise<RuntimeCompactionResult> {
    const session = this.requireSession(ref)
    if (session.active) throw new Error(`Runtime session ${ref.id} is busy`)
    if (!this.profile.compactSession) throw new Error(`${this.descriptor.displayName} does not expose manual compaction`)
    return this.profile.compactSession(session.worker.client, ref.id, instructions)
  }

  async closeSession(ref: RuntimeSessionRef): Promise<void> {
    const session = this.sessions.get(ref.id)
    if (!session) return
    if (session.active) {
      const result = session.active.result
      await this.cancelTurn(ref, session.active.runId).catch(() => undefined)
      await result.catch(() => undefined)
    }
    await this.approvals.cancelAllPending(session.systemSessionId)
    await session.worker.client.closeSession({ sessionId: ref.id }).catch(() => undefined)
    this.sessions.delete(ref.id)
    session.worker.sessions.delete(ref.id)
    if (session.worker.sessions.size === 0) {
      this.workers.delete(session.worker.key)
      await session.worker.client.dispose()
    }
  }

  private async workerFor(key: string, agentConfig: AgentConfig, workspace: string, deadlineAt?: number): Promise<AcpWorker> {
    const existing = this.workers.get(key)
    if (existing) return existing
    const pending = (async () => {
      const launch = this.profile.launchOptions(agentConfig, workspace)
      const dispatcher = this.relay || getRelayDispatcher()
      const dispatchRoom = async (input: import('@synbeat/types').RelayDispatchInput) => {
        const active = [...this.sessions.values()].filter(session => session.worker.key === key && session.active && !session.active.cancelRequested)
        if (active.length !== 1 || !active[0].active?.relayContext || !dispatcher) throw new Error('No unambiguous active group turn for room tools.')
        return dispatcher.dispatch(active[0].active.relayContext, input)
      }
      const bridge = dispatcher ? await followupToolBridge(async (toolCallId, operation) => {
        const result = await dispatchRoom({toolCallId, followupAction:operation, toAgentRef:'', intent:'fyi', content:''})
        if (!result.ok) throw new Error(result.error)
        return JSON.parse(result.summary || '{}')
      }, dispatchRoom) : undefined
      try {
        const client = await this.clientFactory({
          ...launch,
          env: {...launch.env, ...bridge?.env},
          requestTimeoutMs: remainingDeadline(deadlineAt),
          onUpdate: (params) => this.onUpdate(params),
          onPermission: (params) => this.onPermission(params),
        })
        const dispose = client.dispose.bind(client)
        client.dispose = async () => { try { await dispose() } finally { await bridge?.close() } }
        // Creation may finish after the caller's deadline has already rejected.
        // Retire that late worker instead of keeping an unreachable process alive.
        try { await withinDeadline(Promise.resolve(), deadlineAt, 'ACP worker startup') }
        catch (error) { await client.dispose(); throw error }
        return {key, client, sessions:new Set<string>()}
      } catch (error) { await bridge?.close(); throw error }
    })()
    this.workers.set(key, pending)
    try {
      return await pending
    } catch (error) {
      if (this.workers.get(key) === pending) this.workers.delete(key)
      throw error
    }
  }

  private onUpdate(params: SessionNotification): void {
    const session = this.sessions.get(params.sessionId)
    const active = session?.active
    if (!session || !active) return
    const update: AcpUpdate = params.update
    if (update.sessionUpdate === 'agent_message_chunk') {
      const delta = contentText(update.content)
      if (!delta) return
      const id = asRecord(update).messageId
      if (active.nextSegment || (typeof id==='string' && active.messageId && active.messageId!==id)) active.answer=''
      active.nextSegment=false
      if(typeof id==='string')active.messageId=id
      active.answer+=delta
      active.outputText += delta
      active.queue.push({ type: 'text_delta', runId: active.runId, source: this.descriptor.kind, delta, partial: active.outputText })
      return
    }
    if (update.sessionUpdate === 'agent_thought_chunk') {
      const delta = contentText(update.content)
      if (!delta) return
      active.nextSegment=true
      active.reasoningText += delta
      active.queue.push({ type: 'reasoning_delta', runId: active.runId, source: this.descriptor.kind, delta, partial: active.reasoningText })
      return
    }
    if (update.sessionUpdate === 'tool_call' || (update.sessionUpdate === 'tool_call_update' && (update.status === 'completed' || update.status === 'failed'))) active.nextSegment=true
    if (update.sessionUpdate === 'tool_call') {
      const name = update.name || update.title || 'unknown'
      const input = asRecord(update.rawInput)
      session.tools.set(update.toolCallId, { name, input })
      const tool: ToolCallBlock = { type: 'tool_call', id: update.toolCallId, name, arguments: safeJson(update.rawInput) }
      active.danglingToolCalls.set(update.toolCallId, tool)
      if (isSubagentTool(name, this.descriptor.kind)) {
        active.queue.push({
          type: 'subagent_started', runId: active.runId, source: this.descriptor.kind, subagentId: update.toolCallId,
          parentSessionId: session.ref.id, label: subagentLabel(input, update.title),
          task: subagentTask(input), mode: input.run_in_background === false || (this.descriptor.kind === 'opencode' && name === 'task' || this.descriptor.kind === 'hermes' && name === 'delegate_task' || this.descriptor.kind === 'dsh' && name === 'subagent' && session.agentConfig.harnessConfig.subagentsEnabled === true) ? 'foreground' : 'background', harness: this.descriptor.kind,
        })
      } else {
        active.queue.push({ type: 'tool_started', runId: active.runId, source: this.descriptor.kind, toolCallId: update.toolCallId, toolName: name })
        active.queue.push({ type: 'tool_call', runId: active.runId, source: this.descriptor.kind, toolCallId: update.toolCallId, toolName: name, arguments: tool.arguments })
      }
      return
    }
    if (update.sessionUpdate === 'tool_call_update' && this.descriptor.kind === 'opencode' && session.tools.get(update.toolCallId)?.name === 'task') {
      const trackedInput = session.tools.get(update.toolCallId)!
      if (update.rawInput && !active.completedToolCalls.has(update.toolCallId)) {
        const input = asRecord(update.rawInput)
        if (safeJson(input) !== safeJson(trackedInput.input)) {
          trackedInput.input = input
          active.queue.push({ type: 'subagent_started', runId: active.runId, source: this.descriptor.kind, subagentId: update.toolCallId, parentSessionId: session.ref.id, label: subagentLabel(input, update.title ?? undefined), task: subagentTask(input), mode: 'foreground', harness: this.descriptor.kind })
        }
      }
      const delta = update._meta?.['synbeat/childText']
      if (typeof delta === 'string' && delta) {
        const tracked = session.tools.get(update.toolCallId)!
        tracked.childText = (tracked.childText || '') + delta
        active.queue.push({ type: 'subagent_event', runId: active.runId, source: this.descriptor.kind, subagentId: update.toolCallId, event: { type: 'text_delta', delta, partial: tracked.childText } })
      }
    }
    if (update.sessionUpdate === 'tool_call_update' && (update.status === 'completed' || update.status === 'failed')) {
      if (active.completedToolCalls.has(update.toolCallId)) return
      active.completedToolCalls.add(update.toolCallId)
      const tracked = session.tools.get(update.toolCallId)
      const name = update.name || tracked?.name || update.title || 'unknown'
      active.danglingToolCalls.delete(update.toolCallId)
      const content = contentText(update.content) || safeJson(update.rawOutput)
      if (isSubagentTool(name, this.descriptor.kind)) {
        if (update.status === 'failed') {
          active.queue.push({ type: 'subagent_status', runId: active.runId, source: this.descriptor.kind, subagentId: update.toolCallId, status: 'failed', summary: content })
        } else if (tracked?.input.run_in_background === false || (this.descriptor.kind === 'opencode' && name === 'task' || this.descriptor.kind === 'hermes' && name === 'delegate_task' || this.descriptor.kind === 'dsh' && name === 'subagent' && session.agentConfig.harnessConfig.subagentsEnabled === true)) {
          active.queue.push({ type: 'subagent_completed', runId: active.runId, source: this.descriptor.kind, subagentId: update.toolCallId, output: content })
        } else {
          active.queue.push({ type: 'subagent_status', runId: active.runId, source: this.descriptor.kind, subagentId: update.toolCallId, status: 'running', summary: content })
        }
      } else {
        active.queue.push({
          type: 'tool_result', runId: active.runId, source: this.descriptor.kind, toolCallId: update.toolCallId,
          toolName: name, content, isError: update.status === 'failed' || (this.descriptor.kind==='hermes' && hermesBridgeFailure(content,update.rawOutput)),
        })
      }
    }
  }

  private async onPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const session = this.sessions.get(params.sessionId)
    if (!session) return { outcome: { outcome: 'cancelled' } }
    const mode = stringConfig(session.agentConfig.harnessConfig.permissionMode) || 'default'
    const tracked = session.tools.get(params.toolCall.toolCallId)
    const tool = {
      name: params.toolCall.name || tracked?.name || params.toolCall.title || 'unknown',
      input: params.toolCall.rawInput === undefined ? tracked?.input || {} : asRecord(params.toolCall.rawInput),
    }
    const allow = pickPermission(params.options, true)
    const reject = pickPermission(params.options, false)
    if (mode === 'bypass') return allow ? { outcome: { outcome: 'selected', optionId: allow.optionId } } : { outcome: { outcome: 'cancelled' } }
    if (mode === 'dont_ask' || mode === 'explore') {
      return reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : { outcome: { outcome: 'cancelled' } }
    }
    if (mode === 'accept_edits' && (params.toolCall.kind === 'edit' || (!params.toolCall.kind && /^(?:edit|write|patch)(?:_|$)/i.test(tool.name)))) {
      return allow ? { outcome: { outcome: 'selected', optionId: allow.optionId } } : { outcome: { outcome: 'cancelled' } }
    }
    const timeoutMs = Number(session.agentConfig.harnessConfig.approvalTimeoutMs) || 300_000
    const request = await this.approvals.createRequest({
      sessionId: session.systemSessionId,
      toolName: tool.name,
      toolInput: tool.input,
      severity: params.toolCall.kind === 'execute' || /(?:bash|shell|terminal|delete)/i.test(tool.name) ? 'high' : 'medium',
      summary: params.toolCall.title || `${tool.name} requires approval`,
      timeoutMs,
    })
    const decision = await this.approvals.waitForDecision(request.id, timeoutMs)
    const selected = decision === 'approved' ? allow : reject
    return selected ? { outcome: { outcome: 'selected', optionId: selected.optionId } } : { outcome: { outcome: 'cancelled' } }
  }

  private requireSession(ref: RuntimeSessionRef): AcpSession {
    const session = this.sessions.get(ref.id)
    if (!session) throw new Error(`Runtime session not found: ${ref.id}`)
    return session
  }
}
