import { createHash, randomUUID } from 'node:crypto'
import { sameNativePath } from './native-path.js'
import { isAbsolute, resolve } from 'node:path'
import type {
  ApprovalService, FeatureDeclaration, RuntimeDriver, RuntimeSessionRef, RuntimeSessionRequest,
  RuntimeStreamEvent, RuntimeSubmitHandle, RuntimeSubmitRequest, RuntimeTurnResult, TokenUsage,
} from '@synbeat/types'
import { nativeFailureCode, type NativeFailureReason } from '@synbeat/types'
import { AsyncEventQueue } from '../runtime-event-queue.js'
import { codexRecord, type CodexClient, type CodexHandlers, type CodexRecord } from './codex-client.js'

export interface CodexAuthorityScope {
  connectionId: string
  ownerId: string
  hostId: string
  agentId: string
  systemSessionId: string
  workspace: string
  permissionMode: 'read-only' | 'workspace-write'
  permissionProfileId?: string
  permissionProfileDigest?: string
  threadId?: string
  runId?: string
}
export interface CodexRuntimeOptions {
  /** Only populated by the local host after the user selects a verified, matching CLI conversation. */
  history?:{id:string;mode:'resume'|'fork'}
  connectionId: string
  ownerId: string
  hostId: string
  permissionMode: 'read-only' | 'workspace-write'
  /** The policy ID stays in the signed host scope. A shared Codex thread must
   * never persist the name of a profile only available in its launching process. */
  permissionProfile?: { id: string; digest: string; inlineSandbox?: boolean; allowReadOnlyFallback?: boolean; unattended?: 'workspace'|'full' }
  /** Native selection only. Agent.llmProvider / llmModel are never used. */
  model?: string
  /** Bound at thread creation/resume; changing instructions requires a new scope. */
  instructions?: string
  approvals: ApprovalService
  /** Resolve the approval service once per request, including its cleanup. */
  currentApprovals?(): ApprovalService
  /** The host verifies current connection ownership, grant, lease and restore mapping.
   * For approval it must also enforce the maximum allowed tool scope, independently
   * of the user's decision. A human approval cannot enlarge the enclosing grant. */
  authorize(scope: CodexAuthorityScope, action: 'create' | 'resume' | 'turn' | 'steer' | 'approval', signal: AbortSignal, approval?: { method: string; params: CodexRecord; item: CodexRecord }): Promise<void>
  /** One owned execution boundary per session. Never share a user's interactive process. */
  open(scope: CodexAuthorityScope, handlers: CodexHandlers, signal: AbortSignal): Promise<CodexClient>
  startupTimeoutMs?: number
  controlTimeoutMs?: number
  cancelTimeoutMs?: number
  maxTurnMs?: number
}
interface Item {
  type: string
  text: string
  phase?: string
  native: CodexRecord
  toolName?: string
  completed: boolean
  lifetime: AbortController
}
interface Turn {
  id: string
  compact?: boolean
  compactItem?: boolean
  nativeId?: string
  dispatched: boolean
  settled: boolean
  cancelCause?: 'user' | 'deadline'
  confirmedStop?: boolean
  cancellation?: Promise<void>
  queue: AsyncEventQueue<RuntimeStreamEvent>
  result: Promise<RuntimeTurnResult>
  resolve(result: RuntimeTurnResult): void
  ready: Promise<void>
  started(): void
  lifetime: AbortController
  timer?: ReturnType<typeof setTimeout>
  items: Map<string, Item>
  early: Array<{ method: string; params: CodexRecord }>
  bytes: number
  events: number
  usage?: TokenUsage
}
interface Session {
  scope: CodexAuthorityScope
  // The live process may have less authority than the durable folder grant.
  nativeReadOnly?: boolean
  digest: string
  ref: RuntimeSessionRef
  client?: CodexClient
  active?: Turn
  lifetime: AbortController
  poisoned: boolean
  closing?: Promise<void>
}
const record = (value: unknown): CodexRecord => codexRecord(value) ? value : {}
const text = (value: unknown) => typeof value === 'string' ? value : ''
const boundedText = (value: unknown, limit = 64_000) => (typeof value === 'string' ? value : JSON.stringify(value ?? {})).slice(0, limit)
const identifier = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f]/.test(value)
async function bounded<T>(promise: Promise<T>, timeoutMs: number, operation: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Codex ' + operation + ' timed out.')), timeoutMs)
    })])
  } finally { clearTimeout(timer) }
}
function output(turn: Turn) {
  const messages = [...turn.items.values()].filter(item => item.type === 'agentMessage')
  const final = messages.filter(item => item.phase === 'final_answer'&&item.text.trim())
  return (final.length ? final : messages).map(item => item.text).join('\n')
}
function toolName(item: CodexRecord): string | undefined {
  if (item.type === 'commandExecution') return 'codex.command'
  if (item.type === 'fileChange') return 'codex.fileChange'
  if (item.type === 'mcpToolCall') return 'codex.mcp.' + text(item.server).slice(0, 80) + '.' + text(item.tool).slice(0, 80)
  if (item.type === 'webSearch') return 'codex.webSearch'
  return undefined
}
function toolInput(item: CodexRecord) {
  if (item.type === 'commandExecution') return { command: item.command, cwd: item.cwd }
  if (item.type === 'fileChange') return { changes: item.changes }
  if (item.type === 'mcpToolCall') return { server: item.server, tool: item.tool, arguments: item.arguments }
  return { query: item.query, action: item.action }
}
/** What a tool asks for beyond the sandbox of its turn, in words its owner can decide on.
 * `additionalPermissions` is the protocol's shape; `networkApprovalContext` the form a
 * command uses to name one host. Lists are capped: the full request is shown with them. */
