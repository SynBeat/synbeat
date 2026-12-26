/**
 * @synbeat/types — 统一类型层
 *
 * Harnesses share these interfaces and provide their own implementations.
 */

export * from './agent-memory.js'
export * from './memory-document.js'
export * from './memory-operations.js'
export * from './executor-wire.js'
export * from './agent-access.js'
export * from './native-runtime.js'

export interface RoomExecutionPermissions {
  read_only: boolean
  permission_mode: 'request' | 'full'
  network_enabled: boolean
}

/** Internal owner consent; HTTP joins accept a boolean and derive resource settings on the server. */
export type RoomJoinConsent = boolean | RoomExecutionPermissions

// ===== Content Blocks =====

export interface TextBlock {
  type: 'text'
  text: string
}

export interface ReasoningBlock {
  type: 'reasoning'
  text: string
}

export interface ToolCallBlock {
  type: 'tool_call'
  id: string
  name: string
  arguments: string
}

export interface ToolResultBlock {
  type: 'tool_result'
  toolCallId: string
  toolName: string
  content: string
  isError: boolean
}

export type ContentBlock = TextBlock | ReasoningBlock | ToolCallBlock | ToolResultBlock

// ===== Messages =====

export interface UserMessage {
  role: 'user'
  content: ContentBlock[]
  id?: string
  timestamp?: number
}

export interface AssistantMessage {
  role: 'assistant'
  content: ContentBlock[]
  id?: string
  model?: string
  provider?: string
  usage?: TokenUsage
  stopReason?: StopReason
}

export interface SystemMessage {
  role: 'system'
  content: ContentBlock[]
}

export type Message = UserMessage | AssistantMessage | SystemMessage

export interface TokenUsage {
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
}

export type StopReason = 'stop' | 'length' | 'tool_use' | 'error' | 'cancelled'

// ===== Interrupt System =====

/** Interrupt action — 中断后的动作 */
export type InterruptAction = 'terminate' | 'interrupt_and_continue' | 'bypass'

/** Interrupt decision — 中断决策结果 */
export interface InterruptDecision {
  action: InterruptAction
  reason: string
  continuationMessage?: string  // interrupt_and_continue 时注入的提示词
}

/** Interrupt state — 中断状态 */
export interface InterruptState {
  /** 是否已中断 */
  interrupted: boolean
  /** 中断原因 */
  reason?: string
  /** 中断时间戳 */
  timestamp?: number
  /** 已累积的文本输出 */
  partialOutput?: string
  /** 悬挂的工具调用（未完成） */
  danglingToolCalls?: ToolCallBlock[]
}

/** Interruptable — allows callers to request cancellation. */
export interface Interruptable {
  /** 检查是否应该中断 */
  checkInterrupt(context: unknown): Promise<InterruptDecision>
  /** 执行中断 */
  interrupt(reason: string): Promise<void>
  /** 保存中断状态 */
  saveInterruptState(): Promise<InterruptState>
  /** 恢复中断状态 */
  restoreInterruptState(state: InterruptState): Promise<void>
}

// ===== Harness Capabilities =====

/** HarnessCapabilities — 声明每个harness的能力 */
export interface HarnessCapabilities {
  /** 是否支持认证 */
  authentication: boolean
  /** 是否支持模型选择 */
  modelSelection: boolean
  /** 是否支持推理强度 */
  reasoningEffort: boolean
  /** 是否支持推理流式 */
  reasoningStream: boolean
  /** 是否支持工具流式 */
  toolStream: boolean
  /** 是否支持会话恢复 */
  sessionResume: boolean
  /** 是否支持附件 */
  attachments: boolean
  /** 是否支持技能投影 */
  skillsProjection: boolean
  /** 是否支持MCP投影 */
  mcpProjection: boolean
  /** 是否支持提供者技能发现 */
  providerSkillsDiscovery: boolean
  /** 是否支持提供者MCP发现 */
  providerMcpDiscovery: boolean
  /** 是否支持MCP工具白名单 */
  mcpToolAllowlist: boolean
}

/** ProviderCatalogItem — 提供者目录项 */
export interface ProviderCatalogItem {
  id: string
  name: string
  comingSoon: boolean
  capabilities: HarnessCapabilities
}

// ===== Approval Service =====

