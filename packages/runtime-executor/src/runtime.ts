import { runtimeCatalogEntry } from '@synbeat/types'
import { approvalActionDigest, createBuiltinRuntimeRegistry, createRuntimeGateway, setApprovalService, setRelayDispatcher } from '@synbeat/harness/executor'
import { encodeRunGrantCapability, verifySignedRunGrant } from '@synbeat/security'
import type {
  AgentConfig, ApprovalDecision, ApprovalRequest, ApprovalService, ExecutorAgentConfig, ExecutorCommand, ExecutorEvent,
  RelayDispatchInput, RelayDispatchResult, RelayDispatcher, RelayTurnContext,
  RunGrantV1, RuntimeSessionRef, RuntimeSessionRequest, RuntimeSubmitHandle, RuntimeSubmitRequest,
} from '@synbeat/types'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { canonicalJson } from '@synbeat/security'
import { ExecutorModelBridge } from './modelBridge.js'
import { ExecutorEgressBridge } from './egressBridge.js'

const SECRET_KEY = /(?:api.?key|secret|password|cookie|authorization|credential|token$)/i
const WORKSPACE = '/workspace'
const RELAY_REQUEST_TIMEOUT_MS = 30_000

export interface ExecutorGateway {
  sendMessage?(session: RuntimeSessionRef,runId:string,message:string,mode:'steer'|'follow_up'):Promise<boolean>
  createSession(request: RuntimeSessionRequest): Promise<RuntimeSessionRef>
  submit(session: RuntimeSessionRef, request: RuntimeSubmitRequest): RuntimeSubmitHandle
  closeSession(session: RuntimeSessionRef): Promise<void>
}

interface PendingApproval {
  request: ApprovalRequest
  resolve?: (decision: ApprovalDecision) => void
  decision?: ApprovalDecision
  timer?: ReturnType<typeof setTimeout>
}

export class ExecutorApprovalBridge implements ApprovalService {
  private readonly pending = new Map<string, PendingApproval>()
  private managed = false
  private authority?: Pick<RunGrantV1, 'systemSessionId' | 'expiresAt' | 'permissionMode' | 'approvalPolicy'>
  constructor(private readonly emit: (event: ExecutorEvent) => void, private readonly now: () => number = Date.now) {}

  /** Called only after the enclosing executor verifies the signed RunGrant. */
  authorize(grant: RunGrantV1): void {
    this.revoke()
    this.managed = true
    this.authority = {
      systemSessionId: grant.systemSessionId, expiresAt: grant.expiresAt, permissionMode: grant.permissionMode,
      ...(grant.approvalPolicy ? { approvalPolicy: { ...grant.approvalPolicy } } : {}),
    }
  }

