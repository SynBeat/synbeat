import { SCHEDULE_TOOL_DESCRIPTION, SCHEDULE_TOOL_PARAMETERS, roomToolOperation } from '@synbeat/types'
import { piFollowupTool, piScheduleTool } from './pi-followup-tool.js'
import type { RuntimeFollowupExecutor, RuntimeScheduleExecutor } from '@synbeat/types'
import { childWritePaths, SubagentWrites } from '../subagent-writes.js'
import { PiUsageAccumulator } from './pi-usage.js'
import { ManagedSubagents, childApprovals, SUBAGENT_TOOL, SUBAGENT_DESCRIPTION } from '../managed-subagents.js'
/** Native RuntimeDriver for Pi Coding Agent 0.84.3. */

import type {
  AgentConfig,
  AgentEvent,
  ApprovalService,
  InterruptState,
  RelayDispatcher,
  RelayTurnContext,
  RuntimeCompactionResult,
  RuntimeContextCheckpoint,
  RuntimeDriver,
  RuntimeMessageDeliveryMode,
  RuntimeSessionRef,
  RuntimeSessionRequest,
  RuntimeStreamEvent,
  RuntimeSubmitHandle,
  RuntimeSubmitRequest,
  RuntimeTurnResult,
  Tool,
  ToolCallBlock,
} from '@synbeat/types'
import { createAgentSession, DefaultResourceLoader, defineTool, ModelRuntime, SessionManager, SettingsManager, type AgentSession } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { randomUUID, createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { getApprovalService } from '../approval-service.js'
import { piNativeTools } from './pi-native-tools.js'
import { piRemoteTools } from './pi-remote-tools.js'
import type { RemoteToolExecutor } from '../remote-tool-client.js'
import type { RuntimeMemoryExecutor } from '@synbeat/types'
import { PiEventMapper } from '../event-mappers/pi.js'
import { AsyncEventQueue } from '../runtime-event-queue.js'
import { SessionStore } from '../session-store.js'
import { outputTokenCap, outputTruncatedMessage } from '../model-capacity.js'
import { replayablePiMessages, toPiMessages, toPiModel, piThinkingLevel, type PiInlineExtension, type PiNativeMessage, type PiNativeModel, type PiNativeSessionEvent } from './pi-bridge.js'

export { toPiMessages } from './pi-bridge.js'


export { PI_RUNTIME_DESCRIPTOR, PI_RUNTIME_FEATURES } from '../drivers/pi-features.js'
import { PI_RUNTIME_DESCRIPTOR, PI_RUNTIME_FEATURES } from '../drivers/pi-features.js'

interface PiNativeRuntime {
  session: AgentSession
  runtimeFingerprint: string
  systemPrompt: string | undefined
}

interface PiActiveRun {
  deadlineAt?: number
  children?: ManagedSubagents
  usage: PiUsageAccumulator
  startedAt: number
  modelRequested?: boolean
  modelActivity?: boolean
  runId: string
  queue: AsyncEventQueue<RuntimeStreamEvent>
  result: Promise<RuntimeTurnResult>
  cancelRequested: boolean
  cancelPromise?: Promise<void>
  outputText: string
  pendingMessages:Array<{message:string;mode:RuntimeMessageDeliveryMode}>
  danglingToolCalls: Map<string, ToolCallBlock>
}

interface PiSessionBinding {
  currentSystemPrompt?: string
  ref: RuntimeSessionRef
  systemSessionId: string
  agentConfig: AgentConfig
  workspace: string
  native?: PiNativeRuntime
  nativeOpening?: Promise<PiNativeRuntime>
  active?: PiActiveRun
  interruptState?: InterruptState
  /** Live relay context of the CURRENT turn; set per submit, cleared on turn end.
   * Binding-scoped so concurrent runs in other sessions can never cross-talk. */
  relayContext?: RelayTurnContext
  /** Sticky once any submit carried relayContext; keeps the tool registered on
   * later turns even if a specific turn has no context. */
  relaySeen?: boolean
  /** Output budget the Hub gateway enforced on the latest provider response. */
  outputTokenLimit?: number
}

interface PiNativeSessionFactoryContext {
  agentConfig: AgentConfig
  systemSessionId: string
  workspace: string
  request: RuntimeSubmitRequest
}

export type PiNativeSessionFactory = (context: PiNativeSessionFactoryContext) => Promise<AgentSession>

export function piRuntimeFingerprint(agentConfig: AgentConfig): string {
  const skills = (agentConfig.catalogSkills || [])
    .map((skill) => `${skill.id}@${skill.version}:${skill.path}`)
    .sort()
    .join('\n')
  const runtime = [
    String(agentConfig.harnessConfig.piCatalogProvider || ''),
    String(agentConfig.harnessConfig.providerId || ''),
    agentConfig.llmProvider || '',
    agentConfig.llmModel || '',
    String(agentConfig.harnessConfig.baseUrl || ''),
    String(agentConfig.harnessConfig.credentialFingerprint || ''),
    String(agentConfig.harnessConfig.maxTokens || ''),
    // A changed pool budget must reach the rebuilt model's request, not only the gateway's clamp.
    String(agentConfig.harnessConfig.outputTokenCap || ''),
    JSON.stringify(agentConfig.harnessConfig.modelMetadata||{}),
    String(agentConfig.harnessConfig.contextWindow||''),
    String(agentConfig.harnessConfig.modelSupportsReasoning ?? ''),
    piThinkingLevel(agentConfig),
    String(agentConfig.harnessConfig.permissionMode || 'default'),
    String(agentConfig.harnessConfig.remoteMcp === true), String(agentConfig.harnessConfig.remoteDevice === true),
    String(agentConfig.harnessConfig.subagentsEnabled === true),
    String(agentConfig.harnessConfig.subagentChild === true),
  ].join('|')
  return `${runtime}\n${skills}`
}

/** Permission modes define the Pi-native tool boundary before approval runs. */
export function piToolsForPermissionMode(mode: string | undefined, platform = process.platform, subagents = false, relay = false, teamSteward = false): string[] {
  const shellTool = platform === 'win32' ? 'powershell' : 'bash'
  const withExtensions = (tools: string[]) => [...tools, ...(subagents ? [SUBAGENT_TOOL] : []), ...(relay ? [RELAY_TOOL_NAME, 'manage_schedule', 'manage_followup'] : []), ...(relay && teamSteward ? ['manage_team'] : [])]
  switch (mode) {
    case 'explore': return withExtensions(['read'])
    case 'accept_edits': return withExtensions(['read', 'edit', 'write'])
    default: return withExtensions(['read', shellTool, 'edit', 'write'])
  }
}

function piSystemPromptOverrides(systemPrompt: string | undefined) {
  if (systemPrompt === undefined) return {}
  return {
    systemPromptOverride: () => systemPrompt,
    appendSystemPromptOverride: () => [],
  }
}

function assertPiCatalogSkillsLoaded(loader: DefaultResourceLoader, catalogSkills: NonNullable<AgentConfig['catalogSkills']>): void {
  const loaded = loader.getSkills()
  const errors = loaded.diagnostics.filter((diagnostic) => diagnostic.type === 'error')
  if (errors.length > 0) throw new Error(`Catalog Skill 加载失败：${errors.map((error) => error.message).join('；')}`)
  for (const expected of catalogSkills) {
    const expectedRoot = expected.path.replaceAll('\\', '/')
    if (!loaded.skills.some((skill) => {
      const filePath = skill.filePath.replaceAll('\\', '/')
      return filePath === `${expectedRoot}/SKILL.md` || filePath.startsWith(`${expectedRoot}/`)
    })) throw new Error(`Catalog Skill ${expected.id}@${expected.version} 未被 Pi Runtime 加载。`)
  }
}

/** Avoid discovering host-user packages/settings for every tenant/session. */
function managedPiAgentDir(agent: AgentConfig, cwd: string): string {
  const key = createHash('sha256').update(JSON.stringify([agent.harnessConfig.organizationId || agent.createdBy, agent.id, cwd])).digest('hex')
  return join(tmpdir(), 'synbeat-pi', key)
}

export async function createPiCatalogResourceLoader(agentConfig: AgentConfig, cwd: string, systemPrompt?: string, extensionFactories: PiInlineExtension[] = []): Promise<DefaultResourceLoader | undefined> {
  const catalogSkills = agentConfig.catalogSkills || []
  if (catalogSkills.length === 0 && systemPrompt === undefined && !extensionFactories.length) return undefined
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: managedPiAgentDir(agentConfig, cwd),
    settingsManager: SettingsManager.inMemory(),
    noExtensions: true, noPromptTemplates: true, noThemes: true,
    noSkills: true,
    additionalSkillPaths: catalogSkills.map((skill) => skill.path),
    extensionFactories,
    ...piSystemPromptOverrides(systemPrompt),
  })
  await loader.reload()
  assertPiCatalogSkillsLoaded(loader, catalogSkills)
  return loader
}

