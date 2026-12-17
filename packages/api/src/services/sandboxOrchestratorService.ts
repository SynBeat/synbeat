import { getDatabase, runGrants, runs, sandboxInstances, sandboxRunBindings, workspaceRunLeases } from '@synbeat/core'
import { and, eq, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import type { SandboxExit, SandboxHandle, SandboxLaunchSpec, SandboxProtocolChannel, SandboxProvider, SandboxToolChannel, SandboxToolRun } from '../worker/sandboxProvider.js'
import { validateSandboxLaunchSpec } from '../worker/sandboxProvider.js'
import { canonicalJson, toolEnvironmentBoundary } from '@synbeat/security'
import { WorkspaceRunLeaseService } from './workspaceRunLeaseService.js'

const ACTIVE_STATES = new Set(['provisioning', 'starting', 'running', 'idle', 'awaiting_approval', 'stopping'])
const RECONCILABLE_STATES = new Set([...ACTIVE_STATES, 'orphaned'])

export interface SandboxInstanceRef {
  id: string
  runId: string
  attempt: number
  provider: string
  backendRef: string
  state: string
}

export interface SandboxOrchestratorOptions {
  env?: NodeJS.ProcessEnv
  clock?: () => Date
  heartbeatTimeoutMs?: number
  workerId?: string
  providerOperationTimeoutMs?: number
}

function errorCode(error: unknown, fallback: string): string {
  const name = error instanceof Error ? error.name : ''
  return `${fallback}${name ? `:${name}` : ''}`.slice(0, 120)
}

/**
 * Trusted manager-side state machine. It records external side effects before
 * and after every Provider operation, and always attempts backend cleanup.
 */
export class SandboxOrchestratorService {
  private readonly toolServedRuns = new Map<string, string>()
  private readonly toolChannels = new Map<string, SandboxToolChannel>()
  private readonly toolSpecs = new Map<string, SandboxLaunchSpec>()
  private toolAcquisitions: Promise<unknown> = Promise.resolve()
  private toolFingerprint(spec: SandboxLaunchSpec): string {
    return canonicalJson({ boundary: toolEnvironmentBoundary(spec.grant.payload), image: spec.image,
      workspace: spec.workspaceSource, team: spec.teamWorkspaceSource, inputs: spec.workInputSource, skills: spec.skillSources })
  }
  private readonly handles = new Map<string, SandboxHandle>()
  private readonly monitors = new Map<string, Promise<SandboxExit>>()
  private readonly terminationReasons = new Map<string, string>()
  private readonly completedExits = new Map<string, SandboxExit>()
  private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly env: NodeJS.ProcessEnv
  private readonly clock: () => Date
  private readonly heartbeatTimeoutMs: number
  private readonly workerId: string
  private readonly providerOperationTimeoutMs: number
  private readonly leases: WorkspaceRunLeaseService

  constructor(
    private readonly provider: SandboxProvider,
    private readonly db: ReturnType<typeof getDatabase> = getDatabase(),
    options: SandboxOrchestratorOptions = {},
  ) {
    this.env = options.env ?? process.env
    this.clock = options.clock ?? (() => new Date())
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 120_000
    this.workerId = options.workerId ?? String(this.env.SYNBEAT_WORKER_ID || 'sandbox-manager')
    this.providerOperationTimeoutMs = options.providerOperationTimeoutMs ?? 30_000
    this.leases = new WorkspaceRunLeaseService(this.db, this.clock)
  }

  private authorize(spec: SandboxLaunchSpec): void {
    const now = this.clock()
    validateSandboxLaunchSpec(spec, this.env, now)
    const grant = spec.grant.payload
    const persistedGrant = this.db.select().from(runGrants).where(and(
      eq(runGrants.organizationId, grant.organizationId),
      eq(runGrants.runId, grant.runId),
    )).get()
    if (!persistedGrant || persistedGrant.status !== 'issued'
      || persistedGrant.payloadDigest !== spec.grant.payloadDigest
      || persistedGrant.signature !== spec.grant.signature) {
      throw new Error('RunGrant is not an active Hub-issued grant.')
    }
    const run = this.db.select().from(runs).where(and(
      eq(runs.organizationId, grant.organizationId),
      eq(runs.id, grant.runId),
    )).get()
    if (!run || run.sessionId !== grant.systemSessionId || run.workspaceId !== grant.workspaceId || run.attempt !== grant.attempt || run.state !== 'running') {
      throw new Error('Runtime Run is not eligible for sandbox launch.')
    }
    const existing = this.db.select().from(sandboxInstances).where(and(
      eq(sandboxInstances.organizationId, grant.organizationId),
      eq(sandboxInstances.runId, grant.runId),
      eq(sandboxInstances.attempt, grant.attempt),
    )).get()
    if (existing) throw new Error(`Sandbox instance already exists for Run attempt: ${existing.id}`)
    if (this.db.select().from(sandboxRunBindings).where(eq(sandboxRunBindings.runId, grant.runId)).get()) {
      throw new Error('A sandbox already served this Run; ambiguous work must not be replayed.')
    }
  }

  private bindRun(instanceId: string, spec: SandboxLaunchSpec, reused: boolean): void {
    const grant = spec.grant.payload
    this.db.insert(sandboxRunBindings).values({
      runId: grant.runId, organizationId: grant.organizationId, instanceId,
      sessionId: grant.systemSessionId, agentId: grant.agentId,
      policyDigest: spec.grant.payloadDigest, reused, createdAt: this.clock().toISOString(),
    }).run()
  }

  async reuse(instanceId: string, spec: SandboxLaunchSpec): Promise<SandboxInstanceRef> {
    this.authorize(spec)
    const row = this.db.select().from(sandboxInstances).where(eq(sandboxInstances.id, instanceId)).get()
    const grant = spec.grant.payload
    const sourceGrant = row && this.db.select().from(runGrants).where(eq(runGrants.payloadDigest, row.policyDigest)).get()
    const wasTools = Boolean(sourceGrant && JSON.parse(sourceGrant.payloadJson).toolExecution)
    if (wasTools !== Boolean(grant.toolExecution) || wasTools && (!this.toolSpecs.has(instanceId)
      || this.toolFingerprint(this.toolSpecs.get(instanceId)!) !== this.toolFingerprint(spec))) {
      throw new Error('Sandbox isolation boundary changed; a fresh environment is required.')
    }
    const previous = row ? this.db.select().from(sandboxRunBindings).where(eq(sandboxRunBindings.runId, row.runId)).get() : undefined
    if (!row || row.state !== 'idle' || !this.handles.has(instanceId)
      || row.organizationId !== grant.organizationId || row.workspaceId !== grant.workspaceId
      || previous?.sessionId !== grant.systemSessionId || previous?.agentId !== grant.agentId
      || Date.parse(row.expiresAt) <= this.clock().getTime()) throw new Error('Sandbox environment is no longer reusable.')
    this.db.transaction(() => {
      this.leases.releaseForRun(row.organizationId, row.runId)
      this.acquireLease(spec)
      this.bindRun(instanceId, spec, true)
      this.db.update(sandboxInstances).set({
        state: 'running', runId: grant.runId, attempt: grant.attempt, policyDigest: spec.grant.payloadDigest,
        expiresAt: grant.expiresAt, heartbeatAt: this.clock().toISOString(),
      }).where(eq(sandboxInstances.id, instanceId)).run()
    })
    this.scheduleExpiry(instanceId, grant.expiresAt)
    if (grant.toolExecution) {
      try {
        await this.toolChannels.get(instanceId)!.authorize(spec.grant)
        this.toolSpecs.set(instanceId, spec)
      } catch (error) { await this.cancel(instanceId, 'tool_reauthorization_failed'); throw error }
    }
    return { id: instanceId, runId: grant.runId, attempt: grant.attempt, provider: row.provider, backendRef: row.backendRef!, state: 'running' }
  }

  idle(instanceId: string, expiresAt: string, retainLease = true): void {
    const row = this.db.select().from(sandboxInstances).where(eq(sandboxInstances.id, instanceId)).get()
    if (!row || row.state !== 'running') throw new Error('Sandbox exited before it could become idle.')
    this.db.transaction(() => {
      this.db.update(runGrants).set({ status: 'revoked', revokedAt: this.clock().toISOString() })
        .where(and(eq(runGrants.organizationId, row.organizationId), eq(runGrants.runId, row.runId))).run()
      // Retain shared writable mounts' leases because background processes may
      // still write. Private Working Copies / read-only Team projections do
      // not block canonical ChangeSet publication while idle.
      if (retainLease) {
        this.db.update(workspaceRunLeases).set({ expiresAt })
          .where(and(eq(workspaceRunLeases.organizationId, row.organizationId), eq(workspaceRunLeases.runId, row.runId))).run()
      } else this.leases.releaseForRun(row.organizationId, row.runId)
      this.db.update(sandboxInstances).set({ state: 'idle', expiresAt, heartbeatAt: this.clock().toISOString() })
        .where(eq(sandboxInstances.id, instanceId)).run()
    })
    this.scheduleExpiry(instanceId, expiresAt)
    if (this.toolSpecs.has(instanceId)) {
      const watch = setInterval(() => {
        const current = this.db.select().from(sandboxInstances).where(eq(sandboxInstances.id, instanceId)).get()
        if (current?.state !== 'idle' || !this.handles.has(instanceId)) { clearInterval(watch); return }
        try {
          if (this.toolValidity.get(instanceId)?.() === false) throw new Error('Environment authorization changed.')
          this.db.update(sandboxInstances).set({ heartbeatAt: this.clock().toISOString() }).where(eq(sandboxInstances.id, instanceId)).run()
        } catch { clearInterval(watch); void this.cancel(instanceId, 'idle_authorization_changed').catch(() => undefined) }
      }, 2000)
      watch.unref(); this.toolIdleTimers.set(instanceId, watch)
    }
  }

  private acquireLease(spec: SandboxLaunchSpec): void {
    const grant = spec.grant.payload

    this.leases.acquire({
      organizationId: grant.organizationId,
      workspaceId: grant.workspaceId,
      runId: grant.runId,
      workerId: this.workerId,
      // Room Agents have separate writable project folders. Their shared
      // folder permits concurrent collaboration, so it uses a read lease;
      // direct project-root writers retain the exclusive lease.
      leaseType: grant.teamWorkspace ? 'read' : grant.workspace.access === 'write' ? 'write' : 'read',
      expiresAt: grant.expiresAt,
    })
  }

  async launch(spec: SandboxLaunchSpec): Promise<SandboxInstanceRef> {
    this.authorize(spec)
    const now = this.clock()
    const grant = spec.grant.payload
    this.acquireLease(spec)

    const id = randomUUID()
    const nowIso = now.toISOString()
    try {
      this.db.insert(sandboxInstances).values({
        id,
        organizationId: grant.organizationId,
        workspaceId: grant.workspaceId,
        runId: grant.runId,
        attempt: grant.attempt,
        workerId: this.workerId,
        provider: this.provider.kind,
        imageDigest: spec.image,
        state: 'provisioning',
        policyDigest: spec.grant.payloadDigest,
        createdAt: nowIso,
        heartbeatAt: nowIso,
        expiresAt: grant.expiresAt,
      }).run()
    } catch (error) {
      this.leases.releaseForRun(grant.organizationId, grant.runId)
      throw error
    }
    this.db.update(sandboxInstances).set({ state: 'starting' }).where(eq(sandboxInstances.id, id)).run()

    let handle: SandboxHandle
    let launchSettled=false
    const pendingLaunch=Promise.resolve().then(()=>this.provider.launch(id,spec)).then(value=>{launchSettled=true;return value},error=>{launchSettled=true;throw error})
    try {
      handle = await this.providerOperation('launch', pendingLaunch)
      if (!handle.backendRef.trim()) throw new Error('Sandbox Provider returned an empty backend reference.')
    } catch (error) {
      if(!launchSettled){
        this.markOrphaned(id,'launch_unconfirmed')
        // A timeout does not cancel an external create. Keep the directory
        // fenced until that operation settles and its resources are removed.
        void pendingLaunch.then(async late=>{
          await this.providerOperation('late launch cleanup',this.provider.destroy(late.backendRef));this.markDestroyed(id,'late_launch_cleaned')
        },async()=>{
          const ref=await this.providerOperation('late launch lookup',this.provider.lookup(id))
          if(ref)await this.providerOperation('late launch cleanup',this.provider.destroy(ref))
          this.markDestroyed(id,'late_launch_cleaned')
        }).catch(()=>{try{this.markOrphaned(id,'late_cleanup_unconfirmed')}catch{}})
        throw error
      }
      let backendRef:string|null
      try{backendRef=await this.providerOperation('lookup',this.provider.lookup(id))}
      catch(lookupError){this.markOrphaned(id,'launch_lookup_unconfirmed');throw lookupError}
      if (backendRef) {
        try {
          await this.providerOperation('launch cleanup', this.provider.destroy(backendRef))
          this.db.update(sandboxInstances).set({
            state: 'failed', backendRef, failureCode: errorCode(error, 'provider_launch_failed'), destroyedAt: this.clock().toISOString(),
          }).where(eq(sandboxInstances.id, id)).run()
        } catch (destroyError) {
          this.db.update(sandboxInstances).set({
            state: 'orphaned', backendRef, failureCode: errorCode(destroyError, 'launch_cleanup_failed'),
          }).where(eq(sandboxInstances.id, id)).run()
        }
      } else {
        this.db.update(sandboxInstances).set({
          state: 'failed', failureCode: errorCode(error, 'provider_launch_failed'), destroyedAt: this.clock().toISOString(),
        }).where(eq(sandboxInstances.id, id)).run()
      }
      if (!backendRef || this.db.select().from(sandboxInstances).where(eq(sandboxInstances.id, id)).get()?.state === 'failed') {
        this.leases.releaseForRun(grant.organizationId, grant.runId)
      }
      throw error
    }

    const latestRun = this.db.select().from(runs).where(eq(runs.id, grant.runId)).get()
    const latestGrant = this.db.select().from(runGrants).where(eq(runGrants.runId, grant.runId)).get()
    if (latestRun?.state !== 'running' || latestGrant?.status !== 'issued' || Date.parse(grant.expiresAt) <= this.clock().getTime()) {
      await this.providerOperation('cancel after authorization change', this.provider.cancel(handle.backendRef)).catch(() => undefined)
      try {
        await this.providerOperation('destroy after authorization change', this.provider.destroy(handle.backendRef))
        this.db.update(sandboxInstances).set({
          state: 'destroyed', backendRef: handle.backendRef, failureCode: 'authorization_changed', destroyedAt: this.clock().toISOString(),
        }).where(eq(sandboxInstances.id, id)).run()
        this.leases.releaseForRun(grant.organizationId, grant.runId)
      } catch (error) {
        this.db.update(sandboxInstances).set({
          state: 'orphaned', backendRef: handle.backendRef, failureCode: errorCode(error, 'authorization_cleanup_failed'),
        }).where(eq(sandboxInstances.id, id)).run()
      }
      throw new Error('Runtime authorization changed while the sandbox was starting.')
    }

    const startedAt = this.clock().toISOString()
    this.db.update(sandboxInstances).set({
      state: 'running', backendRef: handle.backendRef, startedAt, heartbeatAt: startedAt,
    }).where(eq(sandboxInstances.id, id)).run()
    this.handles.set(id, handle)
      if (grant.toolExecution) this.toolSpecs.set(id, spec)
    this.bindRun(id, spec, false)
    const monitor = this.monitor(id, handle)
    this.monitors.set(id, monitor)
    this.scheduleExpiry(id, grant.expiresAt)
    return { id, runId: grant.runId, attempt: grant.attempt, provider: this.provider.kind, backendRef: handle.backendRef, state: 'running' }
  }

  async waitForExit(instanceId: string): Promise<SandboxExit> {
    const monitor = this.monitors.get(instanceId)
    if (monitor) return monitor
    const completed = this.completedExits.get(instanceId)
    if (completed) return completed
    throw new Error(`Sandbox instance is not owned by this manager process: ${instanceId}`)
  }

  async connect(instanceId: string): Promise<SandboxProtocolChannel> {
    const handle = this.handles.get(instanceId)
    if (!handle) throw new Error(`Sandbox instance is not owned by this manager process: ${instanceId}`)
    return handle.connect()
  }


  hasIdleToolSession(organizationId: string, sessionId: string, agentId: string): boolean {
    return [...this.toolSpecs.entries()].some(([id, spec]) => {
      const g = spec.grant.payload
      return g.organizationId === organizationId && g.systemSessionId === sessionId && g.agentId === agentId
        && this.db.select().from(sandboxInstances).where(eq(sandboxInstances.id, id)).get()?.state === 'idle'
    })
  }

  /** Serialize selection and launch so two callers cannot claim one idle environment. */
  acquireTools(spec: SandboxLaunchSpec, options: { idleMs: number; capacity: number; valid?(): boolean }): Promise<{ instance: SandboxInstanceRef; channel: SandboxToolRun }> {
    const acquire = async () => {
      if (!Number.isSafeInteger(options.idleMs) || options.idleMs < 1 || options.idleMs > 86400_000
        || !Number.isSafeInteger(options.capacity) || options.capacity < 1 || options.capacity > 32) throw new Error('Invalid tool environment pool policy.')
      const grant = spec.grant.payload
      const entries = () => [...this.toolSpecs.entries()].map(([id, previous]) => ({
        id, previous, row: this.db.select().from(sandboxInstances).where(eq(sandboxInstances.id, id)).get(),
      })).filter(item => item.row && this.handles.has(item.id))
      let selected: string | undefined
      for (const entry of entries()) {
        const sameSession = entry.previous.grant.payload.organizationId === grant.organizationId
          && entry.previous.grant.payload.systemSessionId === grant.systemSessionId
          && entry.previous.grant.payload.agentId === grant.agentId
        if (sameSession && entry.row!.state !== 'idle') throw new Error('The session environment is busy.')
        if (entry.row!.state !== 'idle') continue
        if (sameSession && this.toolFingerprint(entry.previous) === this.toolFingerprint(spec)
          && Date.parse(entry.row!.expiresAt) > this.clock().getTime()) selected = entry.id
        else if (sameSession || entry.previous.workspaceSource === spec.workspaceSource) await this.cancel(entry.id, 'idle_environment_replaced')
      }
      if (!selected && entries().length >= options.capacity) {
        const idle = entries().filter(e => e.row!.state === 'idle').sort((a, b) => a.row!.expiresAt.localeCompare(b.row!.expiresAt))[0]
        if (!idle) throw new Error('All sandbox environments are busy.')
        await this.cancel(idle.id, 'idle_capacity_reclaimed')
      }
      const instance = selected ? await this.reuse(selected, spec) : await this.launch(spec)
      try {
        const channel = await this.connectTools(instance.id, options.idleMs)
        if (options.valid) this.toolValidity.set(instance.id, options.valid)
        return { instance, channel }
      } catch (error) { await this.cancel(instance.id, 'tool_connect_failed'); throw error }
    }
    const work = this.toolAcquisitions.then(acquire)
    this.toolAcquisitions = work.catch(() => undefined)
    return work
  }

  private readonly toolIdleTimers = new Map<string, ReturnType<typeof setInterval>>()
  private readonly toolValidity = new Map<string, () => boolean>()
  async releaseIdleToolWriters(organizationId: string, workspaceId: string, exceptSession?: string): Promise<void> {
    for (const [id, spec] of this.toolSpecs) {
      const grant = spec.grant.payload
      if (grant.organizationId !== organizationId || grant.workspaceId !== workspaceId || grant.systemSessionId === exceptSession) continue
      const row = this.db.select().from(sandboxInstances).where(eq(sandboxInstances.id, id)).get()
      if (row?.state === 'idle') await this.cancel(id, 'idle_workspace_reclaimed')
    }
  }

  async closeTools(): Promise<void> {
    await this.toolAcquisitions
    await Promise.all([...this.toolSpecs.keys()].map(id => this.cancel(id, 'manager_closed')))
  }

  /** Internal tools transport; the Loop remains in the Hub process. */
  async connectTools(instanceId: string, idleMs = 600_000): Promise<SandboxToolRun> {
    const handle = this.handles.get(instanceId)
    if (!handle?.connectTools) throw new Error('Sandbox has no tools-only transport owned by this manager.')
    const channel = this.toolChannels.get(instanceId) ?? await handle.connectTools()
    this.toolChannels.set(instanceId, channel)
    const servedRun = this.db.select().from(sandboxInstances).where(eq(sandboxInstances.id, instanceId)).get()!.runId
    if (this.toolServedRuns.get(instanceId) === servedRun) throw new Error('A tool Run cannot be reattached or replayed.')
    this.toolServedRuns.set(instanceId, servedRun)
    const abort = new AbortController()
    let closing: Promise<void> | undefined, released = false
    const assertActive = () => {
      const row = this.db.select().from(sandboxInstances).where(eq(sandboxInstances.id, instanceId)).get()
      const run = row && this.db.select().from(runs).where(eq(runs.id, row.runId)).get()
      const grant = row && this.db.select().from(runGrants).where(and(eq(runGrants.runId, row.runId), eq(runGrants.payloadDigest, row.policyDigest))).get()
      if (released || !row || row.runId !== servedRun || row.state !== 'running' || !run || run.state !== 'running' || run.attempt !== row.attempt
        || run.organizationId !== row.organizationId || run.workspaceId !== row.workspaceId
        || !grant || grant.status !== 'issued' || grant.revokedAt || Date.parse(grant.expiresAt) <= this.clock().getTime()) throw new Error('Cloud tool Run authorization ended.')
    }
    const close = (): Promise<void> => closing ??= (async () => {
      clearInterval(watch); abort.abort()
      if (released || this.db.select().from(sandboxInstances).where(eq(sandboxInstances.id, instanceId)).get()?.runId !== servedRun) return
      try { await channel.close() } finally { await this.cancel(instanceId, 'tool_channel_closed') }
      const row = this.db.select().from(sandboxInstances).where(eq(sandboxInstances.id, instanceId)).get()
      if (!row?.destroyedAt || !['destroyed', 'failed'].includes(row.state)) throw new Error('Cloud tool sandbox cleanup is unconfirmed; workspace remains leased.')
    })()
    const watch = setInterval(() => {
      try { assertActive(); if (!this.heartbeat(instanceId)) throw new Error('Tool sandbox lease ended.') }
      catch { void close().catch(() => undefined) }
    }, 500)
    watch.unref()
    return {
      release: async () => {
        assertActive()
        clearInterval(watch)
        try {
          await channel.deauthorize()
          assertActive()
          this.idle(instanceId, new Date(this.clock().getTime() + idleMs).toISOString())
          released = true; abort.abort()
        } catch (error) { await close(); throw error }
      },
      execute: async (call, signal) => {
        if (released) throw new Error('This tool Run has ended.')
        try {
          assertActive()
          const result = await channel.execute(call, signal ? AbortSignal.any([signal, abort.signal]) : abort.signal)
          assertActive()
          if (result.status === 'uncertain') await close()
          return result
        } catch (error) { await close(); throw error }
      },
      // Closing attach alone does not prove background processes stopped.
      close,
    }
  }

  heartbeat(instanceId: string): boolean {
    const row = this.db.select().from(sandboxInstances).where(eq(sandboxInstances.id, instanceId)).get()
    if (!row || !['running', 'awaiting_approval'].includes(row.state)) return false
    this.db.update(sandboxInstances).set({ heartbeatAt: this.clock().toISOString() }).where(eq(sandboxInstances.id, instanceId)).run()
    this.leases.heartbeatForRun(row.organizationId, row.runId)
    return true
  }

  setAwaitingApproval(instanceId: string, awaiting: boolean): boolean {
    const row = this.db.select().from(sandboxInstances).where(eq(sandboxInstances.id, instanceId)).get()
    if (!row || !['running', 'awaiting_approval'].includes(row.state)) return false
    this.db.update(sandboxInstances).set({
      state: awaiting ? 'awaiting_approval' : 'running', heartbeatAt: this.clock().toISOString(),
    }).where(eq(sandboxInstances.id, instanceId)).run()
    this.leases.heartbeatForRun(row.organizationId, row.runId)
    return true
  }

  async cancel(instanceId: string, reason = 'cancelled'): Promise<boolean> {
    const row = this.db.select().from(sandboxInstances).where(eq(sandboxInstances.id, instanceId)).get()
    if (!row || !RECONCILABLE_STATES.has(row.state)) return false
    if(row.failureCode==='launch_unconfirmed'&&Date.parse(row.expiresAt)>this.clock().getTime())throw new Error('Sandbox create is still unconfirmed; workspace remains leased.')
    this.terminationReasons.set(instanceId, reason.slice(0, 120))
    this.db.update(sandboxInstances).set({ state: 'stopping', failureCode: reason.slice(0, 120) }).where(eq(sandboxInstances.id, instanceId)).run()

    let backendRef:string|null
    try{backendRef=row.backendRef||await this.providerOperation('lookup',this.provider.lookup(instanceId))}
    catch(error){this.markOrphaned(instanceId,'cleanup_lookup_unconfirmed');throw error}
    if (!backendRef) {
      this.markDestroyed(instanceId, reason)
      return true
    }
    let cancelError: unknown
    try {
      await this.providerOperation('cancel', this.provider.cancel(backendRef))
    } catch (error) {
      cancelError = error
    }
    const monitor = this.monitors.get(instanceId)
    if (monitor) {
      if (cancelError) await this.providerOperation('forced destroy', this.provider.destroy(backendRef)).catch(() => undefined)
      try { await this.providerOperation('wait for stopped sandbox', monitor) }
      catch (error) { this.markOrphaned(instanceId, 'stop_unconfirmed'); throw error }
      return true
    }
    try {
      await this.providerOperation('destroy', this.provider.destroy(backendRef))
      this.markDestroyed(instanceId, reason)
      return true
    } catch (error) {
      this.markOrphaned(instanceId, errorCode(error, cancelError ? 'cancel_and_destroy_failed' : 'destroy_failed'))
      throw error
    }
  }

  /** Reconcile expired or silent instances, including those from a prior process. */
  async reapOrphans(options: { toolsOnly?: boolean } = {}): Promise<number> {
    const now = this.clock().getTime()
    const cutoff = now - this.heartbeatTimeoutMs
    const candidates = this.db.select().from(sandboxInstances).where(eq(sandboxInstances.provider, this.provider.kind)).all()
      .filter((row) => RECONCILABLE_STATES.has(row.state))
      .filter(row => !options.toolsOnly || Boolean(this.db.get(sql`SELECT 1 FROM run_grants WHERE run_id=${row.runId} AND json_extract(payload_json,'$.harness')='tools-only'`)))
      // Another API process may still own this cloud Loop. Boot recovery must
      // respect its durable lease; a later pass reaps it after a crashed owner expires.
      .filter(row => row.state === 'orphaned' || !this.db.get(sql`SELECT 1 FROM remote_tool_runs WHERE run_id=${row.runId} AND state IN ('active','review') AND owner_lease>${now} AND deadline_at>${now}`))
      .filter((row) => row.state === 'orphaned' || Date.parse(row.expiresAt) <= now
        || !(row.state === 'idle' && this.handles.has(row.id)) && Date.parse(row.heartbeatAt || row.startedAt || row.createdAt) <= cutoff)
    let reaped = 0
    for (const row of candidates) {
      const reason = row.state === 'orphaned' ? 'orphaned_cleanup' : Date.parse(row.expiresAt) <= now ? 'expired' : 'heartbeat_lost'
      try {
        if (await this.cancel(row.id, reason)) reaped += 1
      } catch {
        // The durable orphaned state is retried by the next reconciliation.
      }
    }
    return reaped
  }

  private async monitor(instanceId: string, handle: SandboxHandle): Promise<SandboxExit> {
    let exit: SandboxExit
    try {
      exit = await handle.wait()
    } catch (error) {
      exit = { exitCode: 1, failureCode: errorCode(error, 'provider_wait_failed') }
    }
    const reason = this.terminationReasons.get(instanceId)
    this.db.update(sandboxInstances).set({ state: 'stopping' }).where(eq(sandboxInstances.id, instanceId)).run()
    try {
      await this.providerOperation('destroy', this.provider.destroy(handle.backendRef))
      const endedAt = this.clock().toISOString()
      const finalState = reason ? 'destroyed' : exit.exitCode === 0 ? 'destroyed' : 'failed'
      this.db.update(sandboxInstances).set({
        state: finalState,
        failureCode: reason || exit.failureCode || (exit.exitCode === 0 ? null : `exit_${exit.exitCode}`),
        destroyedAt: endedAt,
        heartbeatAt: endedAt,
      }).where(eq(sandboxInstances.id, instanceId)).run()
    } catch (error) {
      const failureCode = errorCode(error, 'destroy_failed')
      exit = { ...exit, failureCode }
      this.markOrphaned(instanceId, failureCode)
    } finally {
      this.completedExits.set(instanceId, exit)
      const row = this.db.select().from(sandboxInstances).where(eq(sandboxInstances.id, instanceId)).get()
      if (row && row.state !== 'orphaned') this.leases.releaseForRun(row.organizationId, row.runId)
      this.handles.delete(instanceId)
      this.toolServedRuns.delete(instanceId); this.toolChannels.delete(instanceId); this.toolSpecs.delete(instanceId); this.toolValidity.delete(instanceId)
      this.monitors.delete(instanceId)
      this.terminationReasons.delete(instanceId)
      this.clearExpiry(instanceId)
    }
    return exit
  }

  private markDestroyed(instanceId: string, reason: string): void {
    const row = this.db.select().from(sandboxInstances).where(eq(sandboxInstances.id, instanceId)).get()
    const now = this.clock().toISOString()
    this.db.update(sandboxInstances).set({ state: 'destroyed', failureCode: reason.slice(0, 120), destroyedAt: now, heartbeatAt: now })
      .where(eq(sandboxInstances.id, instanceId)).run()
    if (row) this.leases.releaseForRun(row.organizationId, row.runId)
    this.handles.delete(instanceId)
      this.toolServedRuns.delete(instanceId); this.toolChannels.delete(instanceId); this.toolSpecs.delete(instanceId); this.toolValidity.delete(instanceId)
    this.monitors.delete(instanceId)
    this.terminationReasons.delete(instanceId)
    this.clearExpiry(instanceId)
  }

  private markOrphaned(instanceId: string, failureCode: string): void {
    this.db.update(sandboxInstances).set({ state: 'orphaned', failureCode, heartbeatAt: this.clock().toISOString() })
      .where(eq(sandboxInstances.id, instanceId)).run()
    this.clearExpiry(instanceId)
  }

  private scheduleExpiry(instanceId: string, expiresAt: string): void {
    this.clearExpiry(instanceId)
    const delay = Math.max(0, Math.min(2_147_483_647, Date.parse(expiresAt) - this.clock().getTime()))
    const timer = setTimeout(() => { void this.cancel(instanceId, 'expired').catch(() => undefined) }, delay)
    timer.unref?.()
    this.expiryTimers.set(instanceId, timer)
  }

  private clearExpiry(instanceId: string): void {
    clearInterval(this.toolIdleTimers.get(instanceId)); this.toolIdleTimers.delete(instanceId)
    const timer = this.expiryTimers.get(instanceId)
    if (timer) clearTimeout(timer)
    this.expiryTimers.delete(instanceId)
  }

  private async providerOperation<T>(name: string, operation: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        operation,
        new Promise<T>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`Sandbox Provider ${name} timed out.`)), this.providerOperationTimeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
