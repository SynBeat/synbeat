import type { WorkspaceResume } from './workspaceResume.js'
import { createHash } from 'node:crypto'
import { parseRemoteToolCall, parseRemoteToolResult, remoteToolCallJson, REMOTE_TOOL_GRANT_MAX_TTL_MS } from '@synbeat/types'
import type { ExecutionNodeRegistration, RemoteToolCall, RemoteToolDelivery, RemoteToolPoll, RemoteToolRun } from '@synbeat/types'
import { LocalDataError, PrivateStore } from './privateStore.js'
import { RemoteToolDaemon, RemoteToolDenied } from './remoteToolDaemon.js'
import type { RemoteToolEnvironment, RemoteToolSandboxFactory } from './remoteToolSandbox.js'

type Authorization = Omit<Parameters<RemoteToolSandboxFactory>[0], 'run' | 'signal' | 'validate'>
type Context = { run: RemoteToolRun; leaseUntil: number; controller: AbortController; environment?: Promise<RemoteToolEnvironment>; stopped: boolean; stopping?: Promise<void>; preparing?: Promise<void> }
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

/** Outbound-only transport. Host integration must supply independent, durable local consent. */
export class DesktopRemoteToolPeer {
  private registration?: ExecutionNodeRegistration
  private send?: (suffix: string, body: unknown) => Promise<any>
  private readWorkspaceGrants?: (agent:string,after?:string)=>Promise<any>
  private readonly contexts = new Map<string, Context>()
  private readonly calls = new Map<string, Promise<void>>()
  private readonly retired = new Set<string>()
  private readonly pendingStops = new Set<string>()
  private readonly daemon: RemoteToolDaemon
  private closing = false
  private closed?: Promise<void>
  private reporting?: Promise<void>
  private readonly retry = new Map<string, { at: number; failures: number }>()
  private timer: ReturnType<typeof setInterval>
  constructor(private readonly store: PrivateStore, private readonly input: {
    organizationId: string; userId: string
    resume?:WorkspaceResume
    factory: RemoteToolSandboxFactory
    /** Must recheck local account, agent, session, consent generation, workspace and read-only bound. */
    authorizeRun(run: RemoteToolRun): Promise<Authorization>
    busyAgents(): string[]
  }) {
    store.recoverToolDeliveries()
    this.daemon = new RemoteToolDaemon({ journal: store, authorize: async call => {
      const context = this.contexts.get(call.scope.runId)
      if (!context || JSON.stringify(call.scope) !== JSON.stringify(context.run.scope) || call.deadlineAt !== context.run.deadlineAt) throw new RemoteToolDenied('Tool Run authority does not match.')
      const authorization = await this.validate(context)
      if(call.operation.operation==='read'&&call.operation.purpose==='project_memory'&&!context.run.projectMemory)throw new RemoteToolDenied('Project memory was not authorized for this Run.')
      if (context.run.readOnly && call.operation.operation !== 'read') throw new RemoteToolDenied('This tool Run is read-only.')
      return { leaseUntil: context.leaseUntil, execute: async (operation, signal) => {
        // Validation never starts an executor; it is created only for a real call.
        await this.validate(context)
        await context.preparing
        context.environment ??= input.factory(this.environmentInput(context, authorization))
        const environment = await context.environment
        await this.validate(context)
        return environment.execute(operation, signal)
      } }
    } })
    this.timer = setInterval(() => {
      for (const context of this.contexts.values()) if (!context.stopped) void this.validate(context).catch(() => this.stop(context)).catch(() => undefined)
      void this.flush().catch(() => undefined)
    }, 250)
    this.timer.unref()
  }
  get restoringFolders(){return Boolean(this.input.resume?.pending)}
  connected(registration: ExecutionNodeRegistration, send: (suffix: string, body: unknown) => Promise<any>, readWorkspaceGrants?: (agent:string,after?:string)=>Promise<any>) {
    if (this.closing) throw new Error('Tool peer is closed.')
    if (this.registration && (this.registration.epoch !== registration.epoch || this.registration.nodeId !== registration.nodeId)) for (const context of this.contexts.values()) void this.stop(context).catch(() => undefined)
    this.registration = structuredClone(registration); this.send = send; this.readWorkspaceGrants=readWorkspaceGrants
    this.input.resume?.start(registration,send)
    void this.flush().catch(() => undefined)
  }
  retryFolderRestore(){
    const resume=this.input.resume
    if(this.closing||!this.registration||!this.send||!resume||resume.pending||resume.issue!=='retry')return
    resume.stop()
    resume.start(this.registration,this.send)
  }
  pollInput(): RemoteToolPoll { return { version: 1, active: [...this.contexts.keys()], busyAgents: this.input.busyAgents(), stopped: [...this.pendingStops].slice(0,16) } }
  connection() { return !this.closing && this.registration ? { ...this.registration } : undefined }
  async bind(value: unknown) {
    if(this.closing||!this.send||!this.registration)throw new Error('本机工具服务正在连接，请稍后重试。')
    if(this.registration.control?.managedTasks===false)throw new Error('此 Hub 尚未提供设备上的受管执行。')
    return this.send('/tool-bindings',value)
  }
  async publishWorkspaceGrant(value: unknown) {
    if (this.closing || !this.send || !this.registration) throw new Error('本机工具服务正在连接，请稍后重试。')
    if(this.registration.control?.workspaceConsentVersion===2){
      if(!this.readWorkspaceGrants)throw new Error('设备授权读取服务不可用。')
      const registration=this.registration,body=value as Record<string,unknown>
      let after:string|undefined,existing:any
      do{
        const page=await this.readWorkspaceGrants(String(body.agent_id),after)
        if(!Array.isArray(page.items))throw new Error('空间授权响应无效。')
        existing=page.items.find((row:any)=>row.node_id===registration.nodeId&&row.workspace_ref===body.workspace_ref)
        if(existing||!page.next_cursor)break
        if(typeof page.next_cursor!=='string'||after!==undefined&&page.next_cursor<=after)throw new Error('空间授权分页无效。')
        after=page.next_cursor
      }while(true)
      if(this.closing||this.registration.epoch!==registration.epoch)throw new Error('设备连接已变化，请重新授权。')
      const {id,...input}=body
      return this.send('/agent-workspaces',{...input,enabled:true,version:existing?.version??0,...(existing?{grant_id:existing.grant_id}:{})})
    }
    return this.send('/agent-workspaces', value)
  }
  async stopSession(sid:string) { await Promise.all([...this.contexts.values()].filter(c=>c.run.scope.sessionId===sid).map(c=>this.stop(c))); await this.input.factory.invalidate?.(sid) }
  busyAgents() { return [...new Set([...this.contexts.values()].map(c => c.run.scope.agentId))] }
  /** True while a Hub-managed cloud_loop run is using this local directory for tools. */
  busyWorkspace(workspaceRef:string) { return [...this.contexts.values()].some(c => c.run.scope.workspaceRef===workspaceRef) }
  private environmentInput(context: Context, authorization: Authorization): Parameters<RemoteToolSandboxFactory>[0] {
    return { ...authorization, run: context.run, signal: context.controller.signal, validate: async () => {
      const reg = this.registration, scope = context.run.scope
      if (this.closing || !reg || reg.nodeId !== scope.nodeId || reg.epoch !== scope.nodeEpoch) throw new Error('Device connection changed.')
      const current = await this.input.authorizeRun(context.run)
      if (current.workspace !== authorization.workspace) throw new Error('Workspace authorization changed.')
    } }
  }
  private async validate(context: Context) {
    const s = context.run.scope, reg = this.registration, now = Date.now()
    if(this.store.nativeTasks.blocks(s.agentId,s.workspaceRef))throw new RemoteToolDenied('Native task still owns this agent or workspace.')
    if (this.closing || context.stopped || !reg || s.nodeId !== reg.nodeId || s.nodeEpoch !== reg.epoch || s.organizationId !== this.input.organizationId || s.userId !== this.input.userId || context.leaseUntil <= now || context.leaseUntil > now + 45_000 || context.run.deadlineAt <= now) throw new RemoteToolDenied('Tool connection authority expired.')
    const authorization = await this.input.authorizeRun(JSON.parse(JSON.stringify(context.run)))
    if (this.closing || context.stopped || context.controller.signal.aborted || context.leaseUntil <= Date.now() || context.run.deadlineAt <= Date.now()) throw new RemoteToolDenied('Tool Run stopped during authorization.')
    return authorization
  }
  async accept(deliveries: RemoteToolDelivery[]) {
    if (this.closing) return
    if (!Array.isArray(deliveries) || deliveries.length > 16) throw new Error('Invalid tool deliveries.')
    const incoming = new Set(deliveries.map(d => d.run?.scope?.runId))
    for (const context of this.contexts.values()) if (!incoming.has(context.run.scope.runId)) await this.stop(context)
    for (const value of deliveries) {
      const delivery = JSON.parse(JSON.stringify(value)) as RemoteToolDelivery, run = delivery.run
      if (run?.version !== 1 || typeof run.readOnly !== 'boolean' || run.projectMemory!==undefined&&typeof run.projectMemory!=='boolean' || typeof delivery.stopped !== 'boolean' || !Number.isSafeInteger(delivery.leaseUntil) || !Number.isSafeInteger(run.deadlineAt) || run.deadlineAt > Date.now() + REMOTE_TOOL_GRANT_MAX_TTL_MS) throw new Error('Invalid tool Run descriptor.')
      if(run.permissionMode!==undefined&&(run.readOnly||run.permissionMode!=='auto'&&run.permissionMode!=='full'))throw new Error('Invalid tool Run permission mode.')
      // Use the exact RPC scope parser even when there is no pending operation.
      run.scope = parseRemoteToolCall({ version: 1, id: 'scope-check', scope: run.scope, deadlineAt: run.deadlineAt, operation: { operation: 'read', path: 'scope-check' } }).scope
      let context = this.contexts.get(run.scope.runId)
      if (delivery.stopped) { if (context) await this.stop(context, delivery.completed === true); this.pendingStops.delete(run.scope.runId); continue }
      if (this.retired.has(run.scope.runId)) { this.pendingStops.add(run.scope.runId); continue }
      const boundary=({permissionMode:_mode,...authority}:RemoteToolRun)=>JSON.stringify(authority)
      if (context && boundary(context.run) !== boundary(run)) { await this.stop(context); throw new Error('Tool Run authority cannot change.') }
      if (context) context.run.permissionMode=run.permissionMode
      if (!context) {
        if (this.contexts.size) throw new Error('Only one tool Run is supported per device.')
        context = { run, leaseUntil: delivery.leaseUntil, controller: new AbortController(), stopped: false }
        this.contexts.set(run.scope.runId, context)
      }
      context.leaseUntil = delivery.leaseUntil
      try {
        const authorization = await this.validate(context)
        if (!context.environment && this.input.factory.reuse) {
          const selected = context
          selected.preparing ??= this.input.factory.reuse(this.environmentInput(selected, authorization)).then(environment => {
            if (environment) selected.environment = Promise.resolve(environment)
          })
          await selected.preparing
        }
      } catch { await this.stop(context); continue }
      if (!delivery.call) continue
      const call = parseRemoteToolCall(delivery.call)
      if (JSON.stringify(call.scope) !== JSON.stringify(run.scope) || call.deadlineAt !== run.deadlineAt) throw new Error('Tool delivery scope mismatch.')
      this.store.rememberToolDelivery(call)
      if (delivery.cancel) { await this.daemon.cancel(call); continue }
      if (!this.calls.has(call.id)) {
        const work = this.dispatch(call).finally(() => { this.calls.delete(call.id) })
        this.calls.set(call.id, work)
        void work.catch(() => undefined)
      }
    }
    void this.flush().catch(() => undefined)
  }
  private async dispatch(call: RemoteToolCall) {
    let result
    try { result = await this.daemon.dispatch(call) }
    catch (error) {
      // A storage failure can follow execution. Only explicit pre-execution refusal is definite.
      result = { version: 1 as const, id: call.id, digest: hash(remoteToolCallJson(call)), status: error instanceof RemoteToolDenied ? 'denied' as const : 'uncertain' as const, error: error instanceof Error ? error.message.slice(0, 8192) || 'Tool refused.' : 'Tool outcome is unknown.' }
    }
    this.store.saveToolDeliveryResult(result)
    await this.flush()
  }
  private stop(context: Context, reuse = false): Promise<void> {
    return context.stopping ??= this.stopContext(context, reuse)
  }
  private async stopContext(context: Context, reuse: boolean) {
    this.retired.add(context.run.scope.runId)
    this.pendingStops.add(context.run.scope.runId)
    const retain = reuse && !context.stopped && !this.closing
    context.stopped = true
    if (!retain) context.controller.abort()
    try {
      await context.preparing?.catch(() => undefined)
      if (context.environment) {
        const environment = await context.environment
        if (retain) await environment.release()
        else await environment.close()
      }
    }
    finally { context.controller.abort(); if (this.contexts.get(context.run.scope.runId) === context) this.contexts.delete(context.run.scope.runId) }
  }
  private flush(): Promise<void> {
    return this.reporting ??= this.report().finally(() => { this.reporting = undefined })
  }
  private async report() {
    if (!this.send || this.closing) return
    const send = this.send
    for (const item of this.store.toolDeliveries()) {
      if (!item.result || (this.retry.get(item.call.id)?.at || 0) > Date.now()) continue
      const result = parseRemoteToolResult(item.result)
      try {
        const reply = await send('/tool-calls/' + encodeURIComponent(result.id) + '/result', result)
        if (reply?.id !== result.id || reply.digest !== result.digest || reply.result_digest !== hash(JSON.stringify(result))) throw new Error('Invalid tool result acknowledgement.')
        this.store.ackToolDelivery(result.id); this.retry.delete(result.id)
      } catch {
        const failures = (this.retry.get(result.id)?.failures || 0) + 1
        this.retry.set(result.id, { failures, at: Date.now() + Math.min(30_000, 500 * 2 ** Math.min(6, failures)) })
      }
    }
  }
  close(): Promise<void> { return this.closed ??= (async () => {
    this.closing = true; this.input.resume?.stop(); clearInterval(this.timer)
    const stopped = await Promise.allSettled([...this.contexts.values()].map(c => this.stop(c)))
    await this.input.factory.close?.()
    await this.daemon.close(); await Promise.allSettled([...this.calls.values()]); await this.reporting
    const failure = stopped.find(r => r.status === 'rejected'); if (failure?.status === 'rejected') throw failure.reason
  })() }
}