const readOnlyPiTools = new Set(['read', 'grep', 'find', 'ls'])

function approvalSummary(toolName: string, input: Record<string, unknown>): string {
  const detail = input.command ?? input.path ?? input.file_path ?? input.description ?? input.task
  const suffix = typeof detail === 'string' && detail.trim() ? `: ${detail.trim().slice(0, 300)}` : ''
  return `${toolName} requires approval${suffix}`
}

export function createPiApprovalGateExtension(agentConfig: AgentConfig, systemSessionId: string, approvals: ApprovalService): PiInlineExtension {
  return (pi) => {
    pi.on('tool_call', async (event) => {
      const toolName = String(event.toolName || 'unknown')
      if (readOnlyPiTools.has(toolName)) return undefined
      if (toolName === SUBAGENT_TOOL && agentConfig.harnessConfig.subagentsEnabled === true) return undefined
      if (toolName === RELAY_TOOL_NAME) return undefined
      // The trusted native host owns memory scope, versions and read-only checks.
      if (['memory','manage_followup','manage_schedule','mcp'].includes(toolName) && process.env.SYNBEAT_EXECUTOR_LOCAL_WORKSPACE && agentConfig.harnessConfig.nativeToolMode) return undefined
      const mode = String(agentConfig.harnessConfig.permissionMode || 'default')
      const input = event.input && typeof event.input === 'object' ? event.input as Record<string, unknown> : {}
      // Platform management is authorized by the current team capability, not filesystem approval.
      if (['manage_team', 'manage_schedule', 'manage_followup'].includes(toolName) && (input.action === 'list' || ['manage_followup','manage_schedule'].includes(toolName) && input.action === 'complete' || !['explore', 'dont_ask'].includes(mode))) return undefined
      if (mode === 'bypass') return undefined
      if (mode === 'accept_edits' && /^(?:edit|write)$/.test(toolName)) return undefined
      if (mode === 'dont_ask' || mode === 'explore') return { block: true, reason: `Tool ${toolName} is blocked by permission mode ${mode}` }
      if (agentConfig.harnessConfig.nativeToolMode && /^(?:read|write|edit|bash)$/.test(toolName)) return undefined
      const timeoutMs = Number(agentConfig.harnessConfig.approvalTimeoutMs) || 300_000
      const request = await approvals.createRequest({
        sessionId: systemSessionId,
        toolName,
        toolInput: input,
        severity: /^(?:bash|powershell)$|(?:shell|terminal|delete|remove)/i.test(toolName) ? 'high' : 'medium',
        summary: approvalSummary(toolName, input),
        timeoutMs,
      })
      const decision = await approvals.waitForDecision(request.id, timeoutMs)
      return decision === 'approved' ? undefined : {
        block: true,
        reason: decision === 'timeout' ? 'Tool approval timed out' : 'Tool execution rejected by user',
      }
    })
  }
}

const RELAY_TOOL_NAME = 'send_to_agent'

const RELAY_TOOL_DESCRIPTION = [
  '把任务、结果或知会消息传给本群里的另一个智能体——这是群内智能体协作的唯一通道。',
  '',
  '## 何时使用',
  '- 需要另一位智能体接手下一步工作：intent=request（对方会被唤醒执行）',
  '- 向对方交付你的工作结果：intent=result（对方会被唤醒）',
  '- 仅知会对方信息、无需回应：intent=fyi（对方不会被唤醒）',
  '',
  '## 何时不使用',
  '- 在回复文本里 @对方名称不会触发任何动作，必须调用本工具。',
  '- 不要发送协作消息给自己；面向人类的问题直接在回复中说明。',
  '',
  '## 说明',
  '- to 填群内智能体名称；名称不存在时会返回当前可用名单，可据其更正后重试。',
  '- 一条协作链最多 6 跳，超限会返回错误，此时请直接向人类说明结果。',
].join('\n')