  revoke(): void {
    this.authority = undefined
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer)
      if (pending.resolve) pending.resolve('rejected')
      else pending.decision = 'rejected'
    }
    for (const [id, pending] of this.pending) if (pending.resolve) this.pending.delete(id)
  }

  private automaticDecision(input: Omit<ApprovalRequest, 'id' | 'createdAt' | 'actionDigest'>): ApprovalDecision | undefined {
    if (!this.managed) return undefined
    const grant = this.authority
    if (!grant || grant.systemSessionId !== input.sessionId || Date.parse(grant.expiresAt) <= this.now()) return 'rejected'
    const policy = grant.approvalPolicy
    if (!policy) return undefined
    const readTool = /^(?:read|read_file|grep|glob|list_directory)$/.test(input.toolName)
    if (grant.permissionMode === 'read-only') return readTool ? 'approved' : 'rejected'
    if (policy.mode === 'full') return 'approved'
    // These tools still execute inside the assigned container. In particular,
    // allowing bash here neither changes its mounts nor creates network egress.
    // Unknown tools and external services remain subject to exact approval.
    if (/^(?:read|read_file|grep|glob|list_directory|write|write_file|edit|edit_file|apply_patch|bash|powershell)$/.test(input.toolName)) return 'approved'
    // auto deliberately treats unknown operations as risk; no model reviewer
    // or generic MCP safety claim is implied by this protocol implementation.
    return undefined
  }

  async createRequest(input: Omit<ApprovalRequest, 'id' | 'createdAt' | 'actionDigest'>): Promise<ApprovalRequest> {
    const id = randomUUID()
    const request = { ...input, id, createdAt: Date.now(), actionDigest: approvalActionDigest(id, input) }
    const decision = this.automaticDecision(input)
    this.pending.set(id, { request, decision })
    if (decision) return request
    this.emit({ type: 'status', state: 'awaiting_approval' })
    this.emit({ type: 'approval_request', request })
    return request
  }

  /** Extend only after the executor has verified an unchanged signed scope. */
  renew(grant:RunGrantV1){if(!this.authority||this.authority.systemSessionId!==grant.systemSessionId)throw new Error('Approval renewal scope mismatch.');this.authority={...this.authority,expiresAt:grant.expiresAt}}
  async waitForDecision(requestId: string, timeoutMs = 300_000): Promise<ApprovalDecision> {
    const pending = this.pending.get(requestId)
    if (!pending) throw new Error(`Approval request not found: ${requestId}`)
    if (this.managed && (!this.authority || Date.parse(this.authority.expiresAt) <= this.now())) {
      this.pending.delete(requestId)
      return 'rejected'
    }
    if (pending.decision) { this.pending.delete(requestId); return pending.decision }
    const lifetimeMs = this.authority ? Date.parse(this.authority.expiresAt) - this.now() : timeoutMs
    return new Promise((resolve) => {
      pending.resolve = resolve
      pending.timer = setTimeout(() => { this.pending.delete(requestId); resolve('timeout') }, Math.max(1, Math.min(timeoutMs, lifetimeMs)))
      pending.timer.unref?.()
    })
  }

  decide(requestId: string, actionDigest: string, decision: 'approved' | 'rejected'): boolean {
    const pending = this.pending.get(requestId)
    if (!pending || pending.decision || pending.request.actionDigest !== actionDigest) return false
    if (this.managed && (!this.authority || Date.parse(this.authority.expiresAt) <= this.now())) decision = 'rejected'
    if (pending.timer) clearTimeout(pending.timer)
    if (pending.resolve) { this.pending.delete(requestId); pending.resolve(decision) }
    else pending.decision = decision
    this.emit({ type: 'status', state: 'running' })
    return true
  }

  async approve(requestId: string): Promise<void> { const item = this.pending.get(requestId); if (item) this.decide(requestId, item.request.actionDigest, 'approved') }
  async reject(requestId: string): Promise<void> { const item = this.pending.get(requestId); if (item) this.decide(requestId, item.request.actionDigest, 'rejected') }
  async getPendingRequests(sessionId: string): Promise<ApprovalRequest[]> { return [...this.pending.values()].filter(item => !item.decision).map((item) => item.request).filter((item) => item.sessionId === sessionId) }
  async cancelAllPending(sessionId: string): Promise<void> {
    for (const item of await this.getPendingRequests(sessionId)) this.decide(item.id, item.actionDigest, 'rejected')
  }
}

interface PendingRelay {
  resolve: (result: RelayDispatchResult) => void
  timer?: ReturnType<typeof setTimeout>
}

/**
 * Forwards send_to_agent over the executor protocol, mirroring
 * ExecutorApprovalBridge. Fail-closed unless the verified RunGrant authorized
 * relay for this run; the Hub re-validates the echoed context against its own
 * authoritative copy before dispatching, so a result is the only thing this
 * side ever gains.
 */
export class ExecutorRelayBridge implements RelayDispatcher {
  private readonly pending = new Map<string, PendingRelay>()
  private enabled = false

  constructor(
    private readonly emit: (event: ExecutorEvent) => void,
    private readonly timeoutMs = RELAY_REQUEST_TIMEOUT_MS,
  ) {}