/** ApprovalDecision — 审批决策 */
export type ApprovalDecision = 'approved' | 'rejected' | 'timeout'

/** ApprovalRequest — 审批请求 */
export interface ApprovalRequest {
  id: string
  sessionId: string
  /** Digest of the exact tool name and canonical arguments being approved. */
  actionDigest: string
  toolName: string
  toolInput: Record<string, unknown>
  severity: 'low' | 'medium' | 'high'
  summary: string
  createdAt: number
  timeoutMs: number
}

/** ApprovalService — 统一的工具审批服务 */
export interface ApprovalService {
  /** 创建审批请求 */
  createRequest(request: Omit<ApprovalRequest, 'id' | 'createdAt' | 'actionDigest'>, runId?: string): Promise<ApprovalRequest>
  /** 等待审批结果 */
  waitForDecision(requestId: string, timeoutMs?: number): Promise<ApprovalDecision>
  /** 批准请求 */
  approve(requestId: string, decidedBy?: string): Promise<void>
  /** 拒绝请求 */
  reject(requestId: string, reason?: string, decidedBy?: string): Promise<void>
  /** Cancel one operation without recording a human rejection. Required by cloud egress. */
  cancelRequest?(requestId: string, reason?: string): Promise<void>
  /** 获取待处理请求 */
  getPendingRequests(sessionId: string): Promise<ApprovalRequest[]>
  /** 取消所有待处理请求 */
  cancelAllPending(sessionId: string): Promise<void>
}

// ===== Event Mapper =====

/** EventMapper — 事件映射器基类 */
export interface EventMapper<TNativeEvent = unknown> {
  /** 转换原生事件为AgentEvent */
  convert(event: TNativeEvent): AgentEvent[]
  /** 重置状态 */
  reset(): void
}

// ===== Session Persistence =====

/** SessionMapping — session映射 */
export interface SessionMapping {
  /** SynBeat session ID */
  synbeatSessionId: string
  /** 原生session ID */
  nativeSessionId: string
  /** harness类型 */
  harnessKind: string
  /** 创建时间 */
  createdAt: number
  /** 最后访问时间 */
  lastAccessedAt: number
}

// ===== Tools =====