/** Registers send_to_agent as a native Pi tool. The extension is created once
 * per native session, so it must read the live turn context off the binding
 * at call time — never capture per-turn values here. */
export function createPiRelayExtension(binding: PiSessionBinding, dispatcher: RelayDispatcher): PiInlineExtension {
  return (pi) => {
    piFollowupTool(async (toolCallId, params) => {
      const result = await dispatcher.dispatch(binding.relayContext, { toolCallId, toAgentRef: '', intent: 'fyi', content: '', followupAction: params })
      if (!result.ok) throw new Error(result.error)
      return JSON.parse(result.summary || '{}')
    })(pi)
    pi.registerTool(defineTool({name:'manage_schedule',label:'定时任务',description:SCHEDULE_TOOL_DESCRIPTION,parameters:Type.Unsafe<import('@synbeat/types').ScheduleAction>(SCHEDULE_TOOL_PARAMETERS),execute:async(id,args)=>{
      const result=await dispatcher.dispatch(binding.relayContext,roomToolOperation('manage_schedule',args,id))
      if(!result.ok)throw new Error(result.error)
      return {content:[{type:'text',text:result.summary||'{}'}],details:{}}
    }}))
    if (binding.relayContext?.teamSteward) pi.registerTool(defineTool({
      name: 'manage_team', label: 'Manage Team',
      description: '管理当前纯智能体团队。先 list 查看可复用成员；create 创建持久成员并入群，invite 邀请已有成员，remove 仅移出群，update_team 更新群名称和说明，update_member 调整独占且空闲成员职责。只能操作本团队，不能修改凭据、工具权限或其他群。',
      parameters: Type.Object({
        action: Type.Union(['list', 'create', 'invite', 'remove', 'update_team', 'update_member'].map((value) => Type.Literal(value))),
        name: Type.Optional(Type.String()), instructions: Type.Optional(Type.String()), description: Type.Optional(Type.String()),
      }),
      execute: async (toolCallId, params) => {
        const result = await dispatcher.dispatch(binding.relayContext, { toolCallId, toAgentRef: '', intent: 'fyi', content: '', teamAction: params as import('@synbeat/types').TeamManagementAction })
        if (!result.ok) throw new Error(result.error)
        return { content: [{ type: 'text', text: result.summary || '团队操作已完成。' }], details: { teamManagement: true, messageId: result.messageId } }
      },
    }))
    pi.registerTool(defineTool({
      name: RELAY_TOOL_NAME,
      label: 'Send to Agent',
      description: RELAY_TOOL_DESCRIPTION,
      promptSnippet: 'send_to_agent(to, intent, content) — 把任务/结果/知会传给群内另一个智能体；@提及不会触发任何动作。',
      parameters: Type.Object({
        to: Type.String({ description: '目标智能体的名称' }),
        intent: Type.Union([Type.Literal('request'), Type.Literal('result'), Type.Literal('fyi')], { description: 'request=请求对方执行；result=交付结果；fyi=仅知会不唤醒' }),
        content: Type.String({ description: '协作内容：说清上下文、期望与验收标准（2000 字以内）' }),
      }),
      execute: async (_toolCallId, params) => {
        const context = binding.relayContext
        if (!context) throw new Error('当前会话没有群内智能体协作上下文。')
        const result = await dispatcher.dispatch(context, { toolCallId:_toolCallId, toAgentRef: params.to, intent: params.intent, content: params.content })
        if (!result.ok) throw new Error(result.roster?.length ? `${result.error}（当前可用智能体：${result.roster.join('、')}）` : result.error)
        const outcome = result.jobQueued ? '协作任务已排队，将在本回合群消息发布后执行' : '对方不会被唤醒，将在下次运行时看到'
        return {
          content: [{ type: 'text', text: `已发送协作消息给 ${params.to}（${params.intent}，${outcome}）。` }],
          details: { relay: true, intent: params.intent, messageId: result.messageId },
        }
      },
    }))
  }
}

function convertAgentEvent(event: AgentEvent, runId: string): RuntimeStreamEvent[] {
  const source = PI_RUNTIME_DESCRIPTOR.id
  switch (event.type) {
    case 'text_delta': return [{ type: 'text_delta', runId, source, delta: event.delta, partial: event.partial }]
    case 'reasoning_delta': return [{ type: 'reasoning_delta', runId, source, delta: event.delta, partial: event.partial }]
    case 'tool_call': return [
      { type: 'tool_started', runId, source, toolCallId: event.toolCallId, toolName: event.toolName },
      { type: 'tool_call', runId, source, toolCallId: event.toolCallId, toolName: event.toolName, arguments: event.arguments },
    ]
    case 'tool_result': return [{ type: 'tool_result', runId, source, toolCallId: event.toolCallId, toolName: event.toolName, content: event.content, isError: event.isError }]
    case 'subagent_started': return [{ type: 'subagent_started', runId, source, subagentId: event.subagentId, parentSessionId: event.parentSessionId, label: event.label, task: event.task, mode: event.mode, harness: event.harness }]
    case 'subagent_status': return [{ type: 'subagent_status', runId, source, subagentId: event.subagentId, status: event.status, summary: event.summary }]
    case 'subagent_event': return [{ type: 'subagent_event', runId, source, subagentId: event.subagentId, event: event.event }]
    case 'subagent_completed': return [{ type: 'subagent_completed', runId, source, subagentId: event.subagentId, output: event.output }]
    case 'error':
    case 'done': return []
  }
}

function piCheckpoint(session: AgentSession, result: { summary?: string }): RuntimeContextCheckpoint {
  return {
    harness: 'pi',
    version: 1,
    createdAt: Date.now(),
    summary: result.summary,
    // Pi messages are plain serializable records. Cloning here prevents later
    // native session mutations from changing an already emitted checkpoint.
    data: { messages: JSON.parse(JSON.stringify(session.messages)) as PiNativeMessage[] },
  }
}

