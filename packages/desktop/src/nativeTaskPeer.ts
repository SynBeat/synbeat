import type { NativeRemoteTimings, NativeTaskDelta, ApprovalService, ExecutionNodeRegistration, NativeRuntimeConfiguration, NativeRuntimeSelection, NativeRuntimeTask, NativeRuntimeTaskContent, NativeRuntimeTaskView, NativeRuntimeTaskDelivery, NativeRuntimeTaskPoll, RuntimeStreamEvent, SignedNativeRuntimeRunGrant } from '@synbeat/types'
import { LocalRuntimeApprovals } from './localToolApprovals.js'
import { emptyNativeTaskContent, presentNativeTaskEvent } from './nativeTaskContent.js'
import { NATIVE_LEASE_CLOCK_SKEW_MS, nativeLeaseDeadline, nativeLeaseRemaining, type NativeLeaseDeadline, nativeRuntimeGrantBoundary, nativeRuntimeRequestDigest, verifyNativeRuntimeRunGrant } from '@synbeat/security'
import { NativeTaskReceipts, type NativeTaskOutcome } from './nativeTaskReceipts.js'

// A published configuration expires in 45s. Leave room for delivery, and
// refresh live work from the actual publication time, never a cache hit.
const PUBLICATION_REUSE_MS=30_000

type NativeInspection=Awaited<ReturnType<import('./nativeHistory.js').NativeHistoryReader['inspect']>>
export type CodexReconnect={id:string;previous:string;commit():boolean}
export interface NativeTaskHostRun {
  runId: string
  result: Promise<unknown>
  renew(grant: SignedNativeRuntimeRunGrant, pollStarted?: number): void
  cancel(): Promise<void>
}
/** Trusted main-process adapter. The launcher enforces lease expiry, keeps native credentials
 * on the host, and acquires the shared directory lease under the disclosed native policy. */
export interface NativeTaskHost {
  /** Rechecks local installation, consent and platform support; never uses renderer configuration. */
  warm?(selection: NativeRuntimeSelection,verifiedHarness?:'codex'|'claude-code'): Promise<void|{harness:'codex'|'claude-code';configuration:NativeRuntimeConfiguration}>
  prepare?(selection: NativeRuntimeSelection, signal: AbortSignal, verifiedHarness?:'codex'|'claude-code'): Promise<NativeRuntimeConfiguration>
  start(input: { grant: SignedNativeRuntimeRunGrant; pollStarted?: number; query: string; approvals: ApprovalService; remoteSubmitted?():boolean; onReadOnlyFallback?(): void; emit(event: RuntimeStreamEvent): void }): NativeTaskHostRun
  /** Read the durable host journal after result settles; result text cannot prove success. */
  releaseReviewed?(runId: string): void
  setForeground?(foreground:boolean):void
  holdsCodexWriter?(id:string):boolean
  // The caller supplies the main process's verified inspection, never a renderer ID.
  transcriptId?(selection:NativeRuntimeSelection,harness:'codex'|'claude-code',native:NativeInspection):string|undefined
  reconnectCandidate?(selection:NativeRuntimeSelection,native:NativeInspection,known:readonly number[]):CodexReconnect|undefined
  knownSessionIds?(ids:string[]):Set<string>
  handoff?(selection:NativeRuntimeSelection,harness:'codex'|'claude-code',signal:AbortSignal):Promise<{id:string;legacy?:boolean}|{blocked:true}|undefined>
  outcome(runId: string): NativeTaskOutcome | undefined
  /** Whether the process tree of a run was never confirmed stopped. Absent means it is
   * not known, which holds the same way for anything that decides what may run next. */
  quarantined?(runId: string): boolean
  /** Recover interrupted attempts conservatively; unknown work keeps its review lock. */
  recoverStopped(): Promise<void>
  /** Close owned transports under the platform's disclosed stop policy. Detached Unix
   * background processes are outside the native connection's cleanup guarantee. */
  close(): Promise<void>
}
export type NativeTaskHostFactory = (registration: ExecutionNodeRegistration, signal: AbortSignal) => Promise<NativeTaskHost>
// A batch that is not a batch is ignored before accept() sees it, so a
// malformed reply never stops the tasks that are running. Nothing waits for a
// lease: the Hub's clock starts it, see NATIVE_LEASE_CLOCK_SKEW_MS.
export function checkNativeBatch(items: NativeRuntimeTaskDelivery[]) {
  if (!Array.isArray(items) || items.length > 80) throw Error('Invalid native batch')
}
export interface NativeTaskPeer {
  /** Available only after the registered owner's native journal is ready. */
  readonly nodeId?:string
  connected(registration: ExecutionNodeRegistration, send: (suffix: string, body: unknown) => Promise<unknown>): Promise<void>
  remote?(command:import('@synbeat/types').NativeRemoteCommand):Promise<import('@synbeat/types').NativeRemoteReply>
  watch?(id:string,notify:()=>void):()=>void
  pollInput(): NativeRuntimeTaskPoll | undefined
  accept(deliveries: NativeRuntimeTaskDelivery[], busyAgents?: string[],preparedSubmit?:boolean,pollStarted?:number): void
  busyAgents(): string[]
  blocks(agentId: string, workspaceRef: string): boolean
  close(): Promise<void>
}
type Presentation = {
  toolsRevision:number
  cursor:number
  cursors:Map<number,{outputLength:number;reasoningLength:number;toolsRevision:number}>
  content: NativeRuntimeTaskContent; approvals: LocalRuntimeApprovals; dirty: boolean; sealed: boolean }
