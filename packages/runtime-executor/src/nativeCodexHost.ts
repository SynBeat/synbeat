import type { NativeHistoryLink } from '@synbeat/types'
import { setTimeout as delay } from 'node:timers/promises'
import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { RuntimeSessionRef, ApprovalService, NativeRuntimeRunGrant, RuntimeStreamEvent, RuntimeSubmitHandle, RuntimeTurnResult, SignedNativeRuntimeRunGrant } from '@synbeat/types'
import { NATIVE_LEASE_CLOCK_SKEW_MS, nativeLeaseDeadline, nativeLeaseRemaining, nativeRuntimeGrantBoundary, nativeRuntimeInstructionsDigest, nativeRuntimeRequestDigest, verifyNativeRuntimeRunGrant } from '@synbeat/security'
import { CodexRuntimeDriver, CodexRpcError, CodexStartupError, StdioCodexClient, type CodexOwnedProcess, type CodexRuntimeOptions } from '@synbeat/harness/native-codex'
import { NativeConversationMismatch, NativeCodexJournal, type NativeAttemptOutcome } from './nativeCodexJournal.js'

import { nativeFailureCode, NativeToolError, parseNativeFailure } from '@synbeat/types'

/** Read by trusted device code from current binding, consent and installation state.
 * Neither a renderer payload nor a saved setup probe is an attestation. */
export interface NativeCodexDeviceBinding {
  harness?: NativeRuntimeRunGrant['harness']
  connectionId: string
  bindingRevision: number
  credentialGeneration: number
  agentId: string
  workspaceGrantId?: string
  launchEnvironment?: string
  /** Local owner decision, never read from Hub input. Bound into permissionProfileDigest. */
  unattended?: 'workspace'|'full'
  history?: NativeHistoryLink
  workspaceRef: string
  workspace: string
  permissionMode: 'read-only' | 'workspace-write'
  runtimeVersion: string
  binaryDigest: string
  permissionProfileId: string
  permissionProfileDigest: string
  nativeModelId: string
  instructions: string
  enabled: boolean
  /** The executable or configuration on disk no longer matches this binding. A turn
   * running on it may finish; the process must not serve another turn. */
  stale?: true
}
export interface NativeCodexHostOptions {
  identity: { organizationId: string; ownerUserId: number; nodeId: string; nodeEpoch: string }
  publicKey: string
  journal: NativeCodexJournal
  approvals: ApprovalService
  /** Revalidates live workspace consent, revocation and exact installed/configured bits. */
  binding(grant: NativeRuntimeRunGrant, signal: AbortSignal): Promise<NativeCodexDeviceBinding>
  /** Trusted launcher enforcing the connection's disclosed permission and process-stop policy.
   * Native accounts use their own credentials; managed isolation must not be inferred here.
   * This is host code, never a caller-supplied executable, shell or fallback launcher. */
  launch(binding: NativeCodexDeviceBinding, grant: NativeRuntimeRunGrant, signal: AbortSignal): Promise<CodexOwnedProcess>
  claude?(input: { resident?: ClaudeSlot; previous?:RuntimeSessionRef; saveSession(ref:RuntimeSessionRef):void; binding: NativeCodexDeviceBinding; grant: NativeRuntimeRunGrant; query: string; signal: AbortSignal;
    approvals: ApprovalService; check(): Promise<NativeCodexDeviceBinding>; emit(event: RuntimeStreamEvent): void; writing(): void }): Promise<string>
  /** Opt in only for owned interactive CLI processes. */
  historyStarted?(agent:string,session:string,id:string):void
  idleMs?: number
  validateIdle?(grant:NativeRuntimeRunGrant, workspace:string):Promise<boolean>
  now?: () => number
  checkIntervalMs?: number
  controlTimeoutMs?: number
  startupTimeoutMs?: number
  /** How long the watchdog keeps a run through checks that fail for a local reason:
   * resource contention or a slow local read. Such a failure says nothing about
   * authority, so it cannot be the reason to stop authorized work. An authority
   * decision or a lost lease still stops the run at once. 0 disables the tolerance. */
  checkGraceMs?: number
  /** A tool may ask the owner of the device for network access or for a path beyond the
   * folder. One approval covers one run and is not remembered. Turn it on only where the
   * sandbox is SynBeat's own: with a profile defined elsewhere the owner has no way to
   * see what it allows. Off by default; a read-only turn never escalates either way. */
  ownerMayExpandSandbox?: boolean
  /** Categorical watchdog and outcome facts for the device log. Never prompt, model or path text. */
  onDiagnostic?(event: NativeHostDiagnostic): void
}
export type NativeHostDiagnostic =
  | { type: 'check'; runId: string; harness: NativeRuntimeRunGrant['harness']; outcome: 'transient' | 'stopped' | 'slow'; timeout: boolean; sinceMs: number }
  | { type: 'launch'; runId: string; harness: NativeRuntimeRunGrant['harness']; stage: string; outcome: 'ready' | 'failed'; code: string; durationMs: number }
  | { type: 'outcome'; runId: string; harness: NativeRuntimeRunGrant['harness']; outcome: NativeAttemptOutcome; reason: string; durationMs: number; toolErrors: number; reused?:boolean; beforeDispatchMs?:number }