function checkpointMessages(checkpoint: RuntimeContextCheckpoint | undefined): PiNativeMessage[] {
  if (checkpoint?.harness !== 'pi' || checkpoint.version !== 1) return []
  const data = checkpoint.data && typeof checkpoint.data === 'object' ? checkpoint.data as { messages?: unknown } : {}
  if (!Array.isArray(data.messages)) return []
  const messages = data.messages as PiNativeMessage[]
  const boundary = messages.reduce((time, m) => m.role === 'compactionSummary' ? Math.max(time, m.timestamp) : time, 0)
  // Restoring resolved messages has no native entry IDs. Usage from retained
  // pre-compaction answers describes the OLD input size, not this checkpoint.
  // Let Pi estimate the restored context instead of immediately compacting it again.
  return messages.map(m => m.role === 'assistant' && m.timestamp <= boundary
    ? { ...m, usage: { ...m.usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } } : m)
}

/** Pi owns native sessions and all framework-neutral run invariants directly. */
export class PiAdapter implements RuntimeDriver {
  readonly descriptor = PI_RUNTIME_DESCRIPTOR
  readonly features = PI_RUNTIME_FEATURES
  private readonly sessions = new Map<string, PiSessionBinding>()
  private readonly sessionStore: SessionStore
  private readonly approvalService: ApprovalService
  private readonly nativeSessionFactory?: PiNativeSessionFactory
  private readonly childWrites?: { owner: string; guard: SubagentWrites; remote: boolean }
  private readonly remoteTools?: RemoteToolExecutor
  private readonly memory?: RuntimeMemoryExecutor
  private readonly schedule?: RuntimeScheduleExecutor
  private readonly followup?: RuntimeFollowupExecutor
  private readonly relay?: { dispatcher: RelayDispatcher }

  constructor(options?: { childWrites?: { owner: string; guard: SubagentWrites; remote: boolean }; sessionStore?: SessionStore; approvalService?: ApprovalService; nativeSessionFactory?: PiNativeSessionFactory; relay?: { dispatcher: RelayDispatcher }; remoteTools?: RemoteToolExecutor; memory?: RuntimeMemoryExecutor; followup?: RuntimeFollowupExecutor; schedule?: RuntimeScheduleExecutor }) {
    this.sessionStore = options?.sessionStore ?? new SessionStore()
    this.approvalService = options?.approvalService ?? getApprovalService()
    this.nativeSessionFactory = options?.nativeSessionFactory
    this.childWrites = options?.childWrites
    this.remoteTools = options?.remoteTools
    this.followup = options?.followup
    this.schedule = options?.schedule
    this.memory = options?.memory
    if(this.memory&&!this.remoteTools)throw new Error('Cloud memory requires an explicitly managed remote-tool session.')
    if (this.remoteTools && this.nativeSessionFactory) throw new Error('Remote tools require the managed Pi session factory.')
    this.relay = options?.relay
  }

  canUse(): { usable: boolean; reason?: string } {
    // The module is a static import above, so reaching this method proves it
    // loaded successfully. require.resolve() is not a valid availability check
    // for Pi's ESM-only conditional exports and reports a false negative.
    return { usable: true }
  }

  async createSession(request: RuntimeSessionRequest): Promise<RuntimeSessionRef> {
    if (this.remoteTools && (request.agentConfig.harnessConfig.nativeToolMode || request.agentConfig.catalogSkills?.length)) throw new Error('Remote tool sessions require no native tool mode and no local Skill paths.')
    if (!request.workspace || !isAbsolute(request.workspace)) throw new Error('Pi runtime requires an absolute Workspace')
    const ref = request.runtimeSession ?? { type: 'pi', id: request.systemSessionId || randomUUID() }
    if (ref.type !== 'pi') throw new Error(`Runtime session type ${ref.type} cannot be opened by pi`)
    const existing = this.sessions.get(ref.id)
    if (existing?.nativeOpening) await existing.nativeOpening.catch(() => undefined)
    if (existing?.active) throw new Error(`Runtime session ${ref.id} is busy`)
    const nextFingerprint = `${piRuntimeFingerprint(request.agentConfig)}|relay:${Boolean(existing?.relaySeen)}`
    if (existing?.native && (existing.native.runtimeFingerprint !== nextFingerprint || existing.workspace !== request.workspace)) {
      await this.disposeNative(existing.native)
      existing.native = undefined
    }
    const binding: PiSessionBinding = existing ?? {
      ref,
      systemSessionId: request.systemSessionId || ref.id,
      agentConfig: request.agentConfig,
      workspace: request.workspace,
    }
    binding.ref = ref
    binding.systemSessionId = request.systemSessionId || binding.systemSessionId
    binding.agentConfig = request.agentConfig
    binding.workspace = request.workspace
    this.sessions.set(ref.id, binding)
    this.sessionStore.set(binding.systemSessionId, ref.id, 'pi')
    return ref
  }