  enable(): void {
    this.enabled = true
  }

  async dispatch(context: RelayTurnContext | undefined, input: RelayDispatchInput): Promise<RelayDispatchResult> {
    if (!this.enabled || !context) {
      return { ok: false, error: '本次运行没有群内智能体协作授权。' }
    }
    const requestId = randomUUID()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        resolve({ ok: false, error: 'Relay request timed out' })
      }, this.timeoutMs)
      timer.unref?.()
      this.pending.set(requestId, { resolve, timer })
      this.emit({ type: 'relay_request', requestId, context, input })
    })
  }

  /** Late or unknown results are ignored — a result grants nothing. */
  resolveResult(requestId: string, result: RelayDispatchResult): boolean {
    const pending = this.pending.get(requestId)
    if (!pending) return false
    if (pending.timer) clearTimeout(pending.timer)
    this.pending.delete(requestId)
    pending.resolve(result)
    return true
  }

  cancelAll(): void {
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer)
      pending.resolve({ ok: false, error: 'Relay request was cancelled' })
    }
    this.pending.clear()
  }
}

function assertNoSecrets(value: unknown, path = 'agent.harnessConfig'): void {
  if (!value || typeof value !== 'object') return
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY.test(key)) throw new Error(`Secret-bearing field is forbidden in executor protocol: ${path}.${key}`)
    assertNoSecrets(entry, `${path}.${key}`)
  }
}

function gatewayCredential(agent: ExecutorAgentConfig, grant: Extract<ExecutorCommand, { type: 'initialize' }>['grant'], env: NodeJS.ProcessEnv) {
  if (!agent.modelGateway) return { baseUrl: '', apiKey: '' }
  const url = new URL(agent.modelGateway.baseUrl)
  if (url.protocol !== 'https:' && !(env.NODE_ENV !== 'production' && url.hostname === '127.0.0.1')) throw new Error('Model Gateway must use HTTPS.')
  const secret = grant.payload.secrets.find((item) => item.alias === agent.modelGateway!.tokenAlias)
  if (!secret || !secret.allowedHosts.includes(url.hostname)) throw new Error('Model Gateway token alias or host is not authorized by RunGrant.')
  const allowed = grant.payload.network.allowedDomains
  if (allowed.length > 0 && !allowed.includes(url.hostname)) throw new Error('Model Gateway host is not allowed by RunGrant network policy.')
  const apiKey = agent.modelGateway.tokenAlias === 'run-grant'
    ? encodeRunGrantCapability(grant)
    : String(env.SYNBEAT_MODEL_GATEWAY_TOKEN || '')
  if (!apiKey) throw new Error('Model Gateway credential is required.')
  return { baseUrl: url.toString().replace(/\/$/, ''), apiKey }
}

export class RuntimeExecutor {
  private readonly approvals: ExecutorApprovalBridge
  private readonly relay: ExecutorRelayBridge
  private gateway?: ExecutorGateway
  private session?: RuntimeSessionRef
  private active?: RuntimeSubmitHandle
  private initialized = false
  private submitted = false
  private keepAlive = false
  private envelope?: string
  private modelBridge?: ExecutorModelBridge
  private egressBridge?: ExecutorEgressBridge
  private expiresAt = 0
  private runGrant?:RunGrantV1
  private initializing = false
  private authorized = false
  private readonly usedRuns = new Set<string>()
  private systemSessionId = ''

  constructor(private readonly options: {
    emit: (event: ExecutorEvent) => void
    gateway?: ExecutorGateway
    env?: NodeJS.ProcessEnv
    now?: () => Date
    /** Trusted native host projection. Never read this path from an ExecutorCommand. */
    localWorkspace?: string
    localSkills?: Array<{ id: string; version: string; sha256: string; path: string }>
    /** Host-created Unix endpoint capability; enabled only for native warm environments. */
    localModelCapability?: string
  }) {
    if (options.localWorkspace && !isAbsolute(options.localWorkspace)) throw new Error('Native workspace projection must be absolute.')
    this.approvals = new ExecutorApprovalBridge(options.emit, () => (options.now?.() ?? new Date()).getTime())
    this.relay = new ExecutorRelayBridge(options.emit)
  }

