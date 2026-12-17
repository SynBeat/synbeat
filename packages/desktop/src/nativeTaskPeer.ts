import type { ApprovalService, ExecutionNodeRegistration, NativeRuntimeConfiguration, NativeRuntimeSelection, NativeRuntimeTask, NativeRuntimeTaskContent, NativeRuntimeTaskView, NativeRuntimeTaskDelivery, NativeRuntimeTaskPoll, RuntimeStreamEvent, SignedNativeRuntimeRunGrant } from '@synbeat/types'
import { LocalRuntimeApprovals } from './localToolApprovals.js'
import { emptyNativeTaskContent, presentNativeTaskEvent } from './nativeTaskContent.js'
import { nativeRuntimeGrantBoundary, nativeRuntimeRequestDigest, verifyNativeRuntimeRunGrant } from '@synbeat/security'
import { NativeTaskReceipts, type NativeTaskOutcome } from './nativeTaskReceipts.js'

export interface NativeTaskHostRun {
  runId: string
  result: Promise<unknown>
  renew(grant: SignedNativeRuntimeRunGrant): void
  cancel(): Promise<void>
}
/** Trusted main-process adapter. The launcher enforces lease expiry, keeps native credentials
 * on the host, and acquires the shared directory lease under the disclosed native policy. */