type Active = { task: NativeRuntimeTask; grant: SignedNativeRuntimeRunGrant; deadline: NativeLeaseDeadline; run: NativeTaskHostRun; done: Promise<void>; stopping: boolean; uncertain: boolean; settled: boolean; presentation: Presentation }
const states = ['queued','running','cancelling','completed','failed','cancelled','unknown']
const terminal = (state: string) => ['completed','failed','cancelled','unknown'].includes(state)
export type NativeDiagnosticFields = Record<string, string | number | boolean | null | undefined>
/** This module's own rejection texts are categorical. An operating-system error is named
 * by its code: its message carries file paths, which have no place in the device log. */
const failure = (error: unknown) => {
  const cause = error as { code?: unknown; message?: unknown } | null
  return typeof cause?.code === 'string' ? cause.code.slice(0, 40) : typeof cause?.message === 'string' ? cause.message.slice(0, 120) : typeof error
}
const taskKeys = ['id','agentId','sessionId','connectionId','nodeId','workspaceRef','state','createdAt','endedAt','requiresReview']
function task(value: NativeRuntimeTask): void {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== taskKeys.length + Number(value.reviewedAt !== undefined) || Object.keys(value).some(key => !taskKeys.includes(key) && key !== 'reviewedAt')
    || value.reviewedAt !== undefined && (typeof value.reviewedAt !== 'string' || value.reviewedAt.length > 64 || !Number.isFinite(Date.parse(value.reviewedAt)) || value.state !== 'cancelled')
    || ['id','agentId','sessionId','connectionId','nodeId','workspaceRef','createdAt'].some(key => typeof value[key as keyof NativeRuntimeTask] !== 'string' || !String(value[key as keyof NativeRuntimeTask]).length || String(value[key as keyof NativeRuntimeTask]).length > 256)
    || !states.includes(value.state) || value.requiresReview !== (value.state === 'unknown') || !(value.endedAt === null || typeof value.endedAt === 'string' && value.endedAt.length <= 64)) throw new Error('Invalid native task metadata.')
}
function sameTask(a: NativeRuntimeTask, b: NativeRuntimeTask) {
  return ['id','agentId','sessionId','connectionId','nodeId','workspaceRef','createdAt'].every(key => a[key as keyof NativeRuntimeTask] === b[key as keyof NativeRuntimeTask])
}