/** A local check or launch step did not answer within its deadline. The step itself is not cancelled. */
export class NativeHostTimeout extends Error {
  constructor() { super('Native host operation timed out.') }
}
const contentionCodes = new Set(['EAGAIN', 'EBUSY', 'EINTR', 'EMFILE', 'ENFILE', 'ENOMEM', 'ETIMEDOUT', 'SQLITE_BUSY', 'SQLITE_LOCKED'])
/** A watchdog check that runs on the device's main process and takes at least this long
 * is recorded in the device log. Its deadline is ten times as long. */
const slowCheckMs = 1000
/** Local resource contention. The same read a moment later may succeed, and the
 * verdict carries no decision about who may run what. Node reports SQLite's busy
 * and locked states through `errcode` as well as through `code`. */
export function isNativeContention(error: unknown): boolean {
  const cause = error as (NodeJS.ErrnoException & { errcode?: number }) | null
  return contentionCodes.has(cause?.code ?? '') || cause?.code === 'ERR_SQLITE_ERROR' && (cause.errcode === 5 || cause.errcode === 6)
}
type ClaudeInput = Parameters<NonNullable<NativeCodexHostOptions['claude']>>[0]
interface ClaudeSlot {
  worker?: { id:string; run(input:ClaudeInput):Promise<string>; close():Promise<void>; exited:Promise<unknown> }
}
type Authority = {authorize: CodexRuntimeOptions['authorize']; approvals:ApprovalService}
type CodexWorker = {driver:CodexRuntimeDriver; owned:CodexOwnedProcess; reference:RuntimeSessionRef; gate:{current?:Authority}}
type Resident = {
  key:string; agent:string; workspace:string; created:number; launchScope:string
  codex?:CodexWorker; claude:ClaudeSlot
  timer?:ReturnType<typeof setTimeout>; watch?:ReturnType<typeof setInterval>; retiring?:Promise<void>; dead?:boolean
  parked?:{remote:boolean;expires:number}
}
export interface NativeCodexHostRun {
  runId: string
  result: Promise<RuntimeTurnResult>
  renew(grant: SignedNativeRuntimeRunGrant, pollStarted?: number): void
  cancel(): Promise<void>
  steer(message: string): Promise<void>
}
const inside = (root: string, path: string) => { const part = relative(root, path); return !part || !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep) }
/** One device login lifetime. A native lease cannot enter the managed model executor. */
export class NativeCodexHost {
  private readonly active = new Map<string, { abort(): void; done: Promise<RuntimeTurnResult> }>()
  private readonly options: NativeCodexHostOptions
  private closed = false
  private readonly idle = new Map<string,Resident>()
  private readonly retiring = new Map<Promise<void>,Resident>()
  private detach(r:Resident) {
    clearTimeout(r.timer); clearInterval(r.watch)
    r.parked=undefined
    if (this.idle.get(r.key)===r) this.idle.delete(r.key)
  }
  private retire(r:Resident) {
    if(r.retiring)return r.retiring
    this.detach(r)
    r.dead=true
    const done=(async()=>{
      if(r.codex){
        r.codex.gate.current=undefined
        try { await r.codex.driver.closeSession(r.codex.reference) }
        finally { await r.codex.owned.stop() }
      }
      await r.claude.worker?.close()
    })()
    this.retiring.set(done,r)
    // A failed stop quarantines the affected workspace and agent only.
    void done.then(()=>this.retiring.delete(done),()=>undefined)
    return r.retiring=done
  }
  // An external client may append turns after copying the command. Flush the
  // idle worker now so the next SynBeat turn reopens the same thread from disk.
  async releaseForHandoff(key:string):Promise<boolean>{
    try{
      const worker=this.idle.get(key)
      if(worker)await this.retire(worker)
      for(const [done,retiring] of this.retiring)if(retiring.key===key)await done
      return true
    }catch{
      // A failed retirement stays quarantined, including on later handoff attempts.
      return false
    }
  }
  // A parked worker is reused, or retired before a replacement can open.
  // Its own exclusive writer must not prevent the next send.
  holdsCodexWriter(id:string){
    for(const worker of this.idle.values())if(worker.codex?.reference.id===id)return true
    for(const worker of this.retiring.values())if(worker.codex?.reference.id===id)return true
    return false
  }
  private foreground=true
  setForeground(foreground:boolean) {
    if(this.foreground===foreground)return
    this.foreground=foreground
    // Focus changes must never restart the remote idle timer.
    if(!foreground)for(const worker of this.idle.values())
      if(!worker.parked?.remote)void this.retire(worker)
  }
  private park(r:Resident,grant:NativeRuntimeRunGrant,remote:boolean) {
    const now=this.now()
    const ttl=Math.min(this.options.idleMs??0, r.created+20*60_000-now)
    if(this.closed||r.dead||ttl<=0||(!this.foreground&&!remote))return false
    r.parked={remote,expires:now+ttl}
    while(this.idle.size>=2)void this.retire(this.idle.values().next().value!)
    this.idle.set(r.key,r)
    r.timer=setTimeout(()=>void this.retire(r),ttl)
    r.timer.unref()
    if(this.options.validateIdle){
      let busy=false
      const timer=setInterval(()=>{
        if(busy)return
        busy=true
        void Promise.resolve().then(()=>this.options.validateIdle!(grant,r.workspace)).catch(()=>false).then(valid=>{
          busy=false
          if(!valid&&r.watch===timer&&this.idle.get(r.key)===r)void this.retire(r)
        })
      },30_000)
      r.watch=timer
      timer.unref()
    }
    return true
  }
  private observe(r:Resident,exited:Promise<unknown>) {
    const ended=()=>{r.dead=true;if(this.idle.get(r.key)===r)void this.retire(r)}
    void exited.then(ended,ended)
  }
  constructor(options: NativeCodexHostOptions) {
    if (!options.publicKey || !options.identity.nodeEpoch) throw new Error('Native execution requires a verified device login.')
    for (const timeout of [options.checkIntervalMs ?? 1500, options.controlTimeoutMs ?? 10_000]) if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 10_000) throw new Error('Invalid native host deadline.')
    const startup = options.startupTimeoutMs ?? 30_000
    if (!Number.isSafeInteger(startup) || startup < 1 || startup > 60_000) throw new Error('Invalid native startup deadline.')
    const grace = options.checkGraceMs ?? 10_000
    if (!Number.isSafeInteger(grace) || grace < 0 || grace > 60_000) throw new Error('Invalid native watchdog grace.')
    this.options = { ...options, identity: Object.freeze({ ...options.identity }) }
  }
  private now() { return this.options.now?.() ?? Date.now() }
  /** A diagnostic sink is best effort. A failing sink must never decide a run. */
  private diagnostic(event: NativeHostDiagnostic) { try { this.options.onDiagnostic?.(event) } catch { /* Diagnostics only. */ } }
  private verify(value: unknown): SignedNativeRuntimeRunGrant {
    // The peer accepts the same clock difference; a host that did not would
    // reject the lease the peer just started the task with.
    if (!verifyNativeRuntimeRunGrant(value, this.options.publicKey, this.now(), NATIVE_LEASE_CLOCK_SKEW_MS)) throw new Error('Native task signature or lease is invalid.')
    const grant = value.payload, identity = this.options.identity
    if (grant.organizationId !== identity.organizationId || grant.ownerUserId !== identity.ownerUserId || grant.nodeId !== identity.nodeId || grant.nodeEpoch !== identity.nodeEpoch) throw new Error('Native task belongs to another device login.')
    return structuredClone(value)
  }
  start(input: { grant: SignedNativeRuntimeRunGrant; pollStarted?: number; query: string; approvals?: ApprovalService; remoteSubmitted?():boolean; onReadOnlyFallback?(): void; emit(event: RuntimeStreamEvent): void }): NativeCodexHostRun {
    if (this.closed) throw new Error('Native device login is closed.')
    const pollStarted = input.pollStarted ?? performance.now()
    let lease = this.verify(input.grant)
    let deadline = nativeLeaseDeadline(lease.payload, this.now(), pollStarted)
    const remaining = () => nativeLeaseRemaining(deadline, this.now())
    const assertTimeLeft = () => {
      if (remaining() <= 0) throw new Error('Expired native task lease.')
    }
    const assertLive = () => {
      assertTimeLeft()
      this.verify(lease)
    }
    const grant = structuredClone(lease.payload), boundary = nativeRuntimeGrantBoundary(grant)
    if (!input.query.trim() || input.query.length > 256_000 || nativeRuntimeRequestDigest(input.query) !== grant.requestDigest) throw new Error('Native task prompt does not match its grant.')
    if (this.active.has(grant.runId)) throw new Error('Native task is already active.')
    const controller = new AbortController()
    const timeoutMs = this.options.controlTimeoutMs ?? 10_000
    const startupMs = this.options.startupTimeoutMs ?? 30_000
    const graceMs = this.options.checkGraceMs ?? 10_000, startedAt = this.now()
    const bounded = async <T>(operation: Promise<T>, limit = timeoutMs): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try { return await Promise.race([operation, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new NativeHostTimeout()), limit) })]) }
      finally { clearTimeout(timer) }
    }
    let driver: CodexRuntimeDriver | undefined, handle: RuntimeSubmitHandle | undefined, owned: CodexOwnedProcess | undefined
    let reference: Awaited<ReturnType<CodexRuntimeDriver['createSession']>> | undefined
    let workspace: string | undefined, baseline: NativeCodexDeviceBinding | undefined
    let expiry: ReturnType<typeof setTimeout> | undefined
    let settled = false, checking = false, authorityLost = false, cancelRequested = false, claimed = false, modelDispatched = false, launchPending = false
    let reused=false, beforeDispatchMs:number|undefined
    const markDispatch=()=>{
      modelDispatched=true
      beforeDispatchMs??=Math.max(0,this.now()-startedAt)
    }
    let resident: Resident|undefined, launchInputsChanged = false
    let terminal: RuntimeStreamEvent | undefined, toolErrors = 0
    controller.signal.addEventListener('abort', () => { if (owned) void owned.stop().catch(() => undefined) }, { once: true })
    let interruption='session-closed'
    const stop = () => { if(settled)return; authorityLost = true; controller.abort(); if (handle) void handle.forceTerminate?.().catch(() => undefined) }
    const scheduleExpiry = () => { clearTimeout(expiry); expiry = setTimeout(()=>{interruption="lease-expired";stop()}, Math.max(1, Math.ceil(remaining()))) }
    let validation='access'
    const check = async (): Promise<NativeCodexDeviceBinding> => {
      controller.signal.throwIfAborted()
      assertLive()
      validation='access'
      const current = structuredClone(await bounded(this.options.binding(structuredClone(lease.payload), controller.signal)))
      controller.signal.throwIfAborted()
      assertLive()
      const fields = ['connectionId', 'bindingRevision', 'credentialGeneration', 'agentId', 'workspaceRef', 'permissionMode', 'runtimeVersion', 'binaryDigest', 'permissionProfileId', 'permissionProfileDigest', 'nativeModelId'] as const
      const changed=fields.find(key=>current[key]!==grant[key])
      if ((current.harness ?? 'codex') !== grant.harness || !current.enabled || changed) {
        if(changed==='credentialGeneration')validation='account'
        else if(changed==='workspaceRef'||changed==='permissionMode')validation='workspace'
        else if(changed&&!['agentId','bindingRevision','connectionId'].includes(changed))validation='runtime'
        throw new Error('Native binding, runtime or workspace consent changed.')
      }
      if(nativeRuntimeInstructionsDigest(current.instructions)!==grant.instructionsDigest){
        validation='instructions'
        throw new Error('Native instructions changed.')
      }
      validation='workspace'
      if(!isAbsolute(current.workspace))throw new Error('Invalid native workspace.')
      if(current.unattended && (grant.permissionMode!=='workspace-write' || (grant.harness==='claude-code'&&current.unattended!=='full')))throw new Error('Invalid unattended native scope.')
      if(baseline && (baseline.workspaceGrantId!==current.workspaceGrantId || baseline.launchEnvironment!==current.launchEnvironment || baseline.unattended!==current.unattended)) throw new Error('Native launch scope changed.')
      const canonical = await bounded(realpath(current.workspace))
      if (canonical !== resolve(current.workspace) || workspace && workspace !== canonical) throw new Error('Native workspace identity changed.')
      controller.signal.throwIfAborted()
      assertTimeLeft()
      // Only a turn already dispatched may finish on the old installation.
      if (current.stale) {
        if (!modelDispatched) {
          validation='runtime'
          throw new Error('Native installation changed before turn start.')
        }
        launchInputsChanged = true
      }
      workspace = canonical
      return structuredClone(current)
    }
    // A busy moment is not a decision. Before a check decides what may run, it asks
    // again a bounded number of times. Every attempt goes through the original lease,
    // grant and path validation, and anything that is not contention is reported at once.
    const verifiedCheck = async (): Promise<NativeCodexDeviceBinding> => {
      for (let attempt = 0; ; attempt++) {
        try { return await check() }
        catch (error) {
          if (attempt >= 2 || !isNativeContention(error)) throw error
          await delay(100, undefined, { signal: controller.signal })
        }
      }
    }
    const preflight = () => verifiedCheck()
    let authorizedLaunch: NativeCodexDeviceBinding | undefined
    const authorize: CodexRuntimeOptions['authorize'] = async (scope, action, signal, approval) => {
      signal.throwIfAborted()
      // In particular the check that carries an owner's approval: contention here
      // would otherwise be reported to the CLI as a refusal.
      const verified = await verifiedCheck()
      if (scope.workspace !== workspace || scope.agentId !== grant.agentId || scope.systemSessionId !== grant.systemSessionId) throw new Error('Native driver scope mismatch.')
      if (action==='create'||action==='resume') authorizedLaunch=verified
      if (action==='turn') markDispatch()
      if (action === 'approval') {
        if (!approval) throw new Error('Native approval is missing.')
        const { method, params } = approval
        // Network access, or a path beyond the folder, is granted by the owner one run at a
        // time, and only where SynBeat defined the sandbox. A read-only turn never escalates.
        const beyond = method === 'item/permissions/requestApproval' || Boolean(params.networkApprovalContext || params.additionalPermissions)
        if (beyond && (!this.options.ownerMayExpandSandbox || grant.permissionMode !== 'workspace-write')) throw new Error('Native grant cannot expand network or filesystem scope.')
        if (method === 'item/permissions/requestApproval') {
          if (typeof params.cwd !== 'string' || !isAbsolute(params.cwd) || !inside(workspace!, await bounded(realpath(params.cwd)))) throw new Error('Native command left the workspace.')
        } else if (method === 'item/commandExecution/requestApproval') {
          const cwd = params.cwd ?? approval.item.cwd
          if (typeof cwd !== 'string' || !isAbsolute(cwd) || !inside(workspace!, await bounded(realpath(cwd)))) throw new Error('Native command left the workspace.')
        } else {
          const changes = approval.item.changes
          if (grant.permissionMode !== 'workspace-write' || !Array.isArray(changes) || !changes.length
            || changes.some(change => !change || typeof change.path !== 'string' || !inside(workspace!, resolve(workspace!, change.path)))) throw new Error('Native file change exceeds its grant.')
        }
      }
      signal.throwIfAborted()
      assertTimeLeft()
    }
    const done = Promise.resolve().then(async (): Promise<RuntimeTurnResult> => {
      let result: RuntimeTurnResult = { outputText: '', error: 'Native execution did not complete.' }
      let outcome: NativeAttemptOutcome = 'failed'
      let phase = 'binding validation'
      let readOnlyFallback = false
      try {
        input.emit({ type: 'run.started', runId: grant.runId, source: grant.harness, payload: { task: input.query } })
        try { baseline = await preflight() }
        catch(error) {
          for(const idle of this.idle.values())if(idle.agent===grant.agentId)void this.retire(idle)
          throw error
        }
        // Local consent and proxy changes restart the worker without discarding the saved conversation.
        const launchScope=JSON.stringify([baseline.workspaceGrantId,baseline.launchEnvironment,
          grant.runtimeVersion,grant.binaryDigest,grant.permissionProfileDigest,grant.nativeModelId,grant.instructionsDigest])
        const key=this.options.journal.sessionKey(grant,workspace!)
        phase = 'worker-quarantined'
        for(const idle of this.idle.values()){
          // After sleep a delivery may run before the idle timer callback.
          if(idle.workspace!==workspace&&idle.agent!==grant.agentId)continue
          if(idle.key!==key||idle.launchScope!==launchScope||!idle.parked||idle.parked.expires<=this.now())
            await bounded(this.retire(idle))
        }
        for(const [stopping,worker] of this.retiring){
          if(worker.agent===grant.agentId||worker.workspace===workspace)await bounded(stopping)
        }
        phase = 'journal claim'
        const session = this.options.journal.claim(grant, workspace!)
        claimed = true
        const history=baseline.history
        if(history&&((history.activeId&&history.activeId!==session.reference?.id)||
          (session.reference&&history.mode==='resume'&&history.id!==session.reference.id)))throw Error('History reference changed.')
        const saveReference=(ref:RuntimeSessionRef)=>{
          this.options.journal.saveSession(grant,session.sessionKey,ref)
          if(history)this.options.historyStarted?.(grant.agentId,grant.systemSessionId,ref.id)
        }
        // Reuse avoids process start, model discovery and MCP initialization.
        // Imported conversations still release their writer on blur.
        // A Codex thread has one writer at a time, which Codex itself enforces, and the
        // hand-off check reads that lock. A Claude Code transcript has none: a terminal
        // may have reopened an imported chat, so every turn of such a chat starts fresh
        // and checks that first.
        if(this.options.idleMs&&(grant.harness==='codex'||!history)){
          resident=this.idle.get(key)
          if(resident){
            reused=!!(resident.codex||resident.claude.worker)
            this.detach(resident)
          }
          else resident={key,launchScope,agent:grant.agentId,workspace:workspace!,created:this.now(),claude:{}}
        }
        if (grant.harness === 'claude-code') {
          if (!this.options.claude || !input.approvals || grant.runId.startsWith('native-compact-')) throw new Error('Claude Code task unavailable.')
          phase = 'execution'
          const previousWorker=resident?.claude.worker
          const outputText = await this.options.claude({ resident:resident?.claude, previous:session.reference,
            saveSession:saveReference, binding: baseline, grant, query: input.query, signal: controller.signal,
            approvals: input.approvals, check, emit: input.emit, writing: markDispatch })
          if(resident?.claude.worker&&!previousWorker)this.observe(resident,resident.claude.worker.exited)
          await check()
          terminal = { type: 'run.completed', runId: grant.runId, source: grant.harness, finalText: outputText }
          outcome = 'completed'
          result = { outputText }
        } else {
          const compact=grant.runId.startsWith('native-compact-')
          if(compact&&(!session.reference||input.query!=='/compact'))throw new Error('Native compaction needs the original thread.')
          const gate: {current?:Authority}=resident?.codex?.gate??{}
          gate.current={authorize,approvals:input.approvals??this.options.approvals}
          if(resident?.codex){
            const cached=resident.codex
            if(!session.reference||cached.reference.id!==session.reference.id)throw Error('Native reference changed.')
            driver=cached.driver;owned=cached.owned;reference=cached.reference
          }else{
          // The journal has already verified ownership. Re-enter the saved ID
          // with today's launch options, never replay the original fork request.
          const savedId=session.reference?.id
          driver = new CodexRuntimeDriver({
            connectionId: grant.connectionId, ownerId: String(grant.ownerUserId), hostId: grant.nodeId,
            permissionMode: grant.permissionMode, permissionProfile: { id: grant.permissionProfileId, digest: grant.permissionProfileDigest, inlineSandbox:grant.permissionProfileId==='synbeat_native', allowReadOnlyFallback:process.platform==='win32', unattended:baseline.unattended },
            history:savedId?{id:savedId,mode:'resume'}:history,model: grant.nativeModelId, instructions: baseline.instructions, approvals: this.options.approvals,
            currentApprovals:()=>{if(!gate.current)throw Error('Idle Codex session');return gate.current.approvals},
            controlTimeoutMs: timeoutMs, startupTimeoutMs: startupMs,
            authorize:async(...args)=>{
              if(!gate.current)throw Error('Idle Codex session')
              await gate.current.authorize(...args)
            },
            open: async (_scope, handlers, signal) => {
              // The driver calls open immediately after create/resume authorization.
              // Consume that exact decision once instead of repeating the Hub lookup.
              const binding = authorizedLaunch
              authorizedLaunch=undefined
              controller.signal.throwIfAborted()
              assertLive()
              if(!binding)throw Error('Missing native launch authorization.')
              launchPending = true
              const starting = this.options.launch(binding, structuredClone(lease.payload), resident ? signal : AbortSignal.any([controller.signal, signal]))
              // If a timed-out launcher returns late, still terminate its owned process tree.
              let accepted = true
              void starting.then(child => {
                launchPending = false
                if (!accepted || controller.signal.aborted || signal.aborted) return child.stop()
              }, () => { launchPending = false }).catch(() => undefined)
              try {
                const child = await bounded(starting, startupMs)
                if (controller.signal.aborted || signal.aborted) { await child.stop(); throw new Error('Native startup was cancelled.') }
                let stopping: Promise<void> | undefined
                owned = { ...child, stop: () => stopping ??= child.stop() }
                return new StdioCodexClient(owned, handlers, startupMs)
              } catch (error) { accepted = false; throw error }
            },
          })
          phase = 'runtime startup'
          reference = await driver.createSession({
            systemSessionId: grant.systemSessionId, workspace,
            agentConfig: { id: grant.agentId, name: 'Native Agent', harnessKind: 'codex', harnessConfig: { kind: 'codex' }, llmProvider: '', llmModel: '', capabilities: [], createdBy: String(grant.ownerUserId), createdAt: grant.issuedAt },
          })
          if(resident&&owned){
            resident.codex={driver,owned,reference,gate}
            this.observe(resident,owned.exited)
          }
          saveReference(reference)
          }
          // Without Windows sandbox setup Codex can only offer a read-only session.
          // Keep the original grant and thread ID. Re-negotiate on the next user turn.
          readOnlyFallback = driver.isReadOnlyFallback(reference)
          if (readOnlyFallback) input.onReadOnlyFallback?.()
          phase = 'turn authorization'
          // submit/compact authorizes this turn immediately before sending it.
          controller.signal.throwIfAborted()
          assertLive()
          if (cancelRequested) throw new Error('Native startup was cancelled.')
          handle = compact ? driver.startCompaction(reference) : driver.submit(reference, { query: input.query })
          phase = 'execution'
          if (controller.signal.aborted) await handle.forceTerminate?.()
          for await (const event of handle.events) {
            if (event.type === 'tool_result' && event.isError) toolErrors++
            if (['run.completed', 'run.failed', 'run.cancelled'].includes(event.type)) { terminal = event; continue }
            if (event.type === 'run.started') continue
            // Expose the Hub task identity, never the driver's private per-turn UUID.
            input.emit({ ...event, runId: grant.runId })
          }
          result = await handle.result
          if(terminal?.type==='run.failed'){
            const failure=parseNativeFailure(terminal.code)
            result={...result,error:nativeFailureCode(grant.harness,failure?.tool===grant.harness?failure.reason:'turn')}
          }
          // The turn's own status is the outcome. A tool that failed, was declined or
          // is still running reports on that item alone; Codex says so for a failed
          // item, and a command may outlive its turn. Unconfirmed effects remain a
          // review only when the turn itself did not complete under live authority.
          outcome = !modelDispatched && terminal?.type==='run.failed' ? 'failed'
            : !authorityLost && terminal?.type === 'run.completed' && !result.error ? 'completed'
            : !authorityLost && terminal?.type === 'run.cancelled' && !terminal.unconfirmedTools ? 'cancelled' : 'unknown'
        }
      } catch (error) {
        if(phase==='journal claim' && error instanceof NativeConversationMismatch)phase='conversation scope'
        outcome = modelDispatched ? 'unknown' : cancelRequested && !authorityLost ? 'cancelled' : 'failed'
        const failure=(reason:Parameters<typeof nativeFailureCode>[1])=>nativeFailureCode(grant.harness,reason)
        result = { outputText: '', error: error instanceof NativeToolError&&error.tool===grant.harness?error.publicCode:
          !modelDispatched&&error instanceof CodexStartupError?failure(error.reason==='busy'?'busy':'sandbox'):
          !modelDispatched&&error instanceof CodexRpcError&&error.writerBusy?failure('busy'):
          phase==='conversation scope'?'Native preflight failed: conversation':
          phase==='binding validation'?'Native preflight failed: '+(error instanceof NativeHostTimeout?'timeout':validation):
          phase==='worker-quarantined'?'Native worker quarantined':failure(phase==='execution'?'turn':phase==='runtime startup'?'start':'binding') }
      } finally {
        settled=true
        clearTimeout(expiry); clearInterval(watcher)
        if(resident?.codex)resident.codex.gate.current=undefined
        const hasWorker=resident&&(resident.codex||resident.claude.worker)
        const keep=hasWorker&&!readOnlyFallback&&outcome==='completed'&&!authorityLost&&!cancelRequested&&!controller.signal.aborted&&!launchInputsChanged&&!resident!.dead
        if(keep)owned=undefined
        controller.abort()
        // Whether the process tree was confirmed stopped decides what a result awaiting
        // review holds: the agent and the folder while it was not, only this chat once it was.
        let unconfirmedStop = false
        try {
          if(!keep){
            if(resident&&hasWorker)await bounded(this.retire(resident))
            else { if(driver&&reference)await driver.closeSession(reference);if(owned)await bounded(owned.stop()) }
          }
        }
        catch { outcome = 'unknown'; unconfirmedStop = true; result = { ...result, error: 'Native process termination was not confirmed.' } }
        // A launcher that answered late may have started a process nobody owns.
        if (launchPending) { outcome = 'unknown'; unconfirmedStop = true }
        try {
          if (claimed) this.options.journal.finish(grant.runId, outcome, unconfirmedStop)
          else if ((phase==='binding validation'||phase==='conversation scope') && !modelDispatched && !launchPending && (outcome==='failed'||outcome==='cancelled'))
            this.options.journal.rejectBeforeStart(grant,outcome)
        }
        catch { outcome = 'unknown'; result = { ...result, error: 'Native attempt journal could not confirm completion.' } }
        finally {
          if(keep&&resident&&(outcome!=='completed'||!this.park(resident,grant,!baseline?.history&&input.remoteSubmitted?.()===true)))await this.retire(resident).catch(()=>undefined)
          this.active.delete(grant.runId)
        }
      }
      // Review is an outcome, not a cause. A tool that reported an error is a known
      // result and is never the reason. Keep a safe adapter diagnostic when available.
      const failure=parseNativeFailure(result.error)
      const reason = authorityLost ? interruption : cancelRequested ? 'cancelled' : terminal?.type==='run.failed' ? 'runtime-failed' : 'unconfirmed'
      if (outcome === 'unknown' && (authorityLost||cancelRequested||failure?.tool!==grant.harness))
        result = { ...result, error: 'Native review required: '+reason }
      this.diagnostic({ type: 'outcome', runId: grant.runId, harness: grant.harness, outcome, reason: outcome === 'unknown' ? reason : outcome,
        durationMs: this.now() - startedAt, toolErrors, reused, ...(beforeDispatchMs===undefined?{}:{beforeDispatchMs}) })
      if (outcome === 'completed' && terminal?.type === 'run.completed') input.emit({ ...terminal, runId: grant.runId })
      else if (outcome === 'cancelled') { result = { outputText: result.outputText, ...(reference ? { runtimeSessionId: reference.id } : {}) }; input.emit({ type: 'run.cancelled', runId: grant.runId, source: grant.harness, reason: 'Native task cancelled.' }) }
      else input.emit({ type: 'run.failed', runId: grant.runId, source: grant.harness, message: result.error || 'Native execution failed.', code: 'native_host_failed', retryable: false })
      return result
    })
    this.active.set(grant.runId, { abort: stop, done })
    scheduleExpiry()
    let contentionSince: number | undefined
    const watcher = setInterval(() => {
      // The initial check is already bounded. Avoid a competing check on cold startup.
      if (!baseline || checking || controller.signal.aborted) return
      checking = true
      const began = performance.now()
      void check().then(() => {
        contentionSince = undefined
        // A check that takes this long is the first sign of a disk or a process under
        // pressure. It is harmless so far; record it, so that its cost is known.
        const took = performance.now() - began
        if (took >= slowCheckMs) this.diagnostic({ type: 'check', runId: grant.runId, harness: grant.harness, outcome: 'slow', timeout: false, sinceMs: Math.round(took) })
      }, error => {
        if (controller.signal.aborted) return
        // Contention and a slow local read are not authority decisions. Ride them out
        // for a bounded time, measured from the first failure of a row, so one busy
        // moment never ends authorized work. Everything else stops the run at once.
        const timeout = error instanceof NativeHostTimeout
        const run = { runId: grant.runId, harness: grant.harness }
        if (timeout || isNativeContention(error)) {
          const elapsed = this.now() - (contentionSince ??= this.now())
          if (elapsed < graceMs) { this.diagnostic({ type: 'check', ...run, outcome: 'transient', timeout, sinceMs: elapsed }); return }
          this.diagnostic({ type: 'check', ...run, outcome: 'stopped', timeout, sinceMs: elapsed })
        } else this.diagnostic({ type: 'check', ...run, outcome: 'stopped', timeout: false, sinceMs: 0 })
        interruption = timeout ? 'check-timeout' : 'check-failed'
        stop()
      }).finally(() => { checking = false })
    }, this.options.checkIntervalMs ?? 1500)
    return {
      runId: grant.runId, result: done,
      renew: (value, pollStarted = performance.now()) => {
        // Delivery may overlap process cleanup after a terminal event. There is
        // no live execution left to renew, and the journal will report the result.
        if (settled && this.active.has(grant.runId)) return
        if (controller.signal.aborted || !this.active.has(grant.runId)) throw new Error('Native task is no longer renewable.')
        assertLive() // An expired lease cannot be revived.
        const next = this.verify(value)
        if (nativeRuntimeGrantBoundary(next.payload) !== boundary || Date.parse(next.payload.issuedAt) < Date.parse(lease.payload.issuedAt) || Date.parse(next.payload.expiresAt) <= Date.parse(lease.payload.expiresAt)) throw new Error('Native renewal changed scope or did not extend authority.')
        deadline = nativeLeaseDeadline(next.payload, this.now(), pollStarted)
        lease = next; scheduleExpiry()
      },
      cancel: async () => { if(settled)return; cancelRequested = true; if (handle) await handle.cancel(); else controller.abort(); await done },
      steer: async message => { if (settled || !handle || !reference || !driver || cancelRequested) throw new Error('Native task is not ready for steering.'); assertLive(); await driver.sendMessage(reference, handle.runId, message, 'steer') },
    }
  }
  async close() {
    this.closed = true
    const current = [...this.active.values()]
    for (const run of current) run.abort()
    await Promise.allSettled(current.map(run => run.done))
    for(const idle of this.idle.values())void this.retire(idle)
    await Promise.all(this.retiring.keys())
  }
}