function beyondSandbox(params: CodexRecord) {
  const context = record(params.networkApprovalContext), extra = record(params.additionalPermissions)
  const network = record(extra.network), fileSystem = record(extra.fileSystem)
  const list = (value: unknown) => Array.isArray(value) ? value.map(entry => text(record(entry).path ?? entry)).filter(Boolean) : []
  const shown = (values: string[]) => values.slice(0, 5).map(value => value.slice(0, 180)).join(', ') + (values.length > 5 ? ` and ${values.length - 5} more` : '')
  const asked: string[] = []
  const hosts = [...new Set([text(context.host)].filter(Boolean))]
  // A named host, or network switched on for this run. `enabled: false` with no host asks for nothing.
  if (params.networkApprovalContext || network.enabled === true)
    asked.push('network access to ' + (hosts.length ? shown(hosts) : 'any host'))
  for (const [verb, value] of [['read', fileSystem.read], ['write', fileSystem.write]] as const) {
    const paths = list(value)
    if (paths.length) asked.push(verb + ' ' + shown(paths))
  }
  return asked.join('; ')
}
/** What an owner granted, in the shape the protocol returns. Nothing is kept for later. */
const nothingGranted = () => ({ permissions: {}, scope: 'turn' as const })

export class CodexStartupError extends Error {
  constructor(readonly reason: 'busy' | 'sandbox') {
    super(reason === 'busy' ? 'Codex thread is active; review it before restoring.' : 'Codex did not confirm the requested native sandbox.')
  }
}

/** Native app-server adapter. Explicit host authority is mandatory; this driver is
 * deliberately absent from the managed Provider registry and product capability list. */