  async handle(command: ExecutorCommand): Promise<boolean> {
    if(command.type==='renew'){
      const now=this.options.now?.()??new Date(),previous=this.runGrant,next=command.grant.payload
      if(!this.options.localWorkspace||!this.options.localModelCapability||!this.active||!previous||this.expiresAt<=now.getTime()||this.egressBridge||this.modelBridge)throw new Error('Active native owner lease required for renewal.')
      if(!verifySignedRunGrant(command.grant,this.options.env??process.env,now))throw new Error('Invalid renewal signature or lifetime.')
      const boundary=(grant:RunGrantV1)=>{const {issuedAt:_issued,expiresAt:_expires,...scope}=grant;return canonicalJson(scope)}
      if(boundary(previous)!==boundary(next)||Date.parse(next.expiresAt)<=this.expiresAt)throw new Error('Renewal changed Run authorization scope.')
      this.runGrant=next;this.expiresAt=Date.parse(next.expiresAt);this.approvals.renew(next)
      this.options.emit({type:'renewed',runId:next.runId,expiresAt:next.expiresAt})
      return false
    }

    if(command.type==='message'){
      try{
        if(!this.session||!this.active||!this.gateway?.sendMessage||this.expiresAt<=(this.options.now?.()??new Date()).getTime()||typeof command.message!=='string'||!command.message.trim()||command.message.length>16000||!['steer','follow_up'].includes(command.mode))throw new Error('本轮暂不能接收插话。')
        if(!await this.gateway.sendMessage(this.session,this.active.runId,command.message,command.mode))throw new Error('此引擎暂不支持插话。')
        this.options.emit({type:'message_ack',requestId:command.requestId,accepted:true})
      }catch(error){this.options.emit({type:'message_ack',requestId:command.requestId,accepted:false,message:error instanceof Error?error.message:'插话未送达。'})}
      return false
    }
    if (command.type === 'initialize') { await this.initialize(command); return false }
    if (command.type === 'approval_decision') {
      if (!this.approvals.decide(command.requestId, command.actionDigest, command.decision)) throw new Error('Approval decision does not match a pending exact action.')
      return false
    }
    if (command.type === 'relay_result') {
      // A stale relay result is not an integrity event (unlike a forged
      // approval decision) — unknown ids are simply dropped.
      this.relay.resolveResult(command.requestId, command.result)
      return false
    }
    if (command.type === 'cancel') { await this.cancel(); return false }
    if (command.type === 'shutdown') { await this.shutdown(); return true }
    if (command.type !== 'submit') throw new Error(`Unsupported executor command: ${String((command as { type?: unknown }).type)}`)
    await this.submit(command)
    return false
  }

  private async initialize(command: Extract<ExecutorCommand, { type: 'initialize' }>): Promise<void> {
    if (this.initializing || this.active || (this.initialized && (!this.keepAlive || this.submitted))) throw new Error('Executor is already initialized or busy.')
    this.initializing = true
    try {
      await this.initializeRun(command)
    } catch (error) {
      this.approvals.revoke()
      this.authorized = false
      this.modelBridge?.clear()
      this.egressBridge?.clear()
      throw error
    } finally { this.initializing = false }
  }

