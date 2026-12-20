import type { NativeHistoryLink } from '@synbeat/types'
import { setTimeout as delay } from 'node:timers/promises'
import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { RuntimeSessionRef, ApprovalService, NativeRuntimeRunGrant, RuntimeStreamEvent, RuntimeSubmitHandle, RuntimeTurnResult, SignedNativeRuntimeRunGrant } from '@synbeat/types'
import { nativeRuntimeGrantBoundary, nativeRuntimeInstructionsDigest, nativeRuntimeRequestDigest, verifyNativeRuntimeRunGrant } from '@synbeat/security'
import { CodexRuntimeDriver, StdioCodexClient, type CodexOwnedProcess, type CodexRuntimeOptions } from '@synbeat/harness/native-codex'
import { NativeCodexJournal, type NativeAttemptOutcome } from './nativeCodexJournal.js'

export class ClaudeSessionConflict extends Error {
  constructor(busy:true|null){super(busy?'Claude session in use':'Claude session activity unknown')}
}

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
}
export interface NativeCodexHostRun {
  runId: string
  result: Promise<RuntimeTurnResult>
  renew(grant: SignedNativeRuntimeRunGrant): void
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
  private park(r:Resident,grant:NativeRuntimeRunGrant) {
    const ttl=Math.min(this.options.idleMs??0, r.created+20*60_000-this.now())
    if(this.closed||r.dead||ttl<=0)return false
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
    this.options = { ...options, identity: Object.freeze({ ...options.identity }) }
  }
  private now() { return this.options.now?.() ?? Date.now() }
  private verify(value: unknown): SignedNativeRuntimeRunGrant {
    if (!verifyNativeRuntimeRunGrant(value, this.options.publicKey, this.now())) throw new Error('Native task signature or lease is invalid.')
    const grant = value.payload, identity = this.options.identity
    if (grant.organizationId !== identity.organizationId || grant.ownerUserId !== identity.ownerUserId || grant.nodeId !== identity.nodeId || grant.nodeEpoch !== identity.nodeEpoch) throw new Error('Native task belongs to another device login.')
    return structuredClone(value)
  }
  start(input: { grant: SignedNativeRuntimeRunGrant; query: string; approvals?: ApprovalService; emit(event: RuntimeStreamEvent): void }): NativeCodexHostRun {
    if (this.closed) throw new Error('Native device login is closed.')
    let lease = this.verify(input.grant)
    const grant = structuredClone(lease.payload), boundary = nativeRuntimeGrantBoundary(grant)
    if (!input.query.trim() || input.query.length > 256_000 || nativeRuntimeRequestDigest(input.query) !== grant.requestDigest) throw new Error('Native task prompt does not match its grant.')
    if (this.active.has(grant.runId)) throw new Error('Native task is already active.')
    const controller = new AbortController()
    const timeoutMs = this.options.controlTimeoutMs ?? 10_000
    const startupMs = this.options.startupTimeoutMs ?? 30_000
    const bounded = async <T>(operation: Promise<T>, limit = timeoutMs): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try { return await Promise.race([operation, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Native host operation timed out.')), limit) })]) }
      finally { clearTimeout(timer) }
    }
    let driver: CodexRuntimeDriver | undefined, handle: RuntimeSubmitHandle | undefined, owned: CodexOwnedProcess | undefined
    let reference: Awaited<ReturnType<CodexRuntimeDriver['createSession']>> | undefined
    let workspace: string | undefined, baseline: NativeCodexDeviceBinding | undefined
    let expiry: ReturnType<typeof setTimeout> | undefined
    let settled = false, checking = false, authorityLost = false, cancelRequested = false, claimed = false, modelDispatched = false, launchPending = false
    let resident: Resident|undefined
    let terminal: RuntimeStreamEvent | undefined, toolEffects = false, toolError = false
    controller.signal.addEventListener('abort', () => { if (owned) void owned.stop().catch(() => undefined) }, { once: true })
    let interruption='session-closed'
    const stop = () => { if(settled)return; authorityLost = true; controller.abort(); if (handle) void handle.forceTerminate?.().catch(() => undefined) }
    const scheduleExpiry = () => { clearTimeout(expiry); expiry = setTimeout(()=>{interruption="lease-expired";stop()}, Math.max(1, Date.parse(lease.payload.expiresAt) - this.now())) }
    let validation='access'
    const check = async (): Promise<NativeCodexDeviceBinding> => {
      controller.signal.throwIfAborted()
      this.verify(lease)
      validation='access'
      const current = structuredClone(await bounded(this.options.binding(structuredClone(lease.payload), controller.signal)))
      controller.signal.throwIfAborted()
      this.verify(lease)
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
      if(baseline && (baseline.workspaceGrantId!==current.workspaceGrantId || baseline.launchEnvironment!==current.launchEnvironment)) throw new Error('Native launch scope changed.')
      const canonical = await bounded(realpath(current.workspace))
      if (canonical !== resolve(current.workspace) || workspace && workspace !== canonical) throw new Error('Native workspace identity changed.')
      controller.signal.throwIfAborted()
      workspace = canonical
      return structuredClone(current)
    }
    // Retry only local resource contention, before a worker or CLI can be started.
    // Every check goes through the original lease, grant and path validation.
    const preflight = async () => {
      try { return await check() }
      catch(error) {
        const cause=error as NodeJS.ErrnoException & {errcode?:number}
        const busy=['EAGAIN','EBUSY','EINTR','SQLITE_BUSY','SQLITE_LOCKED'].includes(cause?.code??'')
          || cause?.code==='ERR_SQLITE_ERROR' && (cause.errcode===5||cause.errcode===6)
        if(!busy)throw error
        await delay(100,undefined,{signal:controller.signal})
        return check()
      }
    }
    let authorizedLaunch: NativeCodexDeviceBinding | undefined
    const authorize: CodexRuntimeOptions['authorize'] = async (scope, action, signal, approval) => {
      signal.throwIfAborted()
      const verified = await check()
      if (scope.workspace !== workspace || scope.agentId !== grant.agentId || scope.systemSessionId !== grant.systemSessionId) throw new Error('Native driver scope mismatch.')
      if (action==='create'||action==='resume') authorizedLaunch=verified
      if (action==='turn') modelDispatched=true
      if (action === 'approval') {
        if (!approval || approval.params.networkApprovalContext || approval.params.additionalPermissions) throw new Error('Native grant cannot expand network or filesystem scope.')
        if (approval.method === 'item/commandExecution/requestApproval') {
          const cwd = approval.params.cwd ?? approval.item.cwd
          if (typeof cwd !== 'string' || !isAbsolute(cwd) || !inside(workspace!, await bounded(realpath(cwd)))) throw new Error('Native command left the workspace.')
        } else {
          const changes = approval.item.changes
          if (grant.permissionMode !== 'workspace-write' || !Array.isArray(changes) || !changes.length
            || changes.some(change => !change || typeof change.path !== 'string' || !inside(workspace!, resolve(workspace!, change.path)))) throw new Error('Native file change exceeds its grant.')
        }
      }
      signal.throwIfAborted()
    }
    const done = Promise.resolve().then(async (): Promise<RuntimeTurnResult> => {
      let result: RuntimeTurnResult = { outputText: '', error: 'Native execution did not complete.' }
      let outcome: NativeAttemptOutcome = 'failed'
      let phase = 'binding validation'
      try {
        input.emit({ type: 'run.started', runId: grant.runId, source: grant.harness, payload: { task: input.query } })
        try { baseline = await preflight() }
        catch(error) {
          for(const idle of this.idle.values())if(idle.agent===grant.agentId)void this.retire(idle)
          throw error
        }
        // Local consent and proxy changes restart the worker without discarding the saved conversation.
        const launchScope=JSON.stringify([baseline.workspaceGrantId,baseline.launchEnvironment])
        const key=this.options.journal.sessionKey(grant,workspace!)
        phase = 'worker-quarantined'
        for(const idle of this.idle.values()){
          if((idle.key!==key||idle.launchScope!==launchScope) && (idle.workspace===workspace||idle.agent===grant.agentId)) await bounded(this.retire(idle))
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
        // The original client may append turns after every handoff. Reopen disk state on the next send.
        if(this.options.idleMs&&!history){
          resident=this.idle.get(key)
          if(resident)this.detach(resident)
          else resident={key,launchScope,agent:grant.agentId,workspace:workspace!,created:this.now(),claude:{}}
        }
        if (grant.harness === 'claude-code') {
          if (!this.options.claude || !input.approvals || grant.runId.startsWith('native-compact-')) throw new Error('Claude Code task unavailable.')
          phase = 'Claude Code execution'
          const previousWorker=resident?.claude.worker
          const outputText = await this.options.claude({ resident:resident?.claude, previous:session.reference,
            saveSession:saveReference, binding: baseline, grant, query: input.query, signal: controller.signal,
            approvals: input.approvals, check, emit: input.emit, writing: () => { modelDispatched = true } })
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
          driver = new CodexRuntimeDriver({
            connectionId: grant.connectionId, ownerId: String(grant.ownerUserId), hostId: grant.nodeId,
            permissionMode: grant.permissionMode, permissionProfile: { id: grant.permissionProfileId, digest: grant.permissionProfileDigest },
            history,model: grant.nativeModelId, instructions: baseline.instructions, approvals: this.options.approvals,
            currentApprovals:()=>{if(!gate.current)throw Error('Idle Codex session');return gate.current.approvals},
            controlTimeoutMs: timeoutMs, startupTimeoutMs: startupMs, authorize:async(...args)=>{
              if(!gate.current)throw Error('Idle Codex session')
              await gate.current.authorize(...args)
            },
            open: async (_scope, handlers, signal) => {
              // The driver calls open immediately after create/resume authorization.
              // Consume that exact decision once instead of repeating the Hub lookup.
              const binding = authorizedLaunch
              authorizedLaunch=undefined
              controller.signal.throwIfAborted()
              this.verify(lease)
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
            ...(session.reference ? { runtimeSession: session.reference } : {}),
          })
          if(resident&&owned){
            resident.codex={driver,owned,reference,gate}
            this.observe(resident,owned.exited)
          }
          saveReference(reference)
          }
          phase = 'turn authorization'
          // submit/compact authorizes this turn immediately before sending it.
          controller.signal.throwIfAborted()
          this.verify(lease)
          if (cancelRequested) throw new Error('Native startup was cancelled.')
          handle = compact ? driver.startCompaction(reference) : driver.submit(reference, { query: input.query })
          phase = 'execution'
          if (controller.signal.aborted) await handle.forceTerminate?.()
          for await (const event of handle.events) {
            if (event.type === 'tool_started' || event.type === 'tool_call') toolEffects = true
            if (event.type === 'tool_result' && event.isError) toolError = true
            if (['run.completed', 'run.failed', 'run.cancelled'].includes(event.type)) { terminal = event; continue }
            if (event.type === 'run.started') continue
            // Expose the Hub task identity, never the driver's private per-turn UUID.
            input.emit({ ...event, runId: grant.runId })
          }
          result = await handle.result
          outcome = !modelDispatched && terminal?.type==='run.failed' ? 'failed'
            : !authorityLost && terminal?.type === 'run.completed' && !result.error && !toolError ? 'completed'
            : !authorityLost && terminal?.type === 'run.cancelled' && !toolEffects ? 'cancelled' : 'unknown'
        }
      } catch (error) {
        outcome = modelDispatched ? 'unknown' : cancelRequested && !authorityLost ? 'cancelled' : 'failed'
        result = { outputText: '', error: !modelDispatched&&error instanceof ClaudeSessionConflict?error.message:
          phase==='binding validation'?'Native preflight failed: '+(error instanceof Error&&error.message==='Native host operation timed out.'?'timeout':validation):
          phase==='worker-quarantined'?'Native worker quarantined':'Native ' + phase + ' failed; no automatic replay.' }
      } finally {
        settled=true
        clearTimeout(expiry); clearInterval(watcher)
        if(resident?.codex)resident.codex.gate.current=undefined
        const hasWorker=resident&&(resident.codex||resident.claude.worker)
        const keep=hasWorker&&outcome==='completed'&&!authorityLost&&!cancelRequested&&!controller.signal.aborted&&!resident!.dead
        if(keep)owned=undefined
        controller.abort()
        try {
          if(!keep){
            if(resident&&hasWorker)await bounded(this.retire(resident))
            else { if(driver&&reference)await driver.closeSession(reference);if(owned)await bounded(owned.stop()) }
          }
        }
        catch { outcome = 'unknown'; result = { ...result, error: 'Native process termination was not confirmed.' } }
        if (launchPending) outcome = 'unknown'
        try {
          if (claimed) this.options.journal.finish(grant.runId, outcome)
          else if (phase==='binding validation' && !modelDispatched && !launchPending && (outcome==='failed'||outcome==='cancelled'))
            this.options.journal.rejectBeforeStart(grant,outcome)
        }
        catch { outcome = 'unknown'; result = { ...result, error: 'Native attempt journal could not confirm completion.' } }
        finally {
          if(keep&&resident&&(outcome!=='completed'||!this.park(resident,grant)))await this.retire(resident).catch(()=>undefined)
          this.active.delete(grant.runId)
        }
      }
      if (outcome === 'unknown') {
        // Persist only a bounded diagnostic category. CLI errors may contain user data.
        const reason = authorityLost ? interruption : cancelRequested ? 'cancelled' : toolError ? 'tool-error'
          : terminal?.type==='run.failed' ? 'runtime-failed' : 'unconfirmed'
        result = { ...result, error: 'Native review required: '+reason }
      }
      if (outcome === 'completed' && terminal?.type === 'run.completed') input.emit({ ...terminal, runId: grant.runId })
      else if (outcome === 'cancelled') { result = { outputText: result.outputText, ...(reference ? { runtimeSessionId: reference.id } : {}) }; input.emit({ type: 'run.cancelled', runId: grant.runId, source: grant.harness, reason: 'Native task cancelled.' }) }
      else input.emit({ type: 'run.failed', runId: grant.runId, source: grant.harness, message: result.error || 'Native execution failed.', code: 'native_host_failed', retryable: false })
      return result
    })
    this.active.set(grant.runId, { abort: stop, done })
    scheduleExpiry()
    const watcher = setInterval(() => {
      // The initial check is already bounded. Avoid a competing check on cold startup.
      if (!baseline || checking || controller.signal.aborted) return
      checking = true
      void check().catch(error=>{
        if(!controller.signal.aborted)interruption=error instanceof Error&&error.message==='Native host operation timed out.'?'check-timeout':'check-failed'
        stop()
      }).finally(() => { checking = false })
    }, this.options.checkIntervalMs ?? 1500)
    return {
      runId: grant.runId, result: done,
      renew: value => {
        if (controller.signal.aborted || !this.active.has(grant.runId)) throw new Error('Native task is no longer renewable.')
        this.verify(lease) // An expired lease cannot be revived.
        const next = this.verify(value)
        if (nativeRuntimeGrantBoundary(next.payload) !== boundary || Date.parse(next.payload.issuedAt) < Date.parse(lease.payload.issuedAt) || Date.parse(next.payload.expiresAt) <= Date.parse(lease.payload.expiresAt)) throw new Error('Native renewal changed scope or did not extend authority.')
        lease = next; scheduleExpiry()
      },
      cancel: async () => { if(settled)return; cancelRequested = true; if (handle) await handle.cancel(); else controller.abort(); await done },
      steer: async message => { if (settled || !handle || !reference || !driver || cancelRequested) throw new Error('Native task is not ready for steering.'); await driver.sendMessage(reference, handle.runId, message, 'steer') },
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