export interface NativeTaskHost {
  /** Rechecks local installation, consent and platform support; never uses renderer configuration. */
  prepare?(selection: NativeRuntimeSelection, signal: AbortSignal): Promise<NativeRuntimeConfiguration>
  start(input: { grant: SignedNativeRuntimeRunGrant; query: string; approvals: ApprovalService; emit(event: RuntimeStreamEvent): void }): NativeTaskHostRun
  /** Read the durable host journal after result settles; result text cannot prove success. */
  outcome(runId: string): NativeTaskOutcome | undefined
  /** Recover interrupted attempts conservatively; unknown work keeps its review lock. */
  recoverStopped(): Promise<void>
  /** Close owned transports under the platform's disclosed stop policy. Detached Unix
   * background processes are outside the native connection's cleanup guarantee. */
  close(): Promise<void>
}
export type NativeTaskHostFactory = (registration: ExecutionNodeRegistration, signal: AbortSignal) => Promise<NativeTaskHost>
export interface NativeTaskPeer {
  connected(registration: ExecutionNodeRegistration, send: (suffix: string, body: unknown) => Promise<unknown>): Promise<void>
  pollInput(): NativeRuntimeTaskPoll | undefined
  accept(deliveries: NativeRuntimeTaskDelivery[], busyAgents?: string[]): void
  busyAgents(): string[]
  blocks(agentId: string, workspaceRef: string): boolean
  close(): Promise<void>
}
type Presentation = { content: NativeRuntimeTaskContent; approvals: LocalRuntimeApprovals; dirty: boolean; sealed: boolean }
type Active = { task: NativeRuntimeTask; grant: SignedNativeRuntimeRunGrant; run: NativeTaskHostRun; done: Promise<void>; stopping: boolean; uncertain: boolean; settled: boolean; presentation: Presentation }
const states = ['queued','running','cancelling','completed','failed','cancelled','unknown']
const terminal = (state: string) => ['completed','failed','cancelled','unknown'].includes(state)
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
  private readonly preparations = new Map<string, { selection: NativeRuntimeSelection; refreshed: number }>()
  private refreshing = false
  private canReport = false
  constructor(private readonly receipts: NativeTaskReceipts, private readonly input: {
    organizationId: string; publicUserId: string; openHost: NativeTaskHostFactory
    permissionMode?(agentId:string,sessionId:string):'request'|'full'
    busyAgents?(): string[]
    emit?(task: NativeRuntimeTask, event: RuntimeStreamEvent): void
    now?(): number
    controlTimeoutMs?: number
  }) {
    if (!Number.isSafeInteger(input.controlTimeoutMs ?? 10_000) || (input.controlTimeoutMs ?? 10_000) < 1 || (input.controlTimeoutMs ?? 10_000) > 10_000) throw new Error('Invalid native peer deadline.')
  }
  private now() { return this.input.now?.() ?? Date.now() }
  private async bounded<T>(operation: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try { return await Promise.race([operation, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Native device operation timed out.')), this.input.controlTimeoutMs ?? 10_000) })]) }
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
        for (const active of this.active.values()) if (Date.parse(active.grant.payload.expiresAt) <= this.now()) { active.uncertain = true; this.stop(active) }
        for (const active of this.active.values()) {
          try { this.savePresentation(active) } catch { active.uncertain = true; this.stop(active) }
        }
        void this.flush().catch(() => undefined)
        void this.refreshConfigurations()
      }, 1200)
      this.timer.unref?.()
      void this.flush().catch(() => undefined)
    } catch (error) { this.abort.abort(); await this.bounded(this.host?.close() ?? Promise.resolve()).catch(() => undefined); throw error }
  }
  pollInput(): NativeRuntimeTaskPoll | undefined { return this.ready && !this.closing ? { version: 1, active: [...this.active.keys()] } : undefined }
  get nodeId() { return this.ready && !this.closing ? this.registration?.nodeId : undefined }
  async prepare(selection: NativeRuntimeSelection) {
    if (!this.ready || this.closing || !this.host?.prepare || !this.send) throw new Error('此设备尚无通过验收的原生启动器。')
    const copy = structuredClone(selection)
    const configuration = await this.bounded(this.host.prepare(copy, this.abort.signal))
    this.abort.signal.throwIfAborted()
    await this.bounded(this.send('/native-configurations', { version: 1, ...copy, configuration }))
    this.abort.signal.throwIfAborted()
    const key = JSON.stringify([copy.agentId, copy.sessionId])
    if (!this.preparations.has(key) && this.preparations.size >= 32) {
      const idle = [...this.preparations].find(([, item]) => ![...this.active.values()].some(active => active.task.agentId === item.selection.agentId && active.task.sessionId === item.selection.sessionId))
      if (idle) this.preparations.delete(idle[0])
      else throw new Error('本机原生任务过多，请稍后重试。')
    }
    this.preparations.set(key, { selection: copy, refreshed: this.now() })
  }
  private async refreshConfigurations() {
    if (this.refreshing || !this.ready || this.closing) return
    this.refreshing = true
    try {
      for (const [key, item] of this.preparations) {
        if (this.now() - item.refreshed < 15_000) continue
        // Keep an initial publication alive long enough for its first claim; idle selections expire.
        if (![...this.active.values()].some(active => active.task.agentId === item.selection.agentId && active.task.sessionId === item.selection.sessionId)) {
          this.preparations.delete(key); continue
        }
        try { await this.prepare(item.selection) }
        catch {
          this.preparations.delete(key)
          for (const active of this.active.values()) if (active.task.agentId === item.selection.agentId && active.task.sessionId === item.selection.sessionId) { active.uncertain = true; this.stop(active) }
        }
      }
    } finally { this.refreshing = false }
  }
  busyAgents() { return this.receipts.busyAgents() }
  blocks(agentId: string, workspaceRef: string) { return this.receipts.blocks(agentId, workspaceRef) }
  private verify(grant: SignedNativeRuntimeRunGrant, metadata: NativeRuntimeTask) {
    const registration = this.registration!, identity = registration.nativeIdentity!
    if (!verifyNativeRuntimeRunGrant(grant, registration.publicKey, this.now())) throw new Error('Invalid native task lease.')
    const g = grant.payload
    if (g.organizationId !== identity.organizationId || g.ownerUserId !== identity.ownerUserId || g.nodeId !== registration.nodeId || g.nodeEpoch !== registration.epoch
      || g.runId !== metadata.id || g.agentId !== metadata.agentId || g.systemSessionId !== metadata.sessionId || g.connectionId !== metadata.connectionId || g.nodeId !== metadata.nodeId || g.workspaceRef !== metadata.workspaceRef) throw new Error('Native task scope mismatch.')
    const old = this.receipts.get(g.runId)
    if (old && old.boundary !== nativeRuntimeGrantBoundary(g)) throw new Error('Native task boundary changed.')
  }
  accept(deliveries: NativeRuntimeTaskDelivery[], busyAgents: string[] = []) {
    if (!this.ready || this.closing) return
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
        if (!item || terminal(item.task.state)) { active.uncertain = true; this.stop(active); continue }
        if (item.task.state === 'cancelling') { this.stop(active); continue }
        if (item.task.state !== 'running') throw new Error('Native task regressed.')
        if (item.renewal && !active.stopping) {
          const previous = active.grant.payload, next = item.renewal.payload
          if (next.issuedAt > previous.issuedAt && next.expiresAt > previous.expiresAt) { active.run.renew(item.renewal); active.grant = item.renewal }
          else if (next.issuedAt > previous.issuedAt || next.expiresAt > previous.expiresAt) throw new Error('Native lease cannot shrink.')
        }
      }
      for (const item of batch) {
        if (item.task.state === 'unknown' && this.receipts.get(item.task.id)) this.receipts.requireReview(item.task.id)
        if (!this.ready || !item.start || this.active.has(item.task.id)) continue
        const claimed = this.receipts.claim(item.start.grant.payload, item.task, this.active.size >= 16 || [...busyAgents, ...(this.input.busyAgents?.() ?? [])].includes(item.task.agentId))
        if (!claimed.fresh || claimed.receipt.state !== 'claimed') continue
        const presentation: Presentation = { content: emptyNativeTaskContent(), approvals: new LocalRuntimeApprovals(item.task.sessionId,()=>this.input.permissionMode?.(item.task.agentId,item.task.sessionId)??'request'), dirty: false, sealed: false }
        try {
          const run = this.host!.start({ ...item.start, approvals: presentation.approvals, emit: event => {
            if (presentation.sealed || event.runId !== item.task.id) return
            presentNativeTaskEvent(presentation.content, event); presentation.dirty = true
            if (!this.closing) this.input.emit?.(structuredClone(item.task), event)
          } })
          const active: Active = { task: item.task, grant: item.start.grant, run, done: Promise.resolve(), stopping: false, uncertain: false, settled: false, presentation }
          this.active.set(item.task.id, active)
          active.done = Promise.resolve(run.result).then(() => this.finish(active), () => this.finish(active)).catch(() => { this.ready = false })
          if (run.runId !== item.task.id) { active.uncertain = true; this.stop(active) }
        } catch {
          presentation.sealed = true; presentation.approvals.revoke()
          this.receipts.finish(item.task.id, 'unknown')
          this.ready = false; this.abort.abort()
          for (const active of this.active.values()) { active.uncertain = true; this.stop(active) }
          void this.bounded(this.host!.close()).catch(() => undefined)
        }
      }
      void this.flush().catch(() => undefined)
    } catch (error) {
      for (const active of this.active.values()) { active.uncertain = true; this.stop(active) }
      throw error
    }
  }
  private stop(active: Active) {
    if (active.stopping || active.settled) return
    active.stopping = true
    active.presentation.approvals.revoke()
    void this.bounded(Promise.resolve().then(() => active.run.cancel())).catch(() => { active.uncertain = true })
  }
  private finish(active: Active) {
    if (active.settled) return
    active.presentation.sealed = true; active.presentation.approvals.revoke()
    this.savePresentation(active)
    let outcome: NativeTaskOutcome = 'unknown'
    try {
      const recorded = this.host!.outcome(active.task.id)
      if (!active.uncertain && recorded && terminal(recorded)) outcome = recorded
    } catch { /* No durable host outcome. */ }
    this.receipts.finish(active.task.id, outcome)
    active.settled = true
    this.active.delete(active.task.id)
    if (!this.closing) void this.flush().catch(() => undefined)
  }
  private savePresentation(active: Active) {
    if (!active.presentation.dirty) return
    this.receipts.saveContent(active.task.id, active.presentation.content)
    active.presentation.dirty = false
  }
  async views(agentId: string, sessionId: string): Promise<NativeRuntimeTaskView[]> {
    const views = this.receipts.views(agentId, sessionId)
    for (const view of views) {
      const active = this.active.get(view.task.id)
      if (!active) continue
      view.content = structuredClone(active.presentation.content)
      if (active.stopping) view.task.state = 'cancelling'
      if (!this.closing && !active.stopping && !active.settled && Date.parse(active.grant.payload.expiresAt) > this.now()) {
        view.controllable = true
        view.approvals = structuredClone(await active.presentation.approvals.getPendingRequests(sessionId))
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
    if (active.stopping || Date.parse(active.grant.payload.expiresAt) <= this.now() || !requests.some(request => request.id === requestId)
      || !active.presentation.approvals.decide(requestId, digest, decision)) throw new Error('Native approval is stale.')
  }
  cancel(agentId: string, sessionId: string, id: string) { this.stop(this.current(agentId, sessionId, id)) }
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
        const response = await this.bounded(this.send('/native-tasks/' + encodeURIComponent(receipt.id) + '/report', { version: 1, outcome: receipt.state })) as NativeRuntimeTask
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
    await this.bounded(this.connecting ?? Promise.resolve()).catch(() => undefined)
    for (const active of this.active.values()) this.stop(active)
    let failed = false
    try { await this.bounded(this.host?.close() ?? Promise.resolve()) } catch { failed = true }
    try { await this.bounded(Promise.all([...this.active.values()].map(active => active.done))) } catch { failed = true }
    for (const active of this.active.values()) { active.uncertain = true; this.finish(active); failed = true }
    if (failed) throw new Error('Native processes did not confirm shutdown; affected tasks require review.')
  }
}