export interface Tool {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/** Platform tool — framework-agnostic executable tool */
export interface PlatformTool extends Tool {
  execute(toolCallId: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>
}

export interface ToolResult {
  content: string
  isError: boolean
}

export interface ToolCallEvent {
  toolCallId: string
  toolName: string
  arguments: Record<string, unknown>
}

export interface ToolResultEvent {
  toolCallId: string
  toolName: string
  content: string
  isError: boolean
}

// ===== Agent Context =====

export interface AgentContext {
  systemPrompt?: string
  messages: Message[]
  tools?: Tool[]
  /** The new user turn, kept separate from durable history. */
  query?: string
  /** Native session identity supplied by the runtime gateway. */
  sessionId?: string
  /** Whether the gateway restored an existing native session. */
  sessionRestored?: boolean
  /** Absolute root of the Hub-authorized Workspace for this turn. */
  workspace?: string
}

// ===== Agent Events (streaming) =====

export type AgentEvent =
  | { type: 'text_delta'; delta: string; partial: string }
  | { type: 'reasoning_delta'; delta: string; partial: string }
  | { type: 'tool_call'; toolCallId: string; toolName: string; arguments: string }
  | { type: 'tool_result'; toolCallId: string; toolName: string; content: string; isError: boolean }
  | { type: 'subagent_started'; subagentId: string; parentSessionId?: string; label?: string; task?: string; mode?: 'foreground' | 'background'; harness?: string }
  | { type: 'subagent_status'; subagentId: string; status: 'queued' | 'running' | 'idle' | 'completed' | 'failed' | 'cancelled'; summary?: string }
  | { type: 'subagent_event'; subagentId: string; event: Exclude<AgentEvent, { type: 'subagent_event' }> }
  | { type: 'subagent_completed'; subagentId: string; output?: string }
  | { type: 'error'; message: string }
  | { type: 'done'; stopReason: StopReason }

// ===== Harness configuration =====

export interface HarnessConfig {
  kind: string
  [key: string]: unknown
}

export interface AgentConfig {
  id: string
  name: string
  harnessKind: string
  harnessConfig: HarnessConfig
  llmProvider: string
  llmModel: string
  capabilities: string[]
  /** Immutable Catalog Skill packages authorized for this Agent run. */
  catalogSkills?: Array<{ id: string; version: string; path: string; sha256?: string }>
  /** Immutable, credential-free MCP endpoints authorized for this Agent run. */
  catalogMcps?: RuntimeMcpServer[]
  createdBy: string
  createdAt: string
}

// ===== Runtime Session (三层身份) =====

/** Native runtime session reference — Harness 层身份 */
export type SandboxPermissionMode = 'read-only' | 'workspace-write'
export type SandboxNetworkMode = 'offline' | 'model-only' | 'restricted'

/** Approval never widens the resources assigned by the enclosing RunGrant. */
export interface RunApprovalPolicy {
  version: 1
  mode: 'request' | 'auto' | 'full'
  scope: 'assigned-environment'
}

export interface RunGrantSkill {
  id: string
  version: string
  sha256: string
  /** SQL authorization pinned alongside the immutable artifact. Desktop local
   * grants may omit this; PostgreSQL execution requires it for every skill. */
  authority?: {
    versionId:string;reviewRevision:number;catalogEpoch:number;grantId:string
    source:'workspace_pool'|'agent_binding'|'agent_portable'|'room_selection'
  }
}
export {parseRunGrantSkills,parseRunGrantMcps} from './runGrantSkills.js'

/** Catalog MCP projection shared by the Hub, executor and native runtimes. */
export interface RuntimeMcpServer {
  id: string
  version: string
  name: string
  transport: 'http' | 'sse'
  url: string
  sha256: string
}

export type RunGrantMcp = RuntimeMcpServer & {authority?:RunGrantSkill['authority']}

/** Immutable authorization snapshot issued to one sandbox runtime attempt. */
export interface RunGrantV1 {
  version: 1
  /** Model gateway capability for one managed device attempt; grants no local tool authority. */
  deviceModel?: {nodeId:string;epoch:string;grantId:string;grantVersion:number;grantToken:string;workspaceRef:string;mode:'cloud_loop'|'device_loop'}
  /** A tools-only process; no model gateway, credentials or Harness. Skills, if
   * present, are immutable files mounted read-only for authorized tool calls. */
  toolExecution?: { mcpOnly?: true; deviceWorkspace?: true; scope: import('./remoteTools.js').RemoteToolScope; projectMemory?: boolean; room?: { roomId: string; jobId: string } }
  organizationId: string
  workspaceId: string
  agentId: string
  systemSessionId: string
  runId: string
  attempt: number
  harness: string
  executionTarget?: { kind: 'desktop-node'; nodeId: string; roomId: string }
  workDelegationId?: string
  /** Source task of an explicitly assigned room job. */
  taskId?: string
  permissionMode: SandboxPermissionMode
  /** Cloud approval policy. Omitted grants retain legacy tool approval behavior. */
  approvalPolicy?: RunApprovalPolicy
  workspace: { access: 'read' | 'write'; mountPath: '/workspace' }
  /** Room shared folder mounted beside the Agent's project folder. */
  teamWorkspace?: { access: 'read' | 'write'; mountPath: '/team' }
  /** Exact immutable documents selected for this private work delegation. */
  workInputs?: { sha256: string; mountPath: '/inputs'; workflowNodeId?: string; delegationId?: string }
  /** Room-scoped A2A relay authorization; presence enables the in-container relay bridge. */
  relay?: { roomId: string }
  skills: RunGrantSkill[]
  /** Credential-free MCP endpoints covered by this immutable grant. */
  mcps?: RunGrantMcp[]
  network: { mode: SandboxNetworkMode; allowedDomains: string[]; egress?: { proxyOrigin: string } }
  secrets: Array<{ alias: string; allowedHosts: string[] }>
  limits: { cpu: number; memoryMb: number; diskMb: number; pids: number; timeoutSeconds: number }
  policyDecisionId: string
  issuedAt: string
  expiresAt: string
}

export type { TeamDesktopBridge } from './desktop.js'

export interface SignedRunGrant {
  payload: RunGrantV1
  payloadDigest: string
  signature: string
}

function stableGrantJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableGrantJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableGrantJson(entry)}`).join(',')}}`
}