  private async initializeRun(command: Extract<ExecutorCommand, { type: 'initialize' }>): Promise<void> {
    const env = this.options.env ?? process.env
    if (command.grant.payload.deviceModel) throw new Error('A device model capability cannot initialize an executor.')
    if (!verifySignedRunGrant(command.grant, env, this.options.now?.() ?? new Date())) throw new Error('RunGrant signature or lifetime is invalid.')
    if (command.grant.payload.toolExecution) throw new Error('A tools-only grant cannot initialize an Agent Loop.')
    if (command.grant.payload.workspace.mountPath !== WORKSPACE) throw new Error('RunGrant workspace mount path is invalid.')
    if (!createBuiltinRuntimeRegistry().get(command.grant.payload.harness)) throw new Error('RunGrant harness is not supported by this image.')
    assertNoSecrets(command.agent.harnessConfig)
    if (command.agent.harnessConfig.approvalPolicy !== undefined) throw new Error('Approval policy must be signed in the RunGrant, not supplied through Harness configuration.')
    let credential = gatewayCredential(command.agent, command.grant, env)
    const grant = command.grant.payload
    if (this.options.localWorkspace && grant.approvalPolicy) throw new Error('Cloud approval policy cannot authorize native host execution.')
    if (this.options.localWorkspace && (grant.teamWorkspace || grant.mcps?.length)) throw new Error('Native team/MCP projections are not yet supported; refusing implicit host access.')
    if (this.options.localWorkspace && grant.skills.some(skill => !(this.options.localSkills || []).some(local => local.id === skill.id && local.version === skill.version && local.sha256 === skill.sha256 && isAbsolute(local.path)))) throw new Error('Native skills require exact trusted local projections.')
    if (this.usedRuns.has(grant.runId)) throw new Error('RunGrant has already been used by this environment.')
    const { runId: _runId, attempt: _attempt, policyDecisionId: _decision, issuedAt: _issued, expiresAt: _expires, ...boundary } = grant
    const envelope = canonicalJson({ boundary, agent: command.agent, keepAlive: Boolean(command.keepAlive) })
    if (this.envelope && this.envelope !== envelope) throw new Error('Executor environment authorization boundary changed; recreate the sandbox.')
    this.envelope = envelope
    this.approvals.authorize(grant)
    this.systemSessionId = grant.systemSessionId
    this.usedRuns.add(grant.runId)
    this.keepAlive = Boolean(command.keepAlive)
    this.authorized = true
    this.expiresAt = Date.parse(grant.expiresAt)
    this.runGrant=grant
    if (grant.network.egress) {
      if (!this.egressBridge) { this.egressBridge = new ExecutorEgressBridge(grant.network.egress.proxyOrigin); await this.egressBridge.start() }
      this.egressBridge.authorize(encodeRunGrantCapability(command.grant),grant.expiresAt)
    }
    if(this.options.localWorkspace && this.options.localModelCapability && command.agent.modelGateway)credential={...credential,apiKey:this.options.localModelCapability}
    if (this.keepAlive && command.agent.modelGateway) {
      if (this.options.localWorkspace) {
        if (!this.options.localModelCapability) throw new Error('Native reuse requires a host-authorized model channel.')
        credential = {...credential,apiKey:this.options.localModelCapability}
      } else {
      if (!this.modelBridge) {
        this.modelBridge = new ExecutorModelBridge(credential.baseUrl)
        credential = await this.modelBridge.start()
      }
      this.modelBridge.authorize(gatewayCredential(command.agent, command.grant, env).apiKey, grant.expiresAt)
      }
    }
    if (this.initialized && this.session) {
      this.options.emit({ type: 'ready', runId: grant.runId, runtimeSession: this.session, environmentReuse: this.keepAlive, approvalPolicyVersion: 1, egressProxyVersion: 1 })
      return
    }
    const agentConfig: AgentConfig = {
      id: grant.agentId,
      name: command.agent.name,
      harnessKind: grant.harness,
      harnessConfig: {
        ...command.agent.harnessConfig,
        kind: grant.harness,
        permissionMode: grant.permissionMode === 'read-only' ? 'explore' : 'default',
        // Only a native host owns the additional-files/command authority.
        nativeToolMode: this.options.localWorkspace ? command.agent.harnessConfig.nativeToolMode : undefined,
        nativeMcp: Boolean(this.options.localWorkspace&&command.agent.harnessConfig.nativeMcp),
        processCwd: this.options.localWorkspace ?? WORKSPACE,
        organizationId: grant.organizationId,
        baseUrl: credential.baseUrl,
        apiKey: credential.apiKey,
      },
      llmProvider: command.agent.llmProvider,
      llmModel: command.agent.llmModel,
      capabilities: [],
      catalogSkills: grant.skills.map((skill) => ({ ...skill, path: this.options.localWorkspace ? this.options.localSkills!.find(local => local.id === skill.id && local.sha256 === skill.sha256 && local.version === skill.version)!.path : `/opt/synbeat/skills/${skill.sha256}` })),
      catalogMcps: grant.mcps || [],
      createdBy: 'synbeat-hub',
      createdAt: grant.issuedAt,
    }
    this.options.emit({ type: 'status', state: 'initializing' })
    if (grant.relay) {
      // Also set with an injected test gateway: inert there (the builtin
      // registry is never built), and directly unit-testable.
      this.relay.enable()
      setRelayDispatcher(this.relay)
    }
    if (!this.options.gateway) {
      setApprovalService(this.approvals)
      this.gateway = createRuntimeGateway()
    } else this.gateway = this.options.gateway
    this.session = await this.gateway.createSession({ agentConfig, systemSessionId: grant.systemSessionId, workspace: this.options.localWorkspace ?? WORKSPACE })
    this.initialized = true
    this.options.emit({ type: 'ready', runId: grant.runId, runtimeSession: this.session, environmentReuse: this.keepAlive, approvalPolicyVersion: 1, egressProxyVersion: 1 })
  }