export class CodexRuntimeDriver implements RuntimeDriver {
  readonly descriptor = { id: 'codex-native', displayName: 'Codex', kind: 'codex' }
  readonly features: Record<string, FeatureDeclaration> = {
    textStreaming: { status: 'supported' }, reasoningStreaming: { status: 'supported', mode: 'summary_only' },
    cancellation: { status: 'supported', mode: 'turn_interrupt' }, close: { status: 'supported' },
    sessionResume: { status: 'supported', mode: 'same_host_idle_thread' },
    steer: { status: 'supported', mode: 'expected_turn_id' },
    toolPermissions: { status: 'degraded', reason: 'Command/file approvals require host scope checks; other server requests are denied.' },
    followUp: { status: 'unsupported', reason: 'Submit a new turn after the current one settles.' },
    toolCancellation: { status: 'unsupported', reason: 'Stable integration interrupts the whole turn.' },
    contextCompaction: { status: 'supported', mode: 'native_thread' },
  }
  private readonly sessions = new Map<string, Session>()
  private readonly openingSessions = new Set<string>()
  private readonly options: Readonly<CodexRuntimeOptions>
  constructor(options: CodexRuntimeOptions) {
    if (![options.connectionId, options.ownerId, options.hostId].every(identifier)
      || !['read-only', 'workspace-write'].includes(options.permissionMode)
      || typeof options.authorize !== 'function' || typeof options.open !== 'function'
      || !options.approvals) throw new Error('Codex requires a scoped native host and approval service.')
    for (const value of [options.startupTimeoutMs, options.controlTimeoutMs, options.cancelTimeoutMs, options.maxTurnMs]) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new Error('Invalid Codex deadline.')
    }
    if (options.permissionProfile && (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(options.permissionProfile.id) || !/^[a-f0-9]{64}$/.test(options.permissionProfile.digest))) throw new Error('Codex requires a verified named permission profile.')
    const profile=options.permissionProfile
    if(profile?.unattended!==undefined&&(!profile.inlineSandbox||profile.id!=='synbeat_native'||options.permissionMode!=='workspace-write'
      ||!['workspace','full'].includes(profile.unattended)))throw new Error('Invalid unattended Codex scope.')
    this.options = Object.freeze({ ...options, ...(options.permissionProfile ? { permissionProfile: Object.freeze({ ...options.permissionProfile }) } : {}) })
  }
  canUse() { return { usable: true } } // A constructed driver already has an explicit host; this is not plan readiness.
  private get controlMs() { return this.options.controlTimeoutMs ?? 15_000 }
  private authorize(session: Session, action: Parameters<CodexRuntimeOptions['authorize']>[1], turn?: Turn, approval?: { method: string; params: CodexRecord; item: CodexRecord }) {
    const scope = { ...session.scope, ...(session.ref.id ? { threadId: session.ref.id } : {}), ...(turn ? { runId: turn.id } : {}) }
    const signal = turn ? AbortSignal.any([session.lifetime.signal, turn.lifetime.signal]) : session.lifetime.signal
    return bounded(this.options.authorize(scope, action, signal, approval), this.controlMs, 'authorization').then(() => signal.throwIfAborted())
  }
  async createSession(request: RuntimeSessionRequest): Promise<RuntimeSessionRef> {
    if (!request.workspace || !isAbsolute(request.workspace) || !identifier(request.systemSessionId)
      || !identifier(request.agentConfig.id) || request.agentConfig.harnessKind !== 'codex') throw new Error('Codex requires an explicit Agent, session and absolute workspace.')
    if (request.deadlineAt !== undefined && request.deadlineAt <= Date.now()) throw new Error('Codex session deadline expired.')
    const scope: CodexAuthorityScope = Object.freeze({
      connectionId: this.options.connectionId, ownerId: this.options.ownerId, hostId: this.options.hostId,
      agentId: request.agentConfig.id, systemSessionId: request.systemSessionId,
      workspace: resolve(request.workspace), permissionMode: this.options.permissionMode,
      ...(this.options.permissionProfile ? { permissionProfileId: this.options.permissionProfile.id, permissionProfileDigest: this.options.permissionProfile.digest } : {}),
    })
    const digest = createHash('sha256').update(JSON.stringify({ ...scope, model: this.options.model ?? null, instructions: this.options.instructions ?? null })).digest('hex')
    const previous = request.runtimeSession
    const history = this.options.history
    if(history&&(!identifier(history.id)||!['resume','fork'].includes(history.mode)))throw Error('Invalid local history selection.')
    if (previous && (previous.type !== 'codex' || !identifier(previous.id) || previous.metadata?.scopeDigest !== digest || previous.metadata?.version !== 1)) throw new Error('Codex session belongs to a different native scope.')
    if (this.openingSessions.has(scope.systemSessionId) || [...this.sessions.values()].some(session => session.scope.systemSessionId === scope.systemSessionId && !session.poisoned)) throw new Error('Codex session is already open.')
    this.openingSessions.add(scope.systemSessionId)
    const session: Session = {
      scope, digest, ref: { type: 'codex', id: previous?.id || '', metadata: { version: 1, scopeDigest: digest, connectionId: scope.connectionId } },
      lifetime: new AbortController(), poisoned: false,
    }
    const deadline = Math.min(request.deadlineAt ?? Infinity, Date.now() + (this.options.startupTimeoutMs ?? this.controlMs))
    const timeLeft = () => Math.max(1, deadline - Date.now())
    let opening: Promise<CodexClient> | undefined
    try {
      await bounded(this.authorize(session, previous || history ? 'resume' : 'create'), timeLeft(), 'session authorization')
      opening = this.options.open(scope, {
        notification: (method, params) => this.notification(session, method, params),
        request: (method, params, signal) => this.approval(session, method, params, signal),
        failure: () => this.lost(session, 'Codex connection lost; tool outcomes may be unknown.', 'disconnected'),
      }, session.lifetime.signal)
      session.client = await bounded(opening, timeLeft(), 'host startup')
      if (session.poisoned) throw new Error('Codex host exited during startup.')
      const initialized = await bounded(session.client.request('initialize', { clientInfo: { name: 'synbeat_team', title: 'SynBeat', version: '0.1.0' }, capabilities: { experimentalApi: Boolean(this.options.permissionProfile) } }), timeLeft(), 'initialization')
      if (!codexRecord(initialized) || typeof initialized.userAgent !== 'string') throw new Error('Invalid Codex initialization response.')
      session.client.notify('initialized')
      const source=previous?.id??history?.id
      const fork=!previous&&history?.mode==='fork'
      if(history&&source){
        const saved=record(record(await bounded(session.client.request('thread/read',{threadId:source,includeTurns:false}),timeLeft(),'history check')).thread)
        if(saved.id!==source||typeof saved.cwd!=='string'||!sameNativePath(saved.cwd,scope.workspace)||
          saved.ephemeral||Array.isArray(saved.dynamicTools)&&saved.dynamicTools.length)
          throw Error('The selected Codex conversation is unavailable.')
        if (record(saved.status).type === 'active') throw new CodexStartupError('busy')
      }
      const result = record(await bounded(session.client.request(fork?'thread/fork':source?'thread/resume':'thread/start', {
        ...(source ? { threadId: source, excludeTurns: true } : {}),
        cwd: scope.workspace, approvalPolicy: this.options.permissionProfile?.unattended?'never':'on-request', approvalsReviewer: 'user',
        // A Desktop thread can retain additional roots (e.g. visualizations)
        // independently of cwd. Request only this grant, then verify the reply.
        ...(this.options.permissionProfile?.inlineSandbox ? { runtimeWorkspaceRoots: [scope.workspace] } : {}),
        ...(this.options.permissionProfile && !this.options.permissionProfile.inlineSandbox ? { permissions: this.options.permissionProfile.id } : { sandbox: this.options.permissionProfile?.unattended==='full'?'danger-full-access':scope.permissionMode }),
        ...(this.options.model ? { model: this.options.model } : {}),
        ...(this.options.instructions ? { developerInstructions: this.options.instructions } : {}),
      }), timeLeft(), 'thread startup'))
      const thread = record(result.thread)
      if (!identifier(thread.id) || (source && (fork ? source===thread.id : source!==thread.id))) throw new Error('Invalid Codex thread identity.')
      if (this.sessions.has(thread.id)) throw new Error('Codex returned an already loaded thread.')
      if (typeof result.cwd === 'string' && !sameNativePath(result.cwd,scope.workspace)) throw new Error('Codex thread belongs to another workspace; review it before restoring.')
      if (record(thread.status).type === 'active'
        || (Array.isArray(thread.turns) && thread.turns.some(turn => record(turn).status === 'inProgress'))) throw new CodexStartupError('busy')
      const unattended=this.options.permissionProfile?.unattended
      if (typeof result.cwd !== 'string' || result.approvalPolicy !== (unattended?'never':'on-request') || result.approvalsReviewer !== 'user') throw new Error('Codex did not confirm the requested workspace and user approval policy.')
      if (this.options.permissionProfile?.inlineSandbox) {
        // Confirm the exact local choice on start, resume and fork. A missing
        // sandbox is never interpreted as permission to run unrestricted.
        const sandbox=record(result.sandbox)
        const roots=result.runtimeWorkspaceRoots
        const readOnly = sandbox.type === 'readOnly'
        const emptyRoots = Array.isArray(sandbox.writableRoots) && sandbox.writableRoots.length === 0
        const allowed = unattended==='full' ? sandbox.type==='dangerFullAccess' : readOnly
          ? (scope.permissionMode === 'read-only' || this.options.permissionProfile.allowReadOnlyFallback === true)
            && (sandbox.writableRoots === undefined || emptyRoots)
          : scope.permissionMode === 'workspace-write' && sandbox.type === 'workspaceWrite' && emptyRoots
        if (!allowed || (unattended!=='full'&&sandbox.networkAccess !== (!readOnly&&unattended==='workspace')) ||
          (roots!=null && (!Array.isArray(roots)||roots.length!==1||typeof roots[0]!=='string'||!sameNativePath(roots[0],scope.workspace))))
          throw new CodexStartupError('sandbox')
        session.nativeReadOnly = readOnly
      } else if (this.options.permissionProfile && record(result.activePermissionProfile).id !== this.options.permissionProfile.id) throw new Error('Codex did not confirm the requested permission profile.')
      if (session.poisoned || session.lifetime.signal.aborted) throw new Error('Codex host closed during startup.')
      session.ref.id = thread.id
      this.sessions.set(thread.id, session)
      return structuredClone(session.ref)
    } catch (error) {
      session.poisoned = true; session.lifetime.abort()
      if (session.client) await this.dispose(session).catch(() => undefined)
      else if (opening) void opening.then(client => client.close()).catch(() => undefined)
      throw error
    } finally { this.openingSessions.delete(scope.systemSessionId) }
  }
  restoreSession(request: RuntimeSessionRequest) {
    if (!request.runtimeSession) return Promise.reject(new Error('Codex restore requires a persisted native reference.'))
    return this.createSession(request)
  }
  private session(ref: RuntimeSessionRef) {
    const session = this.sessions.get(ref.id)
    if (!session || session.poisoned || ref.type !== 'codex' || ref.metadata?.scopeDigest !== session.digest) throw new Error('Codex session is unavailable; restore its authorized context first.')
    return session
  }
  isReadOnlyFallback(ref: RuntimeSessionRef) {
    const session = this.session(ref)
    return session.nativeReadOnly === true && session.scope.permissionMode === 'workspace-write'
  }
  submit(ref: RuntimeSessionRef, request: RuntimeSubmitRequest): RuntimeSubmitHandle {
    return this.beginTurn(ref,request,false)
  }
  startCompaction(ref:RuntimeSessionRef):RuntimeSubmitHandle {
    return this.beginTurn(ref,{query:'/compact'},true)
  }
  async compactSession(ref:RuntimeSessionRef,instructions?:string){
    if(instructions?.trim())throw new Error('Native Codex compaction uses its thread settings.')
    const handle=this.startCompaction(ref)
    let completed=false
    for await(const event of handle.events)if(event.type==='run.completed')completed=true
    const result=await handle.result
    if(!completed||result.error)throw new Error(result.error||'Native compaction was interrupted.')
    return {}
  }
  private beginTurn(ref:RuntimeSessionRef, request:RuntimeSubmitRequest, compact:boolean):RuntimeSubmitHandle {
    const session = this.session(ref)
    if (session.active) throw new Error('Codex session already has an active turn.')
    if (!request.query.trim() || request.query.length > 256_000) throw new Error('Invalid Codex prompt.')
    if (request.workspace && resolve(request.workspace) !== session.scope.workspace) throw new Error('Codex workspace changed.')
    if (request.systemPrompt && request.systemPrompt !== this.options.instructions) throw new Error('Codex instructions changed; create a new authorized session scope.')
    if (request.tools?.length || request.relayContext || request.contextCheckpoint || request.history?.length) throw new Error('Codex native history and tool context must be restored by the authorized host; arbitrary injection is unsupported.')
    let resolveResult!: Turn['resolve'], started!: () => void
    const turn: Turn = {
      id: randomUUID(), compact, dispatched: false, settled: false, items: new Map(), early: [], bytes: 0, events: 0,
      queue: new AsyncEventQueue(), lifetime: new AbortController(),
      result: new Promise(resolve => { resolveResult = resolve }), resolve: result => resolveResult(result),
      ready: new Promise(resolve => { started = resolve }), started: () => started(),
    }
    session.active = turn
    this.emit(turn, { type: 'run.started', runId: turn.id, source: 'codex', payload: { task: request.query } })
    turn.timer = setTimeout(() => { turn.cancelCause = 'deadline'; void this.cancel(session, turn).catch(() => undefined) }, this.options.maxTurnMs ?? 600_000)
    void this.start(session, turn, request)
    return {
      runId: turn.id, events: turn.queue.iterate(), result: turn.result,
      cancel: () => this.cancel(session, turn),
      forceTerminate: async () => { this.lost(session, 'Codex execution terminated; tool outcomes may be unknown.'); await this.dispose(session) },
    }
  }
  /** Keep the policy verified when opening this session, including a read-only fallback. */
  private sandboxPolicy(session: Session) {
    if (!this.options.permissionProfile?.inlineSandbox) return undefined
    const unattended=this.options.permissionProfile.unattended
    if(unattended==='full')return {type:'dangerFullAccess'}
    return session.nativeReadOnly
      ? { type:'readOnly', networkAccess:false }
      : { type:'workspaceWrite', writableRoots:[], networkAccess:unattended==='workspace' }
  }
  private async start(session: Session, turn: Turn, request: RuntimeSubmitRequest) {
    try {
      await this.authorize(session, 'turn', turn)
      if (turn.settled) return
      if (turn.cancelCause) { this.finish(session, turn, turn.cancelCause === 'user' ? 'cancelled' : 'failed', 'Codex turn stopped before dispatch.'); return }
      turn.dispatched = true
      if(turn.compact){
        await bounded(session.client!.request('thread/compact/start',{threadId:session.ref.id}),this.controlMs,'compaction start')
        return
      }
      // Windows sandbox setup may wait for OS consent. Only let Codex start it for
      // a real tool call. A speculative command on this transport can time out and
      // abort the active turn, including a pending user approval.
      const read = { type: 'restricted', includePlatformDefaults: true, readableRoots: [session.scope.workspace] }
      const inline = this.sandboxPolicy(session)
      const result = record(await bounded(session.client!.request('turn/start', {
        threadId: session.ref.id, input: [{ type: 'text', text: request.query }],
        cwd: session.scope.workspace, approvalPolicy: this.options.permissionProfile?.unattended?'never':'on-request', approvalsReviewer: 'user',
        ...(inline ? { sandboxPolicy: inline }
          : this.options.permissionProfile ? { permissions: this.options.permissionProfile.id } : { sandboxPolicy: session.scope.permissionMode === 'read-only'
          ? { type: 'readOnly', access: read }
          : { type: 'workspaceWrite', writableRoots: [session.scope.workspace], readOnlyAccess: read, networkAccess: false } }),
        ...(this.options.model ? { model: this.options.model } : {}),
      }), this.controlMs, 'turn start'))
      if (turn.settled) return
      const native = record(result.turn)
      if (!identifier(native.id)) throw new Error('Invalid Codex turn identity.')
      turn.nativeId = native.id
      turn.started()
      const early = turn.early.splice(0)
      for (const event of early) this.notification(session, event.method, event.params, true)
      if (!turn.settled && ['completed', 'interrupted', 'failed'].includes(text(native.status))) this.complete(session, turn, native)
    } catch {
      if (!turn.settled) {
        if (!turn.dispatched && turn.cancelCause) this.finish(session, turn, turn.cancelCause === 'user' ? 'cancelled' : 'failed', 'Codex turn stopped before dispatch.')
        else this.lost(session, turn.dispatched ? 'Codex start was not confirmed; the task must not be replayed automatically.' : 'Codex turn authorization failed.', turn.dispatched?'unconfirmed':'binding')
      }
    } finally { if(!turn.compact||turn.nativeId||turn.settled)turn.started() }
  }
  private emit(turn: Turn, event: RuntimeStreamEvent) { if (!turn.settled) turn.queue.push(event) }
  private notification(session: Session, method: string, params: CodexRecord, replay = false) {
    const turn = session.active
    if (!turn || turn.settled || params.threadId !== session.ref.id) return
    if (!replay) {
      turn.bytes += Buffer.byteLength(JSON.stringify(params)); turn.events++
      if (turn.bytes > 8 * 1024 * 1024 || turn.events > 20_000) { this.lost(session, 'Codex turn exceeded the event limit.', 'limit'); return }
    }
    if(turn.compact&&!turn.nativeId&&turn.dispatched&&method==='turn/started'){
      const id=record(params.turn).id
      if(identifier(id)){turn.nativeId=id;turn.started()}
      return
    }
    if (!turn.nativeId) {
      if (turn.dispatched) {
        if (turn.early.length >= 128) { this.lost(session, 'Codex emitted too many events before start acknowledgement.', 'limit'); return }
        turn.early.push({ method, params })
      }
      return
    }
    const nativeTurn = record(params.turn)
    if ((params.turnId ?? nativeTurn.id) !== turn.nativeId) return
    if(turn.compact&&method==='item/completed'&&record(params.item).type==='contextCompaction'){turn.compactItem=true;return}
    if(turn.compact&&method==='thread/compacted'){turn.compactItem=true;return}
    if(turn.compact&&method==='turn/completed'&&nativeTurn.status==='completed'&&!turn.compactItem&&
      !(Array.isArray(nativeTurn.items)&&nativeTurn.items.some(item=>record(item).type==='contextCompaction'))){
      this.lost(session,'Native compaction was not confirmed.');return
    }
    if (method === 'turn/completed') { this.complete(session, turn, nativeTurn); return }
    if (method === 'thread/tokenUsage/updated') {
      const last = record(record(params.tokenUsage).last)
      if (typeof last.inputTokens === 'number' && typeof last.outputTokens === 'number' && [last.inputTokens, last.outputTokens].every(value => Number.isSafeInteger(value) && value >= 0)) {
        turn.usage = { input: last.inputTokens, output: last.outputTokens, ...(typeof last.cachedInputTokens === 'number' && Number.isSafeInteger(last.cachedInputTokens) && last.cachedInputTokens >= 0 ? { cacheRead: last.cachedInputTokens } : {}) }
      }
      return
    }
    if (method === 'item/agentMessage/delta' && identifier(params.itemId) && typeof params.delta === 'string') {
      let item = turn.items.get(params.itemId)
      if (!item) { item = { type: 'agentMessage', text: '', native: {}, completed: false, lifetime: new AbortController() }; turn.items.set(params.itemId, item) }
      if (item.type !== 'agentMessage' || item.completed) return
      item.text += params.delta
      this.emit(turn, { type: 'text_delta', runId: turn.id, source: 'codex', delta: params.delta })
      return
    }
    if (method === 'item/reasoning/summaryTextDelta' && typeof params.delta === 'string') {
      this.emit(turn, { type: 'reasoning_delta', runId: turn.id, source: 'codex', delta: params.delta }); return
    }
    if (method !== 'item/started' && method !== 'item/completed') return
    const native = record(params.item)
    if (!identifier(native.id) || typeof native.type !== 'string') { this.lost(session, 'Invalid Codex item.', 'protocol'); return }
    let item = turn.items.get(native.id)
    if (item?.completed) return
    if (!item) {
      item = { type: native.type, text: '', native, completed: false, lifetime: new AbortController() }
      turn.items.set(native.id, item)
    }
    if (item.type !== native.type) { this.lost(session, 'Codex item identity changed.', 'protocol'); return }
    item.native = native
    item.phase = text(native.phase) || item.phase
    if (item.type === 'agentMessage' && typeof native.text === 'string' && native.text.trim() && (method === 'item/completed' || !item.text)) {
      // Some app-server versions send only the completed item, or omit its final delta.
      if(native.text.startsWith(item.text)&&native.text.length>item.text.length)
        this.emit(turn,{type:'text_delta',runId:turn.id,source:'codex',delta:native.text.slice(item.text.length)})
      item.text=native.text
    }
    const name = toolName(native)
    if (name && !item.toolName) {
      item.toolName = name
      this.emit(turn, { type: 'tool_started', runId: turn.id, source: 'codex', toolCallId: native.id, toolName: name })
      this.emit(turn, { type: 'tool_call', runId: turn.id, source: 'codex', toolCallId: native.id, toolName: name, arguments: boundedText(toolInput(native)) })
    }
    if (method === 'item/completed') {
      item.completed = true
      item.lifetime.abort()
      if (name) this.emit(turn, {
        type: 'tool_result', runId: turn.id, source: 'codex', toolCallId: native.id, toolName: name,
        content: boundedText(native.aggregatedOutput ?? native.result ?? native.changes ?? native.error ?? native.status),
        isError: native.status === 'failed' || native.status === 'declined' || Boolean(native.error) || typeof native.exitCode === 'number' && native.exitCode !== 0,
      })
    }
  }
  private complete(session: Session, turn: Turn, native: CodexRecord) {
    // Process cleanup can run before the interrupt RPC resolves. The terminal
    // notification, not the later state of the closing session, confirms the stop.
    turn.confirmedStop = native.status === 'interrupted' || native.status === 'completed'
    if (native.status === 'completed') this.finish(session, turn, turn.cancelCause === 'deadline' ? 'failed' : 'completed', 'Codex turn deadline exceeded.')
    else if (native.status === 'interrupted') this.finish(session, turn, turn.cancelCause === 'deadline' ? 'failed' : 'cancelled', turn.cancelCause === 'deadline' ? 'Codex turn deadline exceeded.' : 'Codex confirmed interruption.')
    else if (native.status === 'failed') this.finish(session, turn, 'failed', 'Codex turn failed. Check the native account, quota and sandbox status before retrying.')
    else this.lost(session, 'Invalid Codex terminal status.', 'protocol')
  }
  private finish(session: Session, turn: Turn, status: 'completed' | 'cancelled' | 'failed', message = '', reason: NativeFailureReason = 'turn') {
    if (turn.settled) return
    clearTimeout(turn.timer)
    turn.lifetime.abort()
    turn.early = []
    // A terminal interrupt confirms the turn stopped. Only unfinished actions can
    // still have an unknown outcome. Synthetic tool results below are for display.
    let unconfirmedTools = false
    for (const [id, item] of turn.items) if (item.toolName && !item.completed) {
      if (item.toolName !== 'codex.webSearch') unconfirmedTools = true
      this.emit(turn, { type: 'tool_result', runId: turn.id, source: 'codex', toolCallId: id, toolName: item.toolName, isError: true, content: 'The turn ended without a confirmed tool result; effects may be unknown.' })
    }
    const outputText = output(turn), usage = turn.usage
    this.emit(turn, status === 'completed'
      ? { type: 'run.completed', runId: turn.id, source: 'codex', finalText: outputText, ...(usage ? { usage } : {}) }
      : status === 'cancelled' ? { type: 'run.cancelled', runId: turn.id, source: 'codex', reason: message, ...(unconfirmedTools ? { unconfirmedTools } : {}) }
        : { type: 'run.failed', runId: turn.id, source: 'codex', message, code: nativeFailureCode('codex', reason), retryable: false })
    turn.settled = true; turn.started(); turn.queue.end()
    turn.resolve({ outputText, runtimeSessionId: session.ref.id, ...(usage ? { usage } : {}), ...(status === 'failed' ? { error: message } : {}) })
    if (session.active === turn) session.active = undefined
  }
  private lost(session: Session, message: string, reason: NativeFailureReason = 'turn') {
    if (session.poisoned) return
    session.poisoned = true; session.lifetime.abort()
    if (session.active) this.finish(session, session.active, 'failed', message, reason)
    if (session.client) void this.dispose(session).catch(() => undefined)
  }
  private async approval(session: Session, method: string, params: CodexRecord, signal: AbortSignal): Promise<unknown> {
    const turn = session.active
    // 'never' lets Codex run permitted operations. It is not blanket approval
    // of an unexpected escalation beyond a configured Windows sandbox.
    if(this.options.permissionProfile?.unattended){
      if(method==='item/permissions/requestApproval')return nothingGranted()
      if(method==='item/commandExecution/requestApproval'||method==='item/fileChange/requestApproval')return {decision:'decline'}
    }
    if (method === 'item/permissions/requestApproval') return this.permissions(session, turn, params, signal)
    const known = method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval'
    if (!known) {
      if (turn) this.lost(session, 'Codex requested an interaction this integration does not support.')
      throw new Error('Unsupported Codex server request.')
    }
    // A command approval can run outside the sandbox. Never escalate a read-only turn.
    if (session.nativeReadOnly || !turn || turn.compact || params.threadId !== session.ref.id) return { decision: 'decline' }
    await bounded(turn.ready, this.controlMs, 'approval scope')
    const current = () => !signal.aborted && !turn.lifetime.signal.aborted && !turn.settled && session.active === turn && params.turnId === turn.nativeId && !turn.items.get(text(params.itemId))?.completed
    if (!current() || !identifier(params.itemId)) return { decision: 'decline' }
    const item = turn.items.get(params.itemId)
    if (!item || item.completed || (method.includes('commandExecution') ? item.type !== 'commandExecution' : item.type !== 'fileChange')) return { decision: 'decline' }
    const approvals = this.options.currentApprovals?.() ?? this.options.approvals
    let approvalId: string | undefined
    let awaitingCreation = true
    const cancel = () => { if (approvalId) void this.cancelApproval(approvals, approvalId).catch(() => undefined) }
    const lifetime = AbortSignal.any([signal, turn.lifetime.signal, session.lifetime.signal, item.lifetime.signal])
    lifetime.addEventListener('abort', cancel, { once: true })
    try {
      // Host must reject requests that would exceed its verified tool boundary.
      const payload = { method, params: structuredClone(params), item: structuredClone(item.native) }
      await this.authorize(session, 'approval', turn, payload)
      if (!current()) return { decision: 'decline' }
      const input = { ...payload.params, item: structuredClone(item.native) }
      // What is asked beyond the sandbox is named, so that the owner decides knowing it.
      const beyond = beyondSandbox(params)
      const creation = approvals.createRequest({
        sessionId: session.scope.systemSessionId,
        toolName: params.networkApprovalContext ? 'codex.network' : params.additionalPermissions ? 'codex.permissions' : item.toolName!,
        toolInput: input, severity: 'high',
        summary: beyond ? 'Codex requests ' + beyond + '.'
          : method.includes('fileChange') ? 'Approve the proposed Codex file changes once.' : 'Approve this Codex command once.',
        timeoutMs: 120_000,
      }, turn.id)
      void creation.then(value => { if (!awaitingCreation) return this.cancelApproval(approvals, value.id) }).catch(() => undefined)
      const approval = await bounded(creation, this.controlMs, 'approval creation')
      approvalId = approval.id
      if (!current()) return { decision: 'decline' }
      const decision = await bounded(approvals.waitForDecision(approval.id, 120_000), 120_500, 'approval decision')
      if (decision !== 'approved' || !current()) return { decision: 'decline' }
      if (Array.isArray(params.availableDecisions) && !params.availableDecisions.includes('accept')) return { decision: 'decline' }
      await this.authorize(session, 'approval', turn, payload)
      return { decision: current() ? 'accept' : 'decline' } // Never persist session-wide grants or exec-policy amendments.
    } catch { return { decision: 'decline' } }
    finally { awaitingCreation = false; lifetime.removeEventListener('abort', cancel); if (approvalId) await this.cancelApproval(approvals, approvalId).catch(() => undefined) }
  }
  /** A tool that is not a command asks for network access or for paths beyond the sandbox.
   * Its owner decides. What is granted lasts this turn; nothing is kept for a later one. */
  private async permissions(session: Session, turn: Turn | undefined, params: CodexRecord, signal: AbortSignal): Promise<unknown> {
    // Never escalate a read-only turn.
    if (session.nativeReadOnly || !turn || turn.compact || params.threadId !== session.ref.id) return nothingGranted()
    const asked = beyondSandbox({ additionalPermissions: params.permissions })
    // A request that names nothing recognizable is granted nothing.
    if (!asked) return nothingGranted()
    await bounded(turn.ready, this.controlMs, 'approval scope')
    const current = () => !signal.aborted && !turn.lifetime.signal.aborted && !turn.settled && session.active === turn && params.turnId === turn.nativeId
    if (!current()) return nothingGranted()
    const approvals = this.options.currentApprovals?.() ?? this.options.approvals
    let approvalId: string | undefined
    let awaitingCreation = true
    const cancel = () => { if (approvalId) void this.cancelApproval(approvals, approvalId).catch(() => undefined) }
    const lifetime = AbortSignal.any([signal, turn.lifetime.signal, session.lifetime.signal])
    lifetime.addEventListener('abort', cancel, { once: true })
    try {
      const payload = { method: 'item/permissions/requestApproval', params: structuredClone(params), item: { type: 'permissions' } }
      // Host must refuse where it did not define the sandbox or the turn is not writable.
      await this.authorize(session, 'approval', turn, payload)
      if (!current()) return nothingGranted()
      const creation = approvals.createRequest({
        sessionId: session.scope.systemSessionId, toolName: 'codex.permissions', toolInput: structuredClone(params),
        severity: 'high', summary: 'Codex requests ' + asked + '.', timeoutMs: 120_000,
      }, turn.id)
      void creation.then(value => { if (!awaitingCreation) return this.cancelApproval(approvals, value.id) }).catch(() => undefined)
      const approval = await bounded(creation, this.controlMs, 'approval creation')
      approvalId = approval.id
      if (!current()) return nothingGranted()
      const decision = await bounded(approvals.waitForDecision(approval.id, 120_000), 120_500, 'approval decision')
      if (decision !== 'approved' || !current()) return nothingGranted()
      await this.authorize(session, 'approval', turn, payload)
      // Only what was asked for, and only for this turn.
      return current() ? { permissions: structuredClone(record(params.permissions)), scope: 'turn' } : nothingGranted()
    } catch { return nothingGranted() }
    finally { awaitingCreation = false; lifetime.removeEventListener('abort', cancel); if (approvalId) await this.cancelApproval(approvals, approvalId).catch(() => undefined) }
  }
  private async cancelApproval(approvals: ApprovalService, id: string) {
    if (approvals.cancelRequest) await approvals.cancelRequest(id, 'Codex request settled.')
    else await approvals.reject(id, 'Codex request settled.')
    // Drain services that retain a decision until their first waiter arrives.
    await approvals.waitForDecision(id, 1).catch(() => undefined)
  }
  private cancel(session: Session, turn: Turn): Promise<void> {
    if (turn.cancellation) return turn.cancellation
    if (turn.settled) return Promise.resolve()
    turn.cancelCause ??= 'user'
    // Immediately revoke pending UI approvals, even while turn/start is in flight.
    turn.lifetime.abort()
    turn.cancellation = (async () => {
      try {
        await bounded(turn.ready, this.controlMs, 'turn start during cancellation')
        if (turn.settled) return
        const interrupt=session.client!.request('turn/interrupt', { threadId: session.ref.id, turnId: turn.nativeId })
        await bounded(Promise.race([interrupt,turn.result]), this.options.cancelTimeoutMs ?? 5_000, 'interrupt')
        await bounded(turn.result, this.options.cancelTimeoutMs ?? 5_000, 'interruption confirmation')
        if (!turn.confirmedStop) throw new Error('Codex cancellation was not confirmed.')
      } catch {
        if (turn.confirmedStop) return
        this.lost(session, 'Codex cancellation was not confirmed; tool outcomes may be unknown.')
        await this.dispose(session)
        throw new Error('Codex cancellation was not confirmed; the native session cannot be reused.')
      }
    })()
    return turn.cancellation
  }
  async cancelTurn(ref: RuntimeSessionRef, runId: string) {
    const session = this.session(ref), turn = session.active
    if (!turn) return
    if (turn.id !== runId) throw new Error('Codex run identity mismatch.')
    await this.cancel(session, turn)
  }
  async sendMessage(ref: RuntimeSessionRef, runId: string, message: string, mode: 'steer' | 'follow_up') {
    const session = this.session(ref), turn = session.active
    if (mode !== 'steer') throw new Error('Codex follow-up requires a new turn after completion.')
    if (!turn || turn.compact || turn.id !== runId || turn.cancelCause || !message.trim() || message.length > 32_000) throw new Error('Codex turn is not available for steering.')
    await turn.ready
    await this.authorize(session, 'steer', turn)
    if (turn.settled || turn.cancelCause) throw new Error('Codex turn already ended.')
    const result = record(await bounded(session.client!.request('turn/steer', { threadId: ref.id, expectedTurnId: turn.nativeId, input: [{ type: 'text', text: message }] }), this.controlMs, 'steering'))
    if (result.turnId !== turn.nativeId || turn.settled) throw new Error('Codex steering was not confirmed for this turn.')
    this.emit(turn, { type: 'message.delivered', runId, source: 'codex', message, mode })
  }
  private dispose(session: Session): Promise<void> {
    if (!session.closing) {
      session.poisoned = true; session.lifetime.abort()
      session.closing = session.client ? bounded(session.client.close(), this.controlMs, 'host termination') : Promise.resolve()
    }
    return session.closing
  }
  async closeSession(ref: RuntimeSessionRef) {
    const session = this.sessions.get(ref.id)
    if (!session) return
    if (ref.type !== 'codex' || ref.metadata?.scopeDigest !== session.digest) throw new Error('Codex close scope mismatch.')
    try { if (session.active) await this.cancel(session, session.active) }
    finally { await this.dispose(session); this.sessions.delete(ref.id) }
  }
}