/** Exact same-attempt renewal boundary: only issuedAt, expiresAt and limits.timeoutSeconds may advance. */
export function runGrantRenewalBoundary(payload: RunGrantV1): string {
  const { issuedAt: _issued, expiresAt: _expires, limits, ...rest } = payload
  const { timeoutSeconds: _timeout, ...resources } = limits
  return stableGrantJson({ ...rest, limits: resources })
}

export function isValidRunGrantRenewal(previous: RunGrantV1, next: RunGrantV1): boolean {
  const prevExp = Date.parse(previous.expiresAt)
  const nextIss = Date.parse(next.issuedAt)
  const nextExp = Date.parse(next.expiresAt)
  return Number.isFinite(prevExp) && Number.isFinite(nextIss) && Number.isFinite(nextExp)
    && nextExp > prevExp && nextExp > nextIss
    && runGrantRenewalBoundary(previous) === runGrantRenewalBoundary(next)
}

export interface ExecutorAgentConfig {
  name: string
  llmProvider: string
  llmModel: string
  /** Must not contain credentials; the Executor rejects secret-like keys. */
  harnessConfig: Record<string, unknown>
  modelGateway?: { baseUrl: string; tokenAlias: string }
}

export {modelCapabilities,knownModelCapability,type ModelCapability,type ModelCapabilities,MAX_MODEL_REQUEST_BYTES,modelRequestByteLimit,
  OFFICIAL_MODEL_MIN_OUTPUT_TOKENS,OFFICIAL_MODEL_MAX_OUTPUT_TOKENS,DEFAULT_OFFICIAL_MODEL_MAX_OUTPUT_TOKENS,officialModelOutputTokens,officialModelOutputTokenCeiling,OUTPUT_TRUNCATED_PREFIX} from './model-capabilities.js'
export type ExecutorCommand =
  | {type:'renew';grant:SignedRunGrant}
  | { type: 'message'; requestId: string; message: string; mode: RuntimeMessageDeliveryMode }
  | { type: 'initialize'; grant: SignedRunGrant; agent: ExecutorAgentConfig; keepAlive?: boolean }
  | { type: 'submit'; query: string; systemPrompt: string; history: Message[]; contextCheckpoint?: RuntimeContextCheckpoint; relayContext?: RelayTurnContext }
  | { type: 'approval_decision'; requestId: string; actionDigest: string; decision: 'approved' | 'rejected'; reason?: string }
  | { type: 'relay_result'; requestId: string; result: RelayDispatchResult }
  | { type: 'cancel'; reason?: string }
  | { type: 'shutdown' }

export type ExecutorEvent =
  | {type:'renewed';runId:string;expiresAt:string}
  | { type: 'message_ack'; requestId: string; accepted: boolean; message?: string }
  | { type: 'ready'; runId: string; runtimeSession: RuntimeSessionRef; environmentReuse?: boolean; approvalPolicyVersion?: 1; egressProxyVersion?: 1 }
  | { type: 'agent_event'; event: RuntimeStreamEvent }
  | { type: 'approval_request'; request: ApprovalRequest }
  | { type: 'relay_request'; requestId: string; context: RelayTurnContext; input: RelayDispatchInput }
  | { type: 'status'; state: 'initializing' | 'running' | 'awaiting_approval' | 'cancelling' | 'completed' }
  | { type: 'result'; result: RuntimeTurnResult; runtimeSession: RuntimeSessionRef }
  | { type: 'fatal'; code: string; message: string }

export interface RuntimeSessionRef {
  type: string   // harness kind, e.g. 'pi', 'dsh', 'claude-code'
  id: string     // native session ID from the harness
  /** Opaque, non-secret driver metadata needed to restore the native session. */
  metadata?: Record<string, unknown>
}

/** System-level session identity */
export interface SystemSession {
  id: string             // system-generated UUID
  agentId: string        // which agent
  runtimeSession?: RuntimeSessionRef  // native session ref (filled after createSession)
  createdAt: string
}

/** Run state */
export type RunState = 'idle' | 'running' | 'completed' | 'failed' | 'cancelled'

/** Single execution handle — 一次 submit() 的返回 */
export interface RuntimeSubmitHandle {
  runId: string
  events: AsyncIterable<RuntimeStreamEvent>
  result: Promise<RuntimeTurnResult>
  cancel: () => Promise<void>
  steer?: (message:string)=>Promise<void>
  /** Last-resort isolation boundary used after cooperative cancellation times out. */
  forceTerminate?: (reason?: string) => Promise<void>
}