/** One authenticated desktop login. No managed executor or renderer-selected launcher. */
export class DesktopNativeTaskPeer implements NativeTaskPeer {
  private registration?: ExecutionNodeRegistration
  private host?: NativeTaskHost
  private send?: (suffix: string, body: unknown) => Promise<unknown>
  private readonly abort = new AbortController()
  private readonly active = new Map<string, Active>()
  private readonly retry = new Map<string, { at: number; failures: number }>()
  private timer?: ReturnType<typeof setInterval>
  private reporting?: Promise<void>
  private connecting?: Promise<void>
  private closed?: Promise<void>
  private closing = false
  private ready = false
  private readonly publications = new Map<string,{fingerprint:string;at:number;harness:'codex'|'claude-code';done:Promise<void>;confirmed:boolean;hint:boolean}>()
  private readonly preparing = new Set<string>()
  private readonly preparations = new Map<string, { selection: NativeRuntimeSelection; refreshed: number; prepared: number; retryAt?: number }>()
  private readonly renewalFailures = new Map<string, number>()
  private refreshing = false
  private canReport = false
  private canSubmitPrepared=false
  constructor(private readonly receipts: NativeTaskReceipts, private readonly input: {
    organizationId: string; publicUserId: string; openHost: NativeTaskHostFactory
    remote?(command:import('@synbeat/types').NativeRemoteCommand,signal:AbortSignal):Promise<import('@synbeat/types').NativeRemoteReply>
    allowStart?(task:NativeRuntimeTask,query:string):boolean
    permissionMode?(agentId:string,sessionId:string):'request'|'full'
    busyAgents?(): string[]
    changed?(agent:string,session:string,working?:boolean):void
    emit?(task: NativeRuntimeTask, event: RuntimeStreamEvent): void
    /** Categorical lifecycle facts for the device log: why the peer stopped serving,
     * how each task ended, when a renewal is retried. Never prompt or model text. */
    onDiagnostic?(event: string, fields?: NativeDiagnosticFields): void
    /** The Hub reads `stopped` in a report and then holds a stopped result to its own
     * conversation. Without it the Hub holds the whole folder, whatever this device says. */
    reviewScope?: boolean
    now?(): number
    controlTimeoutMs?: number
  }) {
    if (!Number.isSafeInteger(input.controlTimeoutMs ?? 10_000) || (input.controlTimeoutMs ?? 10_000) < 1 || (input.controlTimeoutMs ?? 10_000) > 10_000) throw new Error('Invalid native peer deadline.')
  }
  private now() { return this.input.now?.() ?? Date.now() }
  private live(active: Active) { return nativeLeaseRemaining(active.deadline, this.now()) > 0 }
  /** A diagnostic sink is best effort. A failing sink must never decide a task. */
  private diagnose(event: string, fields?: NativeDiagnosticFields) { try { this.input.onDiagnostic?.(event, fields) } catch { /* Diagnostics only. */ } }
  private async bounded<T>(operation: Promise<T>, defaultMs = 10_000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try { return await Promise.race([operation, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Native device operation timed out.')), this.input.controlTimeoutMs ?? defaultMs) })]) }
    finally { clearTimeout(timer) }
  }
  connected(registration: ExecutionNodeRegistration, send: (suffix: string, body: unknown) => Promise<unknown>): Promise<void> {
    if (this.registration || this.closing) return Promise.reject(new Error('Native device login cannot be reused.'))
    this.registration = structuredClone(registration)
    this.send = send
    return this.connecting = this.connect()
  }
  private async connect() {
    const registration = this.registration!, identity = registration.nativeIdentity
    // Older Hubs can still use managed execution, but cannot supply native owner authority.
    if (!identity) return
    if (registration.version !== 2 || !registration.nodeId || !registration.epoch || !registration.publicKey || identity.organizationId !== this.input.organizationId || identity.publicUserId !== this.input.publicUserId || !Number.isSafeInteger(identity.ownerUserId) || identity.ownerUserId < 1) throw new Error('Native device registration identity mismatch.')
    try {
      const opening = this.input.openHost(structuredClone(registration), this.abort.signal).then(async host => {
        if (this.abort.signal.aborted) { await host.close(); throw new Error('Native device login ended.') }
        this.host = host
        return host
      })
      const host = await this.bounded(opening)
      await this.bounded(host.recoverStopped())
      if (this.closing || this.abort.signal.aborted) throw new Error('Native device login ended.')
      this.receipts.recoverStopped(identity.organizationId, identity.ownerUserId)
      this.ready = true; this.canReport = true
      this.timer = setInterval(() => {
        for (const active of this.active.values()) if (!this.live(active)) { active.uncertain = true; this.stop(active) }
        for (const active of this.active.values()) {
          try { this.savePresentation(active) } catch { active.uncertain = true; this.stop(active) }
        }
        void this.flush().catch(() => undefined)
        void this.refreshConfigurations()
      }, 1200)
      this.timer.unref?.()
      void this.flush().catch(() => undefined)
    } catch (error) {
      this.diagnose('native-peer-connect-failed', { reason: failure(error) })
      this.abort.abort(); await this.bounded(this.host?.close() ?? Promise.resolve()).catch(() => undefined); throw error
    }
  }
  private readonly watchers=new Map<string,Set<()=>void>>()
  watch(id:string,notify:()=>void){
    const listeners=this.watchers.get(id)??new Set<()=>void>()
    this.watchers.set(id,listeners)
    listeners.add(notify)
    return ()=>{listeners.delete(notify);if(!listeners.size)this.watchers.delete(id)}
  }
  private notifyWatchers(id:string){this.watchers.get(id)?.forEach(fn=>fn())}
  // Delivery can beat the submit response. Only a successful remote POST
  // identifies a remote run. Reading a local task from a phone is insufficient.
  private readonly remoteRuns=new Set<string>()
  async remote(command:import('@synbeat/types').NativeRemoteCommand){
    if(!this.ready||this.closing||!this.input.remote)return {status:503,body:{detail:'电脑暂时无法接收远程请求。'}}
    const signal=AbortSignal.any([this.abort.signal,AbortSignal.timeout(['warm','submit','projects','codexFork','history'].includes(command.action.kind)?65000:14000)])
    const reply=await this.input.remote(command,signal)
    if(command.action.kind==='submit'&&reply.status===201){
      const task=reply.body as Partial<NativeRuntimeTask>|undefined
      if(task?.id&&task.agentId===command.agentId&&task.sessionId===command.sessionId&&
         task.nodeId===this.nodeId&&task.connectionId===command.connectionId){
        if(this.remoteRuns.size>=64)this.remoteRuns.delete(this.remoteRuns.values().next().value!)
        this.remoteRuns.add(task.id)
      }
    }
    return reply
  }
  pollInput(): NativeRuntimeTaskPoll | undefined { return this.ready && !this.closing ? { version: 1, active: [...this.active.keys()] } : undefined }
  // One peer belongs to exactly one registration epoch. The cache skips
  // redundant restore RPCs only. It never authorizes an execution.
  private readonly projectGrants=new Map<string,string>()
  projectReady(agent:string,connection:string,revision:number,project:string,grant:string){
    return !!this.nodeId&&this.projectGrants.get(JSON.stringify([agent,connection,revision,project]))===grant
  }
  async authorizeProject(input:{agentId:string;connectionId:string;bindingRevision:number;projectId:string;restore:boolean}){
    if(!this.nodeId||!this.send)throw Error('Device is offline')
    const result=await this.bounded(this.send('/native-projects',input)) as {id:string;workspaceRef:string;nodeId:string;agentId:string}
    if(!result||typeof result.id!=='string'||!/^[a-f0-9-]{36}$/i.test(result.id)||result.nodeId!==this.nodeId||
        result.agentId!==input.agentId||result.workspaceRef!=='native-project:'+input.connectionId+':'+input.projectId)throw Error('Project authorization changed')
    if(this.projectGrants.size>=256)this.projectGrants.clear()
    this.projectGrants.set(JSON.stringify([input.agentId,input.connectionId,input.bindingRevision,input.projectId]),result.id)
    return result.id
  }
  async handoff(selection:NativeRuntimeSelection,harness:'codex'|'claude-code',signal:AbortSignal){
    if(!this.nodeId||!this.host?.handoff)return
    return this.host.handoff(selection,harness,signal)
  }
  holdsCodexWriter(id:string){return this.host?.holdsCodexWriter?.(id)===true}
  transcriptId(selection:NativeRuntimeSelection,harness:'codex'|'claude-code',native:NativeInspection){
    if(this.nodeId)return this.host?.transcriptId?.(selection,harness,native)
  }
  reconnectCandidate(selection:NativeRuntimeSelection,native:NativeInspection,known:readonly number[]){
    if(this.nodeId)return this.host?.reconnectCandidate?.(selection,native,known)
  }
  setForeground(foreground:boolean){this.host?.setForeground?.(foreground)}
  knownSessionIds(ids:string[]){return this.host?.knownSessionIds?.(ids)??new Set<string>()}
  get ownerUserId(){return this.nodeId?this.registration?.nativeIdentity?.ownerUserId:undefined}
  get nodeId() { return this.ready && !this.closing ? this.registration?.nodeId : undefined }
  private selectionKey(s:NativeRuntimeSelection){
    return JSON.stringify([s.agentId,s.sessionId,s.connectionId,s.bindingRevision,s.workspaceGrantId])
  }
  // A confirmed publication is a hint only. The Hub validates the exact target
  // on submit, then signs the task. Local credentials and permissions are rechecked.
  recentHarness(s:NativeRuntimeSelection){
    const item=this.publications.get(this.selectionKey(s))
    const age=item?this.now()-item.at:Infinity
    return this.ready&&!this.closing&&item?.confirmed&&age>=0&&age<PUBLICATION_REUSE_MS?item.harness:undefined
  }
  private async publish(selection:NativeRuntimeSelection,configuration:NativeRuntimeConfiguration,harness:'codex'|'claude-code',renew=false,hint=false){
    const key=this.selectionKey(selection),fingerprint=JSON.stringify([harness,configuration])
    const old=this.publications.get(key)
    if(old&&old.fingerprint===fingerprint&&(!old.confirmed||!renew&&this.recentHarness(selection)))return old.done
    const done=(async()=>{
      if(old&&!old.confirmed)await old.done.catch(()=>{})
      this.abort.signal.throwIfAborted()
      await this.bounded(this.send!('/native-configurations',{version:1,...selection,configuration}))
      this.abort.signal.throwIfAborted()
    })()
    const item={fingerprint,harness,at:this.now(),done,confirmed:false,hint}
    this.publications.set(key,item)
    try{
      await done
      item.confirmed=true
      for(const [id,row] of this.publications){
        if(row.confirmed&&(this.publications.size>32||this.now()-row.at>=PUBLICATION_REUSE_MS))this.publications.delete(id)
      }
    }catch(error){
      if(this.publications.get(key)===item)this.publications.delete(key)
      throw error
    }
  }
  async warm(selection: NativeRuntimeSelection,publish=false,verifiedHarness?:'codex'|'claude-code') {
    if(!this.ready||this.closing||!this.host?.warm||this.workingAgents().includes(selection.agentId))return
    const start=this.now()
    const result=await this.bounded(this.host.warm(selection,verifiedHarness),45000)
    if(!publish||!result||this.closing||this.preparing.has(selection.agentId)||this.workingAgents().includes(selection.agentId))return
    // The authenticated relay already verified the binding. A capable Hub can
    // publish the freshly checked configuration in the submission transaction.
    // A speculative write here can delay a fast send and race a grant change.
    // Local callers still need the confirmed binding, as do older Hubs.
    if(verifiedHarness&&this.canSubmitPrepared)return
    const prior=this.publications.get(this.selectionKey(selection))
    const preparation=this.preparations.get(JSON.stringify([selection.agentId,selection.sessionId]))
    if(prior&&prior.at>=start||preparation&&preparation.prepared>=start)return
    await this.publish(selection,result.configuration,result.harness,false,true)
  }
  async prepare(selection: NativeRuntimeSelection, verifiedHarness?:'codex'|'claude-code',timing?:NativeRemoteTimings,renew=false) {
    if (!this.ready || this.closing || !this.host?.prepare || !this.send) throw new Error('此设备尚无通过验收的原生启动器。')
    const copy = structuredClone(selection)
    let submit:((request_id:string,message:string)=>Promise<NativeRuntimeTask>)|undefined
    this.preparing.add(copy.agentId)
    try{
      const start=performance.now()
      const configuration=await this.bounded(this.host.prepare(copy,this.abort.signal,verifiedHarness),45000)
      this.abort.signal.throwIfAborted()
      const prepared=performance.now()
      if(timing)timing.prepareMs=Math.round(prepared-start)
      // Cold path on capable Hubs only. Keep existing publications and
      // renewals separate. Never fall back to another POST on an ambiguous error.
      const key=this.selectionKey(copy)
      const pending=this.publications.get(key)
      // Serialize configuration writes, but never treat a failed speculative
      // write as the outcome of the real submission. No task has been POSTed.
      if(pending?.hint&&!pending.confirmed){
        await pending.done.catch(()=>{})
        this.abort.signal.throwIfAborted()
      }
      const prior=this.publications.get(key)
      if(!renew&&this.canSubmitPrepared&&(!prior||prior.confirmed&&!this.recentHarness(copy))){
        this.publications.delete(this.selectionKey(copy))
        submit=async(request_id,message)=>{
          this.abort.signal.throwIfAborted()
          return await this.bounded(this.send!('/native-tasks/submit',{version:1,...copy,configuration,request_id,message}),15_000) as NativeRuntimeTask
        }
      }else await this.publish(copy,configuration,verifiedHarness??'codex',renew)
      if(timing)timing.publishMs=Math.round(performance.now()-prepared)
    }finally{this.preparing.delete(copy.agentId)}
    const key = JSON.stringify([copy.agentId, copy.sessionId])
    if (!this.preparations.has(key) && this.preparations.size >= 32) {
      const idle = [...this.preparations].find(([, item]) => ![...this.active.values()].some(active => active.task.agentId === item.selection.agentId && active.task.sessionId === item.selection.sessionId))
      if (idle) this.preparations.delete(idle[0])
      else throw new Error('本机原生任务过多，请稍后重试。')
    }
    const published=this.publications.get(this.selectionKey(copy))
    this.preparations.set(key, { selection: copy, refreshed: published?.at??this.now(), prepared:this.now() })
    return submit
  }
  private async refreshConfigurations() {
    if (this.refreshing || !this.ready || this.closing) return
    this.refreshing = true
    try {
      for (const [key, item] of this.preparations) {
        if (item.retryAt !== undefined ? this.now() < item.retryAt : this.now() - item.refreshed < 15_000) continue
        // The Hub rechecks the short-lived prepared configuration on every
        // renewal. Refresh active entries before expiry even with a healthy lease.
        // Idle selections expire after their initial claim window.
        const activeTask=[...this.active.values()].find(active=>active.task.agentId===item.selection.agentId&&active.task.sessionId===item.selection.sessionId)
        if (!activeTask) {
          // A late warm hit may still be waiting for its first signed delivery.
          if(this.now()-item.prepared>=15_000){this.preparations.delete(key);this.renewalFailures.delete(key)}
          continue
        }
        try {
          await this.prepare(item.selection,activeTask.grant.payload.harness,undefined,true)
          item.retryAt = undefined; this.renewalFailures.delete(key)
        } catch (error) {
          // Publishing the configuration is liveness, not authority. A request the Hub
          // never answered ends nothing by itself: the signed lease bounds the run, and
          // the host's own checks decide whether authority still holds. Ask again.
          const failures = (this.renewalFailures.get(key) ?? 0) + 1, retryMs = Math.min(15_000, 1000 * 2 ** Math.min(failures - 1, 4))
          this.renewalFailures.set(key, failures)
          item.retryAt = this.now() + retryMs
          this.diagnose('native-renewal-retrying', { agentId: item.selection.agentId, failures, retryMs, reason: failure(error) })
        }
      }
    } finally { this.refreshing = false }
  }
  // Unreviewed tasks can block execution without being in progress.
  workingAgents() {
    return [...new Set([...this.active.values()].map(run=>run.task.agentId))]
  }
  busyAgents() { return this.receipts.busyAgents() }
  blocks(agentId: string, workspaceRef: string, sessionId?: string) { return this.receipts.blocks(agentId, workspaceRef, sessionId) }
  private verify(grant: SignedNativeRuntimeRunGrant, metadata: NativeRuntimeTask) {
    const registration = this.registration!, identity = registration.nativeIdentity!
    const now=this.now()
    const issuedAt=grant?.payload?.issuedAt
    // Tolerance is for admission only. Each accepted lease gets a fixed deadline.
    if (!verifyNativeRuntimeRunGrant(grant, registration.publicKey, now, NATIVE_LEASE_CLOCK_SKEW_MS)) {
      const ahead=Date.parse(issuedAt)-now
      if(Number.isFinite(ahead)&&ahead>0)this.diagnose('native-lease-not-yet-valid',{aheadMs:ahead})
      throw new Error('Invalid native task lease.')
    }
    const g = grant.payload
    if (g.organizationId !== identity.organizationId || g.ownerUserId !== identity.ownerUserId || g.nodeId !== registration.nodeId || g.nodeEpoch !== registration.epoch
      || g.runId !== metadata.id || g.agentId !== metadata.agentId || g.systemSessionId !== metadata.sessionId || g.connectionId !== metadata.connectionId || g.nodeId !== metadata.nodeId || g.workspaceRef !== metadata.workspaceRef) throw new Error('Native task scope mismatch.')
    const old = this.receipts.get(g.runId)
    if (old && old.boundary !== nativeRuntimeGrantBoundary(g)) throw new Error('Native task boundary changed.')
  }
  accept(deliveries: NativeRuntimeTaskDelivery[], busyAgents: string[] = [],preparedSubmit=false,pollStarted=performance.now()) {
    if (!this.ready || this.closing) return
    this.canSubmitPrepared=preparedSubmit
    try {
      if (!Array.isArray(deliveries) || deliveries.length > 80) throw new Error('Invalid native deliveries.')
      const batch = structuredClone(deliveries), incoming = new Map<string, NativeRuntimeTaskDelivery>()
      // Validate the whole batch before any task can acquire a receipt or start a process.
      for (const item of batch) {
        if (!item || typeof item !== 'object' || Object.keys(item).some(key => !['task','start','renewal'].includes(key))) throw new Error('Invalid native delivery.')
        task(item.task)
        if (incoming.has(item.task.id) || item.task.nodeId !== this.registration!.nodeId || item.start && item.renewal) throw new Error('Ambiguous native delivery.')
        incoming.set(item.task.id, item)
        const old = this.receipts.get(item.task.id)
        if (old && !sameTask(item.task, JSON.parse(old.task_json) as NativeRuntimeTask)) throw new Error('Native task metadata changed.')
        if (item.start) {
          if (Object.keys(item.start).length !== 2 || item.task.state !== 'running' || typeof item.start.query !== 'string' || !item.start.query.trim() || item.start.query.length > 256_000) throw new Error('Invalid native start.')
          this.verify(item.start.grant, item.task)
          if (nativeRuntimeRequestDigest(item.start.query) !== item.start.grant.payload.requestDigest) throw new Error('Native request digest mismatch.')
        }
        if (item.renewal) { if (item.task.state !== 'running') throw new Error('Invalid native renewal.'); this.verify(item.renewal, item.task) }
      }
      for (const active of this.active.values()) {
        const item = incoming.get(active.task.id)
        if (!this.live(active) || !item || terminal(item.task.state)) { active.uncertain = true; this.stop(active); continue }
        if (item.task.state === 'cancelling') { this.stop(active); continue }
        if (item.task.state !== 'running') throw new Error('Native task regressed.')
        if (item.renewal && !active.stopping) {
          const previous = active.grant.payload, next = item.renewal.payload
          if (next.issuedAt > previous.issuedAt && next.expiresAt > previous.expiresAt) {
            const deadline = nativeLeaseDeadline(next, this.now(), pollStarted)
            active.run.renew(item.renewal, pollStarted)
            active.grant = item.renewal
            active.deadline = deadline
          }
          else if (next.issuedAt > previous.issuedAt || next.expiresAt > previous.expiresAt) throw new Error('Native lease cannot shrink.')
        }
      }
      for (const item of batch) {
        if (item.task.state === 'unknown' && this.receipts.get(item.task.id)) this.receipts.requireReview(item.task.id)
        if (!this.ready || !item.start || this.active.has(item.task.id)) continue
        const deadline = nativeLeaseDeadline(item.start.grant.payload, this.now(), pollStarted)
        const denied=this.input.allowStart?.(item.task,item.start.query)===false
        const claimed = this.receipts.claim(item.start.grant.payload, item.task, denied || this.active.size >= 16 || [...busyAgents, ...(this.input.busyAgents?.() ?? [])].includes(item.task.agentId))
        if (!claimed.fresh || claimed.receipt.state !== 'claimed') continue
        let notify:ReturnType<typeof setTimeout>|undefined
        const changed=()=>{
          if(this.closing||notify)return
          notify=setTimeout(()=>{
            notify=undefined
            this.notifyWatchers(item.task.id)
            if(!this.closing)this.input.changed?.(item.task.agentId,item.task.sessionId)
          },80)
          notify.unref()
        }
        const presentation: Presentation = { cursor:0, cursors:new Map(), toolsRevision:0, content: {...emptyNativeTaskContent(),startedAt:this.now()}, approvals: new LocalRuntimeApprovals(item.task.sessionId,item.start.grant.payload.harness === 'claude-code' ? ()=>'request' : ()=>this.input.permissionMode?.(item.task.agentId,item.task.sessionId)??'request',changed), dirty: false, sealed: false }
        try {
          const run = this.host!.start({ ...item.start, pollStarted, approvals: presentation.approvals,
            remoteSubmitted:()=>this.remoteRuns.has(item.task.id), onReadOnlyFallback: () => {
            if (presentation.sealed) return
            presentation.content.codexReadOnly = true
            presentation.dirty = true
            changed()
          }, emit: event => {
            if (presentation.sealed || event.runId !== item.task.id) return
            // A final answer may replace streamed commentary. Never append across a rewrite.
            if(event.type==='run.completed')presentation.cursors.clear()
            presentNativeTaskEvent(presentation.content, event); presentation.dirty = true
            if(event.type!=='text_delta'&&event.type!=='reasoning_delta')presentation.toolsRevision++
            changed()
            if (!this.closing) this.input.emit?.(structuredClone(item.task), event)
          } })
          const active: Active = { task: item.task, grant: item.start.grant, deadline, run, done: Promise.resolve(), stopping: false, uncertain: false, settled: false, presentation }
          this.active.set(item.task.id, active)
          this.diagnose('native-task-claimed', { runId: item.task.id, harness: item.start.grant.payload.harness })
          this.input.changed?.(item.task.agentId,item.task.sessionId,true)
          active.done = Promise.resolve(run.result).then(() => this.finish(active), () => this.finish(active))
            .catch(error => { this.ready = false; this.diagnose('native-peer-outcome-failed', { runId: item.task.id, reason: failure(error) }) })
          if (run.runId !== item.task.id) { active.uncertain = true; this.stop(active) }
        } catch (error) {
          // The device stops serving native work until it is signed in again. Say why.
          presentation.sealed = true; presentation.approvals.revoke()
          this.receipts.finish(item.task.id, 'unknown')
          this.ready = false; this.abort.abort()
          this.diagnose('native-peer-start-failed', { runId: item.task.id, reason: failure(error) })
          for (const active of this.active.values()) { active.uncertain = true; this.stop(active) }
          void this.bounded(this.host!.close()).catch(() => undefined)
        }
      }
      void this.flush().catch(() => undefined)
    } catch (error) {
      for (const active of this.active.values()) { active.uncertain = true; this.stop(active) }
      this.diagnose('native-peer-delivery-rejected', { reason: failure(error) })
      throw error
    }
  }
  private stop(active: Active) {
    if (active.stopping || active.settled) return
    active.stopping = true
    active.presentation.approvals.revoke()
    this.notifyWatchers(active.task.id)
    void this.bounded(Promise.resolve().then(() => active.run.cancel())).catch(() => { active.uncertain = true })
  }
  private finish(active: Active) {
    if (active.settled) return
    active.presentation.sealed = true; active.presentation.approvals.revoke()
    active.presentation.content.endedAt=this.now()
    let outcome: NativeTaskOutcome = 'unknown'
    try {
      const recorded = this.host!.outcome(active.task.id)
      if (!active.uncertain && recorded && terminal(recorded)) outcome = recorded
    } catch { /* No durable host outcome. */ }
    if (outcome === 'unknown') active.presentation.content.reviewAfter=Date.parse(active.grant.payload.expiresAt)
    active.presentation.dirty=true
    this.savePresentation(active)
    // Whether the process tree was confirmed stopped decides what this result holds:
    // the agent and the folder while it was not, only this chat once it was.
    const unconfirmedStop = this.host!.quarantined?.(active.task.id) ?? true
    this.receipts.finish(active.task.id, outcome, unconfirmedStop)
    this.diagnose('native-task-finished', { runId: active.task.id, outcome, uncertain: active.uncertain, unconfirmedStop })
    active.settled = true
    this.active.delete(active.task.id)
    this.remoteRuns.delete(active.task.id)
    this.notifyWatchers(active.task.id)
    if(!this.closing)this.input.changed?.(active.task.agentId,active.task.sessionId,this.workingAgents().includes(active.task.agentId))
    if (!this.closing) void this.flush().catch(() => undefined)
  }
  private savePresentation(active: Active) {
    if (!active.presentation.dirty) return
    this.receipts.saveContent(active.task.id, active.presentation.content)
    active.presentation.dirty = false
  }
  async delta(agentId:string,sessionId:string,id:string,cursor:number):Promise<NativeTaskDelta|undefined>{
    const active=this.active.get(id)
    if(!active||active.task.agentId!==agentId||active.task.sessionId!==sessionId)return
    const p=active.presentation
    const approvals=await p.approvals.getPendingRequests(sessionId)
    if(this.closing||p.sealed||this.active.get(id)!==active)return
    const {outputText:output,reasoningSummary:reasoning,tools,...status}=p.content
    // Desktop and phone follow independently. Keep bounded offsets, never copies of the transcript.
    const last=p.cursors.get(cursor)
    const next=++p.cursor
    p.cursors.set(next,{outputLength:output.length,reasoningLength:reasoning.length,toolsRevision:p.toolsRevision})
    p.cursors.delete(next-64)
    const controllable=!active.stopping&&this.live(active)
    return {id,cursor:next,append:!!last,status:structuredClone(status),output:last?output.slice(last.outputLength):output,
      reasoning:last?reasoning.slice(last.reasoningLength):reasoning,
      ...(last?.toolsRevision===p.toolsRevision?{}:{tools:structuredClone(tools)}),
      state:active.stopping?'cancelling':'running',controllable,approvals:controllable?structuredClone(approvals):[]}
  }
  async views(agentId: string, sessionId: string,only?:string): Promise<NativeRuntimeTaskView[]> {
    const views = this.receipts.views(agentId, sessionId,undefined,only)
    for (const view of views) {
      const active = this.active.get(view.task.id)
      if (!active) continue
      view.content = structuredClone(active.presentation.content)
      if (active.stopping) view.task.state = 'cancelling'
      if (!this.closing && !active.stopping && !active.settled && this.live(active)) {
        const approvals = await active.presentation.approvals.getPendingRequests(sessionId)
        if (this.closing || active.stopping || active.settled || !this.live(active)) continue
        view.controllable = true
        view.approvals = structuredClone(approvals)
      }
    }
    return views
  }
  private current(agentId: string, sessionId: string, id: string) {
    const active = this.active.get(id)
    if (this.closing || !active || active.settled || active.task.agentId !== agentId || active.task.sessionId !== sessionId) throw new Error('Native task is no longer active.')
    return active
  }
  async decide(agentId: string, sessionId: string, id: string, requestId: string, digest: string, decision: 'approved' | 'rejected') {
    const active = this.current(agentId, sessionId, id)
    const requests = await active.presentation.approvals.getPendingRequests(sessionId)
    // Recheck after the async read: cancellation, completion or lease expiry invalidates the UI decision.
    this.current(agentId, sessionId, id)
    if (active.stopping || !this.live(active) || !requests.some(request => request.id === requestId)
      || !active.presentation.approvals.decide(requestId, digest, decision)) throw new Error('Native approval is stale.')
    this.notifyWatchers(id)
  }
  cancel(agentId: string, sessionId: string, id: string) { this.stop(this.current(agentId, sessionId, id)) }
  releaseReviewed(id: string) {
    this.assertReviewable(id)
    this.host?.releaseReviewed?.(id)
  }
  assertReviewable(id: string) {
    if (this.active.has(id)) throw new Error('Native process has not stopped.')
  }
  flush(): Promise<void> {
    if (this.reporting) return this.reporting
    return this.reporting = this.upload().finally(() => { this.reporting = undefined })
  }
  private async upload() {
    const registration = this.registration, identity = registration?.nativeIdentity
    if (!this.canReport || this.closing || !identity || !this.send) return
    for (const receipt of this.receipts.pending(identity.organizationId, identity.ownerUserId, registration!.nodeId, registration!.epoch)) {
      if (this.closing) break
      if ((this.retry.get(receipt.id)?.at ?? 0) > this.now()) continue
      try {
        // A Hub that understands it holds a result whose process has stopped to its own
        // conversation, whatever it later decides about the outcome. Older Hubs refuse
        // unknown fields, so they are told only what they always were.
        const stopped = this.input.reviewScope === true && !receipt.quarantine
        const response = await this.bounded(this.send('/native-tasks/' + encodeURIComponent(receipt.id) + '/report', { version: 1, outcome: receipt.state, ...(stopped ? { stopped: true } : {}) })) as NativeRuntimeTask
        if (this.closing) return
        task(response)
        if (!sameTask(response, JSON.parse(receipt.task_json) as NativeRuntimeTask) || !terminal(response.state) || response.requiresReview !== (response.state === 'unknown')) throw new Error('Invalid native report response.')
        this.receipts.acknowledge(receipt.id, response.state)
        this.retry.delete(receipt.id)
      } catch {
        const failures = (this.retry.get(receipt.id)?.failures ?? 0) + 1
        this.retry.set(receipt.id, { failures, at: this.now() + Math.min(30_000, 1000 * 2 ** Math.min(failures - 1, 5)) })
      }
    }
  }
  close(): Promise<void> { return this.closed ??= this.shutdown() }
  private async shutdown() {
    this.closing = true; this.ready = false; this.abort.abort(); clearInterval(this.timer)
    this.remoteRuns.clear()
    await this.bounded(this.connecting ?? Promise.resolve()).catch(() => undefined)
    for (const active of this.active.values()) this.stop(active)
    let failed = false
    try { await this.bounded(this.host?.close() ?? Promise.resolve()) } catch { failed = true }
    try { await this.bounded(Promise.all([...this.active.values()].map(active => active.done))) } catch { failed = true }
    for (const active of this.active.values()) { active.uncertain = true; this.finish(active); failed = true }
    if (failed) throw new Error('Native processes did not confirm shutdown; affected tasks require review.')
  }
}