  submit(ref: RuntimeSessionRef, request: RuntimeSubmitRequest): RuntimeSubmitHandle {
    const binding = this.requireSession(ref)
    if (binding.active) throw new Error(`Runtime session ${ref.id} already has an active run`)
    binding.relayContext = request.relayContext
    if (request.relayContext) binding.relaySeen = true
    const runId = randomUUID()
    const queue = new AsyncEventQueue<RuntimeStreamEvent>()
    const active:PiActiveRun = {
      deadlineAt: request.deadlineAt,
      result:Promise.resolve({}),
      runId,
      queue,
      cancelRequested: false,
      startedAt: performance.now(),
      outputText: '',
      usage: new PiUsageAccumulator(),
      pendingMessages: [],
      danglingToolCalls: new Map<string, ToolCallBlock>(),
    }

    active.result = Promise.resolve().then(async (): Promise<RuntimeTurnResult> => {
      queue.push({ type: 'run.started', runId, source: 'pi', payload: { task: request.query } })
      let unsubscribe: (() => void) | undefined
      const tokenUsage = active.usage
      let terminal = false
      let contextSummary = request.contextCheckpoint?.summary
      const finish = (event: RuntimeStreamEvent) => {
        if (terminal) return
        terminal = true
        queue.push(event)
      }
      try {
        const native = await this.nativeFor(binding, request)
        queue.push({ type: 'runtime.timing', runId, source: 'pi', phase: 'native_ready', elapsedMs: Math.round(performance.now() - active.startedAt) })
        if (active.cancelRequested) {
          binding.interruptState = this.interruptFor(active)
          finish({ type: 'run.cancelled', runId, source: 'pi', reason: 'cancelled' })
          return { outputText: active.outputText, usage: tokenUsage.usage, runtimeSessionId: ref.id, error: 'cancelled' }
        }
        const nativeEvents = new AsyncEventQueue<PiNativeSessionEvent>()
        const mapper = new PiEventMapper()
        unsubscribe = native.session.subscribe((event) => nativeEvents.push(event))
        const prompt = native.session.prompt(request.query)
        prompt.then(() => nativeEvents.end(), (error) => nativeEvents.fail(error))
        let failure: string | undefined
        let finalText: string | undefined
        let attemptText=0,attemptReasoning=0
        for await (const nativeEvent of nativeEvents.iterate()) {
          if(nativeEvent.type==='message_start'&&nativeEvent.message.role==='assistant'){attemptText=0;attemptReasoning=0}
          if(nativeEvent.type==='auto_retry_start'){
            active.outputText=attemptText?active.outputText.slice(0,-attemptText):active.outputText
            queue.push({type:'model_retry',runId,source:'pi',state:'retrying',attempt:nativeEvent.attempt,maxAttempts:nativeEvent.maxAttempts,delayMs:nativeEvent.delayMs,discardTextChars:attemptText,discardReasoningChars:attemptReasoning})
            attemptText=0;attemptReasoning=0;failure=undefined;finalText=undefined
            continue
          }
          if(nativeEvent.type==='auto_retry_end'){
            if(!nativeEvent.success)failure=nativeEvent.finalError||failure||'Model response retry failed'
            queue.push({type:'model_retry',runId,source:'pi',state:nativeEvent.success?'recovered':'failed',attempt:nativeEvent.attempt})
            continue
          }

          if(nativeEvent.type==='message_start'&&nativeEvent.message.role==='user'){
            const content=nativeEvent.message.content
            const text=typeof content==='string'?content:content.filter(block=>block.type==='text').map(block=>block.text).join('')
            const index=active.pendingMessages.findIndex(item=>item.message===text)
            if(index>=0){const [delivered]=active.pendingMessages.splice(index,1);queue.push({type:'message.delivered',runId,source:'pi',...delivered})}
          }

          tokenUsage.accept(nativeEvent)
          if (nativeEvent.type === 'agent_end') {
            const last = [...nativeEvent.messages].reverse().find(message => message.role === 'assistant')
            finalText = last?.role === 'assistant'
              ? last.content.filter(block => block.type === 'text').map(block => block.text).join('') : ''
          }
          if(nativeEvent.type==='summarization_retry_scheduled'){queue.push({type:'context_compaction.retry',runId,source:'pi',attempt:nativeEvent.attempt,maxAttempts:nativeEvent.maxAttempts,delayMs:nativeEvent.delayMs});continue}
          if (nativeEvent.type === 'compaction_start') {
            queue.push({ type: 'context_compaction.started', runId, source: 'pi', reason: nativeEvent.reason })
            continue
          }
          if (nativeEvent.type === 'compaction_end') {
            if (nativeEvent.result) {
              contextSummary = nativeEvent.result.summary
              queue.push({
                type: 'context_compaction.completed', runId, source: 'pi', reason: nativeEvent.reason,
                summary: nativeEvent.result.summary,
                tokensBefore: nativeEvent.result.tokensBefore,
                estimatedTokensAfter: nativeEvent.result.estimatedTokensAfter,
                checkpoint: piCheckpoint(native.session, nativeEvent.result),
              })
            } else {
              queue.push({
                type: 'context_compaction.failed', runId, source: 'pi', reason: nativeEvent.reason,
                message: nativeEvent.errorMessage || (nativeEvent.aborted ? 'Context compaction was cancelled' : 'Context compaction failed'),
                aborted: nativeEvent.aborted,
              })
            }
            continue
          }
          for (const event of mapper.convert(nativeEvent)) {
            if (!active.modelActivity && ['text_delta', 'reasoning_delta', 'tool_call'].includes(event.type)) {
              active.modelActivity = true
              queue.push({ type: 'runtime.timing', runId, source: 'pi', phase: 'model_activity', elapsedMs: Math.round(performance.now() - active.startedAt) })
            }
            if (event.type === 'text_delta'){active.outputText += event.delta;attemptText+=event.delta.length}
            if(event.type==='reasoning_delta')attemptReasoning+=event.delta.length
            if (event.type === 'tool_call') active.danglingToolCalls.set(event.toolCallId, {
              type: 'tool_call', id: event.toolCallId, name: event.toolName, arguments: event.arguments,
            })
            if (event.type === 'tool_result') active.danglingToolCalls.delete(event.toolCallId)
            if (event.type === 'error') failure = event.message
            // Pi can finish an internal agent loop, compact its context, then
            // continue within this same prompt. Only the latest loop decides the
            // settled outcome; an earlier length stop must not poison recovery.
            // The message names the budget the gateway actually applied, not the one requested.
            if (event.type === 'done') failure = event.stopReason === 'length'
              ? outputTruncatedMessage(binding.outputTokenLimit ?? outputTokenCap(binding.agentConfig)) : undefined
            for (const converted of convertAgentEvent(event, runId)) queue.push(converted)
          }
        }
        await prompt
        if (active.cancelRequested) {
          binding.interruptState = this.interruptFor(active)
          finish({ type: 'run.cancelled', runId, source: 'pi', reason: 'cancelled' })
          return { outputText: active.outputText, usage: tokenUsage.usage, runtimeSessionId: ref.id, error: 'cancelled' }
        }
        if (failure) {
          if(/Anthropic stream ended (?:before message_stop|without a stop reason)/i.test(failure))failure=`模型响应中途断开，未收到完整结束信号；自动重试后仍未恢复。原始错误：${failure}`
          finish({ type: 'run.failed', runId, source: 'pi', message: failure })
          return { outputText: active.outputText, usage: tokenUsage.usage, runtimeSessionId: ref.id, error: failure }
        }
        binding.interruptState = undefined
        const contextCheckpoint = request.captureContext ? piCheckpoint(native.session, { summary: contextSummary }) : undefined
        finish({ type: 'run.completed', runId, source: 'pi', usage: tokenUsage.usage, finalText })
        return { outputText: active.outputText, usage: tokenUsage.usage, runtimeSessionId: ref.id,
          ...(contextCheckpoint ? { contextCheckpoint } : {}),
        }
      } catch (error) {
        if (active.cancelRequested) {
          binding.interruptState = this.interruptFor(active)
          finish({ type: 'run.cancelled', runId, source: 'pi', reason: 'cancelled' })
          return { outputText: active.outputText, usage: tokenUsage.usage, runtimeSessionId: ref.id, error: 'cancelled' }
        }
        const message = error instanceof Error ? error.message : String(error)
        finish({ type: 'run.failed', runId, source: 'pi', message })
        return { outputText: active.outputText, usage: tokenUsage.usage, runtimeSessionId: ref.id, error: message }
      } finally {
        await active.children?.stop()
        unsubscribe?.()
        if (binding.active?.runId === runId) binding.active = undefined
        binding.relayContext = undefined
        queue.end()
      }
    })
    binding.active = active
    return { runId, events: queue.iterate(), result: active.result, cancel: () => this.cancelTurn(ref, runId) }
  }