/** Result of a single turn/run */
export interface RuntimeTurnResult {
  /** Settled context only; restoring it never resumes a Run or grants tool access. */
  contextCheckpoint?: RuntimeContextCheckpoint
  /** Changed files from an explicitly assigned room work item; bounded transport. */
  workFiles?: Array<{ path: string; size: number; sha256: string; data: string }>
  outputText?: string
  usage?: TokenUsage
  runtimeSessionId?: string
  error?: string
}

/** Harness-owned compacted context persisted opaquely by the Hub. */
export interface RuntimeContextCheckpoint {
  harness: string
  version: number
  createdAt: number
  summary?: string
  /** Harness-private, JSON-serializable restore payload. */
  data: unknown
  /** Hub message cursor added when the checkpoint is durably stored. */
  historyCursor?: number
}

export interface RuntimeCompactionResult {
  summary?: string
  tokensBefore?: number
  estimatedTokensAfter?: number
  checkpoint?: RuntimeContextCheckpoint
}

/** Unified stream event — 覆盖 Run 生命周期 + 内容 delta */
export type RuntimeStreamEvent =
  | {type:'context_compaction.retry';runId:string;source:string;attempt:number;maxAttempts:number;delayMs:number}
  | {type:'model_retry';runId:string;source:string;state:'retrying'|'recovered'|'failed';attempt:number;maxAttempts?:number;delayMs?:number;discardTextChars?:number;discardReasoningChars?:number;status?:number;error?:string;okCount?:number}
  | { type: 'message.delivered'; runId:string; source:string; message:string; mode:RuntimeMessageDeliveryMode }
  | { type: 'runtime.timing'; runId: string; source: string; phase: 'native_ready' | 'model_request' | 'model_activity' | 'node_wait' | 'node_ready'; elapsedMs: number }
  | { type: 'run.started'; runId: string; source: string; payload: { task: string } }
  | { type: 'text_delta'; runId: string; source: string; delta: string; partial?: string }
  | { type: 'reasoning_delta'; runId: string; source: string; delta: string; partial?: string }
  | { type: 'tool_started'; runId: string; source: string; toolCallId: string; toolName: string }
  | { type: 'tool_call'; runId: string; source: string; toolCallId: string; toolName: string; arguments: string }
  | { type: 'tool_result'; runId: string; source: string; toolCallId: string; toolName: string; content: string; isError: boolean }
  | { type: 'subagent_started'; runId: string; source: string; subagentId: string; parentSessionId?: string; label?: string; task?: string; mode?: 'foreground' | 'background'; harness?: string }
  | { type: 'subagent_status'; runId: string; source: string; subagentId: string; status: 'queued' | 'running' | 'idle' | 'completed' | 'failed' | 'cancelled'; summary?: string }
  | { type: 'subagent_event'; runId: string; source: string; subagentId: string; event: AgentEvent }
  | { type: 'subagent_completed'; runId: string; source: string; subagentId: string; output?: string }
  | { type: 'context_compaction.started'; runId: string; source: string; reason: 'manual' | 'threshold' | 'overflow' }
  | { type: 'context_compaction.completed'; runId: string; source: string; reason: 'manual' | 'threshold' | 'overflow'; summary?: string; tokensBefore?: number; estimatedTokensAfter?: number; checkpoint?: RuntimeContextCheckpoint }
  | { type: 'context_compaction.failed'; runId: string; source: string; reason: 'manual' | 'threshold' | 'overflow'; message: string; aborted?: boolean }
  | { type: 'run.completed'; runId: string; source: string; usage?: TokenUsage; finalText?: string }
  | { type: 'run.failed'; runId: string; source: string; message: string; code?: string; retryable?: boolean }
  | { type: 'run.cancelled'; runId: string; source: string; reason: string; unconfirmedTools?: boolean }

// ===== Runtime Driver (高级接口, Session + Run + Feature) =====

/** Availability of a feature in the current runtime. */
export type FeatureStatus = 'supported' | 'degraded' | 'unsupported' | 'notApplicable'

export interface FeatureDeclaration {
  status: FeatureStatus
  reason?: string
  /** Machine-readable implementation mode, e.g. cooperative/process_terminate. */
  mode?: string
}

