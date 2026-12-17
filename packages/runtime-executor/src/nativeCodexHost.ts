import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { ApprovalService, NativeRuntimeRunGrant, RuntimeStreamEvent, RuntimeSubmitHandle, RuntimeTurnResult, SignedNativeRuntimeRunGrant } from '@synbeat/types'
import { nativeRuntimeGrantBoundary, nativeRuntimeInstructionsDigest, nativeRuntimeRequestDigest, verifyNativeRuntimeRunGrant } from '@synbeat/security'
import { CodexRuntimeDriver, StdioCodexClient, type CodexOwnedProcess, type CodexRuntimeOptions } from '@synbeat/harness/native-codex'
import { NativeCodexJournal, type NativeAttemptOutcome } from './nativeCodexJournal.js'

/** Read by trusted device code from current binding, consent and installation state.
 * Neither a renderer payload nor a saved setup probe is an attestation. */
export interface NativeCodexDeviceBinding {
  connectionId: string
  bindingRevision: number
  credentialGeneration: number
  agentId: string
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
  now?: () => number
  checkIntervalMs?: number
  controlTimeoutMs?: number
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
  constructor(options: NativeCodexHostOptions) {
    if (!options.publicKey || !options.identity.nodeEpoch) throw new Error('Native execution requires a verified device login.')
    for (const timeout of [options.checkIntervalMs ?? 1500, options.controlTimeoutMs ?? 10_000]) if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 10_000) throw new Error('Invalid native host deadline.')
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
    const bounded = async <T>(operation: Promise<T>): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try { return await Promise.race([operation, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Native host operation timed out.')), timeoutMs) })]) }
      finally { clearTimeout(timer) }
    }
    let driver: CodexRuntimeDriver | undefined, handle: RuntimeSubmitHandle | undefined, owned: CodexOwnedProcess | undefined
    let reference: Awaited<ReturnType<CodexRuntimeDriver['createSession']>> | undefined
    let workspace: string | undefined, baseline: NativeCodexDeviceBinding | undefined
    let expiry: ReturnType<typeof setTimeout> | undefined
    let checking = false, authorityLost = false, cancelRequested = false, claimed = false, modelDispatched = false, launchPending = false
    let terminal: RuntimeStreamEvent | undefined, toolEffects = false, toolError = false
    controller.signal.addEventListener('abort', () => { if (owned) void owned.stop().catch(() => undefined) }, { once: true })
    const stop = () => { authorityLost = true; controller.abort(); if (handle) void handle.forceTerminate?.().catch(() => undefined) }
    const scheduleExpiry = () => { clearTimeout(expiry); expiry = setTimeout(stop, Math.max(1, Date.parse(lease.payload.expiresAt) - this.now())) }
    const check = async (): Promise<NativeCodexDeviceBinding> => {
      controller.signal.throwIfAborted()
      this.verify(lease)
      const current = structuredClone(await bounded(this.options.binding(structuredClone(lease.payload), controller.signal)))
      controller.signal.throwIfAborted()
      this.verify(lease)
      const fields = ['connectionId', 'bindingRevision', 'credentialGeneration', 'agentId', 'workspaceRef', 'permissionMode', 'runtimeVersion', 'binaryDigest', 'permissionProfileId', 'permissionProfileDigest', 'nativeModelId'] as const
      if (!current.enabled || fields.some(key => current[key] !== grant[key]) || nativeRuntimeInstructionsDigest(current.instructions) !== grant.instructionsDigest || !isAbsolute(current.workspace)) throw new Error('Native binding, runtime or workspace consent changed.')
      const canonical = await bounded(realpath(current.workspace))
      if (canonical !== resolve(current.workspace) || workspace && workspace !== canonical) throw new Error('Native workspace identity changed.')
      controller.signal.throwIfAborted()
      workspace = canonical
      return structuredClone(current)
    }
    const authorize: CodexRuntimeOptions['authorize'] = async (scope, action, signal, approval) => {
      signal.throwIfAborted()
      await check()
      if (scope.workspace !== workspace || scope.agentId !== grant.agentId || scope.systemSessionId !== grant.systemSessionId) throw new Error('Native driver scope mismatch.')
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
        input.emit({ type: 'run.started', runId: grant.runId, source: 'codex', payload: { task: input.query } })
        baseline = await check()
        phase = 'journal claim'
        const session = this.options.journal.claim(grant, workspace!)
        claimed = true
        const compact=grant.runId.startsWith('native-compact-')
        if(compact&&(!session.reference||input.query!=='/compact'))throw new Error('Native compaction needs the original thread.')
        driver = new CodexRuntimeDriver({
          connectionId: grant.connectionId, ownerId: String(grant.ownerUserId), hostId: grant.nodeId,
          permissionMode: grant.permissionMode, permissionProfile: { id: grant.permissionProfileId, digest: grant.permissionProfileDigest },
          model: grant.nativeModelId, instructions: baseline.instructions, approvals: input.approvals ?? this.options.approvals,
          controlTimeoutMs: timeoutMs, authorize,
          open: async (_scope, handlers, signal) => {
            const binding = await check()
            launchPending = true
            const starting = this.options.launch(binding, structuredClone(lease.payload), AbortSignal.any([controller.signal, signal]))
            // If a timed-out launcher returns late, still terminate its owned process tree.
            let accepted = true
            void starting.then(child => {
              launchPending = false
              if (!accepted || controller.signal.aborted || signal.aborted) return child.stop()
            }, () => { launchPending = false }).catch(() => undefined)
            try {
              const child = await bounded(starting)
              if (controller.signal.aborted || signal.aborted) { await child.stop(); throw new Error('Native startup was cancelled.') }
              let stopping: Promise<void> | undefined
              owned = { ...child, stop: () => stopping ??= child.stop() }
              return new StdioCodexClient(owned, handlers, timeoutMs)
            } catch (error) { accepted = false; throw error }
          },
        })
        phase = 'runtime startup'
        reference = await driver.createSession({
          systemSessionId: grant.systemSessionId, workspace,
          agentConfig: { id: grant.agentId, name: 'Native Agent', harnessKind: 'codex', harnessConfig: { kind: 'codex' }, llmProvider: '', llmModel: '', capabilities: [], createdBy: String(grant.ownerUserId), createdAt: grant.issuedAt },
          ...(session.reference ? { runtimeSession: session.reference } : {}),
        })
        this.options.journal.saveSession(grant, session.sessionKey, reference)
        phase = 'turn authorization'
        await check()
        if (cancelRequested) throw new Error('Native startup was cancelled.')
        handle = compact ? driver.startCompaction(reference) : driver.submit(reference, { query: input.query })
        phase = 'execution'
        modelDispatched = true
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
        outcome = !authorityLost && terminal?.type === 'run.completed' && !result.error && !toolError ? 'completed'
          : !authorityLost && terminal?.type === 'run.cancelled' && !toolEffects ? 'cancelled' : 'unknown'
      } catch {
        outcome = modelDispatched ? 'unknown' : cancelRequested && !authorityLost ? 'cancelled' : 'failed'
        result = { outputText: '', error: 'Native ' + phase + ' failed; no automatic replay.' }
      } finally {
        clearTimeout(expiry); clearInterval(watcher); controller.abort()
        try { if (driver && reference) await driver.closeSession(reference); if (owned) await bounded(owned.stop()) }
        catch { outcome = 'unknown'; result = { ...result, error: 'Native process termination was not confirmed.' } }
        if (launchPending) outcome = 'unknown'
        try { if (claimed) this.options.journal.finish(grant.runId, outcome) }
        catch { outcome = 'unknown'; result = { ...result, error: 'Native attempt journal could not confirm completion.' } }
        finally { this.active.delete(grant.runId) }
      }
      if (outcome === 'unknown') result = { ...result, error: 'Native tool effects or process termination require review; no automatic replay.' }
      if (outcome === 'completed' && terminal?.type === 'run.completed') input.emit({ ...terminal, runId: grant.runId })
      else if (outcome === 'cancelled') { result = { outputText: result.outputText, ...(reference ? { runtimeSessionId: reference.id } : {}) }; input.emit({ type: 'run.cancelled', runId: grant.runId, source: 'codex', reason: 'Native task cancelled.' }) }
      else input.emit({ type: 'run.failed', runId: grant.runId, source: 'codex', message: result.error || 'Native execution failed.', code: 'native_host_failed', retryable: false })
      return result
    })
    this.active.set(grant.runId, { abort: stop, done })
    scheduleExpiry()
    const watcher = setInterval(() => {
      if (checking || controller.signal.aborted) return
      checking = true
      void check().catch(stop).finally(() => { checking = false })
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
      cancel: async () => { cancelRequested = true; if (handle) await handle.cancel(); else controller.abort(); await done },
      steer: async message => { if (!handle || !reference || !driver || cancelRequested) throw new Error('Native task is not ready for steering.'); await driver.sendMessage(reference, handle.runId, message, 'steer') },
    }
  }
  async close() {
    this.closed = true
    const current = [...this.active.values()]
    for (const run of current) run.abort()
    await Promise.allSettled(current.map(run => run.done))
  }
}