  async cancelTurn(ref: RuntimeSessionRef, runId: string): Promise<void> {
    const binding = this.sessions.get(ref.id)
    const active = binding?.active
    if (!binding || !active || active.runId !== runId) return
    if (!active.cancelPromise) {
      active.cancelRequested = true
      active.cancelPromise = Promise.all([
        active.children?.stop() ?? Promise.resolve(),
        binding.native?.session.isStreaming ? binding.native.session.abort() : Promise.resolve(),
        this.approvalService.cancelAllPending(binding.systemSessionId),
      ]).then(() => undefined)
    }
    return active.cancelPromise
  }

  async sendMessage(ref: RuntimeSessionRef, runId: string, message: string, mode: RuntimeMessageDeliveryMode): Promise<void> {
    const binding = this.sessions.get(ref.id)
    if (!binding?.active || binding.active.runId !== runId || !binding.native?.session.isStreaming) {
      throw new Error(`Runtime run is no longer active: ${runId}`)
    }
    const pending={message,mode};binding.active.pendingMessages.push(pending)
    try{
      if (mode === 'steer') await binding.native.session.steer(message)
      else await binding.native.session.followUp(message)
    }catch(error){binding.active.pendingMessages=binding.active.pendingMessages.filter(item=>item!==pending);throw error}

  }

  async compactSession(ref: RuntimeSessionRef, instructions?: string): Promise<RuntimeCompactionResult> {
    const binding = this.requireSession(ref)
    if (binding.active) throw new Error(`Runtime session ${ref.id} is busy`)
    if (!binding.native) throw new Error('Pi session is not loaded; send a message before compacting it')
    const result = await binding.native.session.compact(instructions)
    return {
      summary: result.summary,
      tokensBefore: result.tokensBefore,
      estimatedTokensAfter: result.estimatedTokensAfter,
      checkpoint: piCheckpoint(binding.native.session, result),
    }
  }

  getInterruptState(sessionId: string): InterruptState | undefined {
    return this.sessions.get(sessionId)?.interruptState
  }

  clearInterruptState(sessionId: string): void {
    const binding = this.sessions.get(sessionId)
    if (binding) binding.interruptState = undefined
  }

  async closeSession(ref: RuntimeSessionRef): Promise<void> {
    const binding = this.sessions.get(ref.id)
    if (!binding) return
    if (binding.active) {
      const result = binding.active.result
      await this.cancelTurn(ref, binding.active.runId).catch(() => undefined)
      await result.catch(() => undefined)
    }
    if (binding.nativeOpening) await binding.nativeOpening.catch(() => undefined)
    await this.approvalService.cancelAllPending(binding.systemSessionId)
    if (binding.native) await this.disposeNative(binding.native)
    this.sessions.delete(ref.id)
    this.sessionStore.delete(binding.systemSessionId)
  }

  /** Rebuild the native runtime for an existing session without starting a
   * turn, replaying the same durable history the next submit would send. A
   * later real submit then reuses this native (same fingerprint; the prompt
   * refreshes through before_agent_start) instead of paying the cold-start
   * chain. Direct-message sessions only: a relay-bearing room turn must not
   * hit a native prewarmed without its relay extension. */
  async prewarm(ref: RuntimeSessionRef, request: Pick<RuntimeSubmitRequest, 'systemPrompt' | 'history' | 'contextCheckpoint'>): Promise<void> {
    const binding = this.sessions.get(ref.id)
    if (!binding || binding.native || binding.active || binding.relaySeen) return
    await this.nativeFor(binding, { query: '', relayContext: undefined, ...request })
  }

  async listTools(agentConfig: AgentConfig): Promise<Tool[]> {
    return piToolsForPermissionMode(
      agentConfig.harnessConfig.permissionMode as string | undefined,
      process.platform,
      agentConfig.harnessConfig.subagentsEnabled === true,
    ).map((name) => ({ name, description: `Execute ${name}`, parameters: { type: 'object', properties: {} } }))
  }

  private async nativeFor(binding: PiSessionBinding, request: RuntimeSubmitRequest): Promise<PiNativeRuntime> {
    binding.currentSystemPrompt = request.systemPrompt
    if (binding.nativeOpening) {
      await binding.nativeOpening.catch(() => undefined)
      // A foreground request may carry newer configuration or prompt context.
      binding.currentSystemPrompt = request.systemPrompt
    }
    const fingerprint = `${piRuntimeFingerprint(binding.agentConfig)}|relay:${Boolean(binding.relaySeen)}`
    if (binding.native?.runtimeFingerprint === fingerprint
      && (binding.native.systemPrompt === request.systemPrompt || !this.nativeSessionFactory)) return binding.native
    const opening = this.buildNative(binding, request, fingerprint)
    binding.nativeOpening = opening
    try { return await opening }
    finally { if (binding.nativeOpening === opening) binding.nativeOpening = undefined }
  }