/** Driver descriptor — 标识 harness 类型 */
export interface RuntimeDriverDescriptor {
  id: string
  displayName: string
  kind: string
  version?: string
}

export * from './remoteTools.js'
export * from './executionOutput.js'
export * from './remoteToolQueue.js'

/** Session creation request */
export interface RuntimeSessionRequest {
  agentConfig: AgentConfig
  systemSessionId?: string  // if restoring
  runtimeSession?: RuntimeSessionRef  // if restoring
  workspace?: string
  /** Absolute epoch-millisecond deadline covering native session initialization. */
  deadlineAt?: number
}

/** Agent-relay context for one room turn; never part of harnessConfig so the
 * native-session fingerprint (and therefore session reuse) stays stable. */
export interface RelayTurnContext {
  organizationId: string
  roomId: string
  fromAgentId: string
  /** The room message that triggered this Agent's current job. */
  messageId: string
  /** Stable root identifier for this relay chain, supplied by the host. */
  chainId: string
  hop: number
  /** The human accountable for this chain (downstream job requester). */
  requesterUserId: number
  teamSteward?: boolean
  readOnly?: boolean
}

export interface TeamManagementAction {
  action: 'list' | 'create' | 'invite' | 'remove' | 'update_team' | 'update_member'
  name?: string
  instructions?: string
  description?: string
}

export interface FollowupAction {
  action: 'list' | 'create' | 'update' | 'cancel' | 'complete'
  id?: string
  title?: string
  instructions?: string
  due_at?: string
  outcome?: 'completed' | 'attention'
  summary?: string
  notify?: boolean
  message?: string
}

export interface RelayDispatchInput {
  toolCallId?: string
  scheduleAction?: import('./schedule-tool.js').ScheduleAction
  followupAction?: FollowupAction
  teamAction?: TeamManagementAction
  toAgentRef: string
  intent: 'request' | 'result' | 'fyi'
  content: string
}

export type RelayDispatchResult =
  | { ok: true; messageId: string; jobQueued: boolean; summary?: string }
  | { ok: false; error: string; roster?: string[] }

/** Platform-side handler invoked when an Agent calls send_to_agent. Receives
 * the live per-session turn context — adapters never cache it themselves. */
export interface RelayDispatcher {
  dispatch(context: RelayTurnContext | undefined, input: RelayDispatchInput): Promise<RelayDispatchResult>
}

/** Turn submission request */
export interface RuntimeSubmitRequest {
  /** Absolute epoch-millisecond cutoff for this turn and its delegated work. */
  deadlineAt?: number
  query: string
  /** Opt in to a settled, JSON-serializable native context in the result. */
  captureContext?: boolean
  history?: Message[]
  systemPrompt?: string
  tools?: Tool[]
  /** Hub-resolved Workspace filesystem root for this turn. */
  workspace?: string
  /** Latest harness-owned compacted context plus Hub history after its cursor. */
  contextCheckpoint?: RuntimeContextCheckpoint
  /** Present only for room Agent turns driven by a queued job. */
  relayContext?: RelayTurnContext
}

/** How a message submitted during an active run should be delivered. */
export type RuntimeMessageDeliveryMode = 'steer' | 'follow_up'

/** Runtime Driver — 高级 harness 接口，支持 Session + Run */
export interface RuntimeDriver {
  readonly descriptor: RuntimeDriverDescriptor
  readonly features: Record<string, FeatureDeclaration>

  /** Check if this runtime is available */
  canUse(): Promise<{ usable: boolean; reason?: string }> | { usable: boolean; reason?: string }

  /** Create or restore a native session */
  createSession(request: RuntimeSessionRequest): Promise<RuntimeSessionRef>
  restoreSession?(request: RuntimeSessionRequest): Promise<RuntimeSessionRef>

  /** Submit a turn — returns a handle for streaming events and cancellation */
  submit(session: RuntimeSessionRef, request: RuntimeSubmitRequest): RuntimeSubmitHandle

  /** Queue a follow-up or steer an active native run. */
  sendMessage?(session: RuntimeSessionRef, runId: string, message: string, mode: RuntimeMessageDeliveryMode): Promise<void>

  /** Cancel an active turn */
  cancelTurn?(session: RuntimeSessionRef, runId: string): Promise<void>