  private async submit(command: Extract<ExecutorCommand, { type: 'submit' }>): Promise<void> {
    if (!this.initialized || !this.gateway || !this.session) throw new Error('Executor is not initialized.')
    if (this.submitted) throw new Error('Executor accepts exactly one submit command.')
    if (!this.authorized) throw new Error('A fresh RunGrant is required before every submit.')
    this.authorized = false
    if (this.expiresAt <= (this.options.now?.() ?? new Date()).getTime()) throw new Error('RunGrant expired before submit.')
    this.submitted = true
    this.options.emit({ type: 'status', state: 'running' })
    const handle = this.gateway.submit(this.session, { ...command, workspace: this.options.localWorkspace ?? WORKSPACE, relayContext: command.relayContext })
    this.active = handle
    let completed = false
    try {
      for await (const event of handle.events) this.options.emit({ type: 'agent_event', event })
      const result = await handle.result
      this.options.emit({ type: 'result', result, runtimeSession: this.session })
      completed = true
    } finally {
      this.active = undefined
      this.relay.cancelAll()
      this.modelBridge?.clear()
      this.egressBridge?.clear()
      this.approvals.revoke()
      await this.approvals.cancelAllPending(this.systemSessionId).catch(() => undefined)
      if (!this.keepAlive) await this.closeCurrentSession()
      else this.submitted = false
    }
    // Signal completion only after per-Run authority is cleared. One-shot
    // executors have also closed the native session; warm executors retain it.
    if (completed) this.options.emit({ type: 'status', state: 'completed' })
  }

  private async cancel(): Promise<void> {
    this.authorized = false
    this.relay.cancelAll()
    this.approvals.revoke()
    this.modelBridge?.clear()
    this.egressBridge?.clear()
    if (!this.active) return
    this.options.emit({ type: 'status', state: 'cancelling' })
    await this.active.cancel()
  }

  private async shutdown(): Promise<void> {
    await this.cancel().catch(() => undefined)
    await this.closeCurrentSession()
    await this.modelBridge?.close()
    await this.egressBridge?.close()
  }

  private async closeCurrentSession(): Promise<void> {
    const gateway = this.gateway
    const session = this.session
    if (!gateway || !session) return
    // Clear ownership before awaiting so a concurrent shutdown cannot close
    // the same native session twice.
    this.session = undefined
    await gateway.closeSession(session).catch(() => undefined)
  }
}