  private async buildNative(binding: PiSessionBinding, request: RuntimeSubmitRequest, fingerprint: string): Promise<PiNativeRuntime> {
    if (binding.native) await this.disposeNative(binding.native)
    if (this.nativeSessionFactory) {
      const session = await this.nativeSessionFactory({
        agentConfig: binding.agentConfig,
        systemSessionId: binding.systemSessionId,
        workspace: binding.workspace,
        request,
      })
      binding.native = { session, runtimeFingerprint: fingerprint, systemPrompt: request.systemPrompt }
      return binding.native
    }
    const coldStartAt = performance.now()
    const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false, allowModelNetwork: false })
    const catalog=modelRuntime.getModels().find(model=>model.id===binding.agentConfig.llmModel&&model.provider===binding.agentConfig.llmProvider)||modelRuntime.getModels().find(model=>model.id===binding.agentConfig.llmModel)
    const model:PiNativeModel=toPiModel(binding.agentConfig,catalog)
    // Pi's built-in OpenAI provider chooses Responses independently of model.api.
    // Compose an explicit provider so managed compatible gateways retain our protocol.
    modelRuntime.registerProvider(model.provider, { api: model.api, baseUrl: model.baseUrl, models: [model] })
    const apiKey = String(binding.agentConfig.harnessConfig.apiKey || '')
    if (apiKey) await modelRuntime.setRuntimeApiKey(model.provider, apiKey)
    const tModelRuntime = performance.now()
    const subagents = binding.agentConfig.harnessConfig.subagentsEnabled === true && !binding.relaySeen
    const child = binding.agentConfig.harnessConfig.subagentChild === true
    const approvalExtensions: PiInlineExtension[] = this.remoteTools ? [piRemoteTools((toolCallId, operation, signal) => {
      const active = binding.active
      if (!active || active.cancelRequested) throw new Error('Remote tool Run has ended.')
      return this.remoteTools!({ sessionId: binding.systemSessionId, runId: active.runId, toolCallId, operation }, signal)
    },this.memory?async(toolCallId,operation,signal)=>{
      const active=binding.active
      if(!active||active.cancelRequested)throw new Error('Memory Run has ended.')
      return this.memory!({sessionId:binding.systemSessionId,runId:active.runId,toolCallId,operation},signal)
    }:undefined,binding.agentConfig.harnessConfig.remoteDevice===true)] : [createPiApprovalGateExtension(binding.agentConfig, binding.systemSessionId, this.approvalService)]
    if (this.schedule && !child) approvalExtensions.push(piScheduleTool((toolCallId, operation, signal) => {
      const active = binding.active
      if (!active || active.cancelRequested) throw new Error('Follow-up Run has ended.')
      return this.schedule!({sessionId: binding.systemSessionId, runId: active.runId, toolCallId, operation}, signal)
    }))
    if (this.followup && !child) approvalExtensions.push(piFollowupTool((toolCallId, operation, signal) => {
      const active = binding.active
      if (!active || active.cancelRequested) throw new Error('Follow-up Run has ended.')
      return this.followup!({sessionId: binding.systemSessionId, runId: active.runId, toolCallId, operation}, signal)
    }))
    if(!this.remoteTools&&process.env.SYNBEAT_EXECUTOR_LOCAL_WORKSPACE&&binding.agentConfig.harnessConfig.nativeToolMode){
      approvalExtensions.push(piNativeTools(binding.workspace,String(binding.agentConfig.harnessConfig.nativeToolMode),!binding.relaySeen,!child&&binding.agentConfig.harnessConfig.nativeMcp===true))
    }
    if (this.childWrites) approvalExtensions.push(pi => {
      pi.on('tool_call', event => {
        try {
          const paths = childWritePaths(event.toolName, event.input, binding.workspace, this.childWrites!.remote)
          if (paths !== undefined) this.childWrites!.guard.claim(this.childWrites!.owner, paths)
        } catch (error) { return {block: true, reason: error instanceof Error ? error.message : String(error)} }
      })
    })
    if (child) approvalExtensions.push(pi => {
      pi.on('tool_call', event => /memory|delegate|subagent|send[_-]|schedule|cron|manage_team|manage_followup/i.test(event.toolName)
        ? { block: true, reason: 'Temporary subagents cannot manage memory, messaging, scheduling or delegation.' } : undefined)
    })
    approvalExtensions.push(pi => {
      pi.on('context', event => ({messages:replayablePiMessages(event.messages,model)}))
      pi.on('before_provider_request', () => {
        const active = binding.active
        if (active && !active.modelRequested) {
          active.modelRequested = true
          active.queue.push({ type: 'runtime.timing', runId: active.runId, source: 'pi', phase: 'model_request', elapsedMs: Math.round(performance.now() - active.startedAt) })
        }
      })
      if (model.api === 'openai-completions' && /^glm-5\.3$/i.test(model.id) && piThinkingLevel(binding.agentConfig, model) === 'off') {
        pi.on('before_provider_request', event => {
          // Pi may synthesize a level or an explicit disabled switch. Let
          // the endpoint choose both defaults when the agent did not opt in.
          if (!event.payload || typeof event.payload !== 'object') return
          const payload = { ...event.payload } as Record<string, unknown>
          delete payload.reasoning_effort
          delete payload.thinking
          return payload
        })
      }
      // The beta pool's budget is the gateway's to enforce and report, so a
      // length stop stays truthful after an administrator changes it mid-run.
      pi.on('after_provider_response', event => {
        const limit = Number(Object.entries(event.headers).find(([name]) => name.toLowerCase() === 'x-synbeat-max-output-tokens')?.[1])
        if (Number.isSafeInteger(limit) && limit > 0) binding.outputTokenLimit = limit
      })
    })
    // Group context and managed memory can change each turn. Refresh the
    // effective prompt through Pi's public extension event without reloading
    // the SDK, extensions, tools or accumulated native message history.
    const originalSystemPrompt = this.remoteTools ? request.systemPrompt ?? '' : request.systemPrompt
    approvalExtensions.push((pi) => {
      pi.on('before_agent_start', (event) => {
        if (binding.currentSystemPrompt === undefined && !this.remoteTools) return undefined
        // Retain Pi's generated Skill/tool instructions after the managed
        // prefix while refreshing the Hub's current group/memory context.
        const suffix = originalSystemPrompt && event.systemPrompt.startsWith(originalSystemPrompt)
          ? event.systemPrompt.slice(originalSystemPrompt.length) : `\n\n${event.systemPrompt}`
        const toolsPrompt = this.remoteTools
          ? suffix.replace(/(^|\r?\n)Current working directory: ([^\r\n]*)/g, (line, prefix: string, cwd: string) => cwd.replaceAll('\\', '/').toLowerCase() === binding.workspace.replaceAll('\\', '/').toLowerCase() ? prefix + 'Tool working directory: the selected execution workspace. Use paths relative to its root.' : line)
          : suffix
        return { systemPrompt: (binding.currentSystemPrompt ?? '') + toolsPrompt }
      })
    })
    if (this.relay && (binding.relaySeen || request.relayContext)) {
      approvalExtensions.push(createPiRelayExtension(binding, this.relay.dispatcher))
    }
    if (subagents) approvalExtensions.push(pi => pi.registerTool({
      name: SUBAGENT_TOOL, label: '临时子智能体', description: SUBAGENT_DESCRIPTION,
      parameters: Type.Object({ tasks: Type.Array(Type.Object({ label: Type.String({ minLength: 1, maxLength: 80 }), task: Type.String({ minLength: 1, maxLength: 12000 }) }, { additionalProperties: false }), { minItems: 1, maxItems: 3 }) }, { additionalProperties: false }),
      execute: async (_callId, input, signal) => {
        const active = binding.active
        if (!active || active.cancelRequested || binding.relaySeen || binding.agentConfig.harnessConfig.subagentsEnabled !== true) throw new Error('Subagents are available only in an active private conversation.')
        const childWrites = new SubagentWrites()
        active.children ??= new ManagedSubagents({
          agent: binding.agentConfig, workspace: binding.workspace, parentSessionId: binding.systemSessionId, parentRunId: active.runId,
          parentDeadlineAt: active.deadlineAt, systemPrompt: binding.currentSystemPrompt,
          createDriver: childId => new PiAdapter({ childWrites: { owner: childId, guard: childWrites, remote: Boolean(this.remoteTools) }, approvalService: childApprovals(this.approvalService, binding.systemSessionId),
            ...(this.remoteTools ? { remoteTools: (input, signal) => {
              if (binding.active !== active || active.cancelRequested) throw new Error('Subagent parent environment is no longer active.')
              return this.remoteTools!({ ...input, sessionId: binding.systemSessionId, runId: active.runId, toolCallId: `child-${childId}-${createHash('sha256').update(input.toolCallId).digest('hex').slice(0, 24)}` }, signal)
            } } : {}),
          }),
          emit: event => active.queue.push(event), usage: usage => active.usage.add(usage),
        })
        return { content: [{ type: 'text' as const, text: JSON.stringify(await active.children.execute(input, signal)) }], details: {} }
      },
    }))
    const resourceLoader = await createPiCatalogResourceLoader(binding.agentConfig, binding.workspace, originalSystemPrompt, approvalExtensions)
    const tLoader = performance.now()
    const sessionManager = SessionManager.inMemory(binding.workspace)
    const restoredMessages = checkpointMessages(request.contextCheckpoint)
    const tailMessages = request.history?.length ? toPiMessages(request.history, model) as PiNativeMessage[] : []
    for (const message of [...restoredMessages, ...tailMessages]) sessionManager.appendMessage(message as any)
    const { session } = await createAgentSession({
      cwd: binding.workspace,
      agentDir: managedPiAgentDir(binding.agentConfig, binding.workspace),
      model,
      modelRuntime,
      thinkingLevel: piThinkingLevel(binding.agentConfig, model),
      settingsManager: SettingsManager.inMemory(),
      ...(resourceLoader ? { resourceLoader } : {}),
      sessionManager,
      tools: this.remoteTools
        ? [
          ...(binding.agentConfig.harnessConfig.permissionMode === 'explore' ? ['read'] : binding.agentConfig.harnessConfig.permissionMode === 'accept_edits' ? ['read', 'write', 'edit'] : ['read', 'write', 'edit', 'bash']),
          ...(binding.agentConfig.harnessConfig.remoteMcp === true && !child ? ['mcp'] : []),
          ...(this.memory && !child ? ['memory'] : []),
          ...(this.followup && !child ? ['manage_followup'] : []),
          ...(this.schedule && !child ? ['manage_schedule'] : []),
          ...(subagents ? [SUBAGENT_TOOL] : []),
          ...(this.relay && binding.relaySeen ? [RELAY_TOOL_NAME, 'manage_schedule', 'manage_followup', ...(binding.relayContext?.teamSteward ? ['manage_team'] : [])] : []),
        ]
        : [...piToolsForPermissionMode(binding.agentConfig.harnessConfig.permissionMode as string | undefined, process.platform, subagents, Boolean(this.relay && binding.relaySeen), Boolean(binding.relayContext?.teamSteward)), ...(!child && process.env.SYNBEAT_EXECUTOR_LOCAL_WORKSPACE && binding.agentConfig.harnessConfig.nativeToolMode ? ['memory', ...(binding.agentConfig.harnessConfig.nativeMcp?['mcp']:[]), ...(!binding.relaySeen?['manage_followup','manage_schedule']:[])] : [])],
    })
    const tSession = performance.now()
    console.error(`[pi-cold-start] session=${binding.systemSessionId.slice(0, 8)} total=${(tSession - coldStartAt).toFixed(0)}ms modelRuntime=${(tModelRuntime - coldStartAt).toFixed(0)}ms loader=${(tLoader - tModelRuntime).toFixed(0)}ms createAgentSession=${(tSession - tLoader).toFixed(0)}ms history=${restoredMessages.length + tailMessages.length} skills=${(binding.agentConfig.catalogSkills || []).length}`)
    binding.native = { session, runtimeFingerprint: fingerprint, systemPrompt: request.systemPrompt }
    return binding.native
  }

  private interruptFor(active: PiActiveRun): InterruptState {
    return {
      interrupted: true,
      reason: 'cancelled',
      timestamp: Date.now(),
      partialOutput: active.outputText,
      danglingToolCalls: [...active.danglingToolCalls.values()],
    }
  }

  private async disposeNative(runtime: PiNativeRuntime): Promise<void> {
    if (runtime.session.isStreaming) await runtime.session.abort().catch(() => undefined)
    runtime.session.dispose()
  }

  private requireSession(ref: RuntimeSessionRef): PiSessionBinding {
    const binding = this.sessions.get(ref.id)
    if (!binding || ref.type !== 'pi') throw new Error(`Runtime session not found: ${ref.id}`)
    return binding
  }
}