  /** Read and clear recoverable state captured when a run is interrupted. */
  getInterruptState?(sessionId: string): InterruptState | undefined
  clearInterruptState?(sessionId: string): void

  /** Ask the native harness to compact an idle session. */
  compactSession?(session: RuntimeSessionRef, instructions?: string): Promise<RuntimeCompactionResult>

  /** Rebuild native session state without running a turn, so the next real
   * submit skips the harness cold-start chain. Direct-message sessions only. */
  prewarm?(session: RuntimeSessionRef, request: Pick<RuntimeSubmitRequest, 'systemPrompt' | 'history' | 'contextCheckpoint'> & { deadlineAt?: number }): Promise<void>

  /** Close a session and release resources */
  closeSession?(session: RuntimeSessionRef): Promise<void>

  /** List available models */
  listModels?(): Promise<Array<{ id: string; name: string; provider: string }>>
}

// ===== Pipeline (Hub) =====

export type RunStatus = 'open' | 'running' | 'paused' | 'done' | 'cancelled'
export type TaskStatus = 'pending' | 'retry_wait' | 'claimed' | 'running' | 'submitted' | 'acknowledged' | 'rejected' | 'failed' | 'timed_out'

export interface PipelineStation {
  id: string
  name: string
  type?: 'start' | 'end' | 'human_task' | 'agent_task' | 'parallel_gateway' | 'exclusive_gateway'
  hint?: string
  formSchema?: FormField[]
  [key: string]: unknown
}

export interface PipelineEdge {
  from: string
  to: string
  condition?: string
  default?: boolean
}

export interface PipelineGraph {
  stations: PipelineStation[]
  edges: PipelineEdge[]
}

export interface FormField {
  key: string
  type: 'text' | 'textarea' | 'number' | 'select'
  label: string
  required?: boolean
  options?: string[]
}

// ===== LLM =====

export interface LlmProviderConfig {
  id: string
  kind: string
  name: string
  apiKey: string
  baseUrl?: string
  models: string[]
  enabled: boolean
}

// ===== Catalog =====

export type CatalogItemKind = 'skill' | 'mcp'

export interface CatalogItem {
  id: string
  kind: CatalogItemKind
  name: string
  description: string
  author: string
  version: string
  capabilities: string[]
  metadata: Record<string, unknown>
}

export { BUILTIN_RUNTIME_CATALOG, runtimeCatalogEntry, isTeamRuntime } from './runtime-catalog.js'

export type { DesktopWorkspaceBridge, RoomLocalWorkspace, LocalWorkspaceDirectory, WorkspaceDirectoryContext, WorkspaceDirectoryRequest } from './localWorkspace.js'

export type { NodeRunEnvelope, ExecutionNodeRegistration, NodePollResponse, NodeEventBatch, NodeSkillArchive, PublishedNodeArtifact } from './executionNode.js'
export { desktopNodeCapabilities, MAC_PI_NODE_CAPABILITIES, MAC_DESKTOP_NODE_CAPABILITIES } from './executionNode.js'
/** Visible only to the human responsible for the source task. */
export interface WorkflowDeliveryFile {id:string;node_id:string;name:string;sha256:string;size:number;created_at:string}
export interface WorkAssistantDelegation {
  storage_backend?: 'postgres'
  node_version?: number
  active?: boolean
  form_schema?: Array<{key:string;type?:'text'|'textarea'|'number'|'select';label?:string;required?:boolean;options?:string[]}>
  id: string
  work_item_id: string
  task_id: string
  room_id: string
  agent_id: string
  execution_kind: 'hub-private' | 'hub-team'
  target_team_id?: string | null
  initial_message_id?: string | null
  team_name?: string
  session_id: string | null
  title: string
  description: string
  room_name: string
  prompt: string
  files: Array<{ name: string; path: string; sha256: string; size: number }>
  input_digest: string
  created_at: string
  submitted_at: string | null
}
export * from './model-routing.js'
export * from './sharedConversation.js'

export * from './privateExecutionControl.js'
export * from './privateTaskProgress.js'
export * from './runtimeSteering.js'

export * from './space-memory.js'
export * from './followup-tool.js'
export * from './schedule-tool.js'
export * from './room-tools.js'
export * from './deviceFiles.js'
export * from './conversationTitle.js'
export * from './conversationTitle.js'
export * from './roomMention.js'
