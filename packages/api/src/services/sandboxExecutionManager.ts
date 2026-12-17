import type { ApprovalRequest, ExecutorAgentConfig, ExecutorCommand, ExecutorEvent, RelayDispatchInput, RelayDispatchResult, RelayTurnContext, RuntimeTurnResult } from '@synbeat/types'
import type { SandboxLaunchSpec } from '../worker/sandboxProvider.js'
import type { SandboxProtocolChannel } from '../worker/sandboxProvider.js'
import { canonicalJson } from '@synbeat/security'
import type { SandboxInstanceRef } from './sandboxOrchestratorService.js'

interface WarmEnvironment {
  instance: SandboxInstanceRef
  channel: SandboxProtocolChannel
  fingerprint: string
  createdAt: number
  busy: boolean
  workspaceId: string
  organizationId: string
  writesTeam: boolean
  idleUntil: number
  reused: boolean
}

export interface SandboxExecutionResult { instanceId: string; result: RuntimeTurnResult }

/** Persistence-neutral port. SQLite and PostgreSQL orchestrators share the
 * executor protocol; asynchronous state writes must settle before commands. */
export interface SandboxOrchestrator {
  launch(spec:SandboxLaunchSpec):Promise<SandboxInstanceRef>
  connect(id:string):Promise<SandboxProtocolChannel>
  waitForExit(id:string):Promise<import('../worker/sandboxProvider.js').SandboxExit>
  cancel(id:string,reason?:string):Promise<boolean>
  heartbeat(id:string):boolean|Promise<boolean>
  setAwaitingApproval(id:string,awaiting:boolean):boolean|Promise<boolean>
  reuse?(id:string,spec:SandboxLaunchSpec):Promise<SandboxInstanceRef>
  idle?(id:string,expiresAt:string,retainLease?:boolean):void|Promise<void>
}

export class SandboxExecutionManager {
  private readonly environments = new Map<string, WarmEnvironment>()
  private readonly opening = new Set<string>()
  constructor(private readonly orchestrator: SandboxOrchestrator, private readonly options: {
    reuse?: boolean; idleMs?: number; maxLifetimeMs?: number; maxEnvironments?: number
  } = {}) {
    if(options.reuse&&(!orchestrator.reuse||!orchestrator.idle)) throw new Error('This sandbox store does not support environment reuse.')
  }

  private scope(spec: SandboxLaunchSpec): string {
    const g = spec.grant.payload
    return canonicalJson([g.organizationId, g.workspaceId, g.agentId, g.systemSessionId])
  }

  async closeSession(organizationId: string, sessionId: string): Promise<void> {
    for (const [key, environment] of this.environments) {
      const scope = JSON.parse(key) as string[]
      if (scope[0] === organizationId && scope[3] === sessionId) await this.evict(key, environment)
    }
  }

  async releaseIdleWorkspaceWriters(organizationId: string, workspaceId: string): Promise<void> {
    for (const [key, environment] of this.environments) {
      if (!environment.busy && environment.writesTeam && environment.organizationId === organizationId
        && environment.workspaceId === workspaceId) await this.evict(key, environment)
    }
  }

  private async evict(key: string, environment: WarmEnvironment): Promise<void> {
    this.environments.delete(key)
    await this.orchestrator.cancel(environment.instance.id, 'environment_evicted')
    await environment.channel.close().catch(() => undefined)
  }

  private async acquire(spec: SandboxLaunchSpec, agent: ExecutorAgentConfig, teamSteward: boolean): Promise<WarmEnvironment> {
    const key = this.scope(spec)
    if (this.opening.has(key) || this.environments.get(key)?.busy) throw new Error('Sandbox session already has an active Run.')
    this.opening.add(key)
    try {
      const { runId: _run, attempt: _attempt, issuedAt: _issued, expiresAt: _expires, policyDecisionId: _decision, ...boundary } = spec.grant.payload
      const fingerprint = canonicalJson({ boundary, image: spec.image, workspaceSource: spec.workspaceSource,
        teamWorkspaceSource: spec.teamWorkspaceSource, workInputSource: spec.workInputSource, skillSources: spec.skillSources, agent, teamSteward })
      let existing = this.environments.get(key)
      if (existing && (existing.fingerprint !== fingerprint || Date.now() >= existing.idleUntil
        || Date.now() - existing.createdAt >= (this.options.maxLifetimeMs ?? 8 * 60 * 60_000))) {
        await this.evict(key, existing)
        existing = undefined
      }
      if (existing) {
        existing.busy = true
        try {
          existing.instance = await this.orchestrator.reuse!(existing.instance.id, spec)
          existing.reused = true
          return existing
        } catch (error) {
          await this.evict(key, existing)
          // No initialize/submit has been sent yet. A container that expired
          // between acquisition and claim may safely take the cold path.
          if (!(error instanceof Error) || error.message !== 'Sandbox environment is no longer reusable.') throw error
        }
      }
      const grant = spec.grant.payload
      const writesTeam = grant.teamWorkspace?.access === 'write' || !grant.teamWorkspace && grant.workspace.access === 'write'
      // Idle shared-workspace writers are evicted before another environment
      // acquires its lease. Retained background work never races a new writer.
      for (const [otherKey, other] of this.environments) {
        if (!other.busy && other.organizationId === grant.organizationId && other.workspaceId === grant.workspaceId
          && (writesTeam || other.writesTeam)) await this.evict(otherKey, other)
      }
      const maximum = this.options.maxEnvironments ?? 32
      if (this.environments.size + this.opening.size - 1 >= maximum) {
        const idle = [...this.environments].filter(([, value]) => !value.busy).sort((a, b) => a[1].idleUntil - b[1].idleUntil)[0]
        if (!idle) throw new Error('Sandbox capacity is busy; retry when an active Run finishes.')
        await this.evict(...idle)
      }
      const instance = await this.orchestrator.launch(spec)
      let channel: SandboxProtocolChannel
      try { channel = await this.orchestrator.connect(instance.id) }
      catch (error) { await this.orchestrator.cancel(instance.id, 'connect_failed'); throw error }
      const environment: WarmEnvironment = { instance, channel, fingerprint, busy: true, createdAt: Date.now(),
        workspaceId: grant.workspaceId, organizationId: grant.organizationId, writesTeam, idleUntil: Infinity, reused: false }
      this.environments.set(key, environment)
      void this.orchestrator.waitForExit(instance.id).then(async () => {
        if (this.environments.get(key) === environment) this.environments.delete(key)
        await channel.close().catch(() => undefined)
      }).catch(() => { if (this.environments.get(key) === environment) this.environments.delete(key) })
      return environment
    } finally { this.opening.delete(key) }
  }

  async execute(input: {
    spec: SandboxLaunchSpec
    agent: ExecutorAgentConfig
    submit: Extract<ExecutorCommand, { type: 'submit' }>
    onEvent?: (event: ExecutorEvent) => void | Promise<void>
    decideApproval?: (request: ApprovalRequest) => Promise<{ decision: 'approved' | 'rejected'; reason?: string }>
    dispatchRelay?: (request: { requestId: string; context: RelayTurnContext; input: RelayDispatchInput }) => Promise<RelayDispatchResult>
    signal?: AbortSignal
    onInstance?: (instanceId: string) => void
    onTiming?: (timing: { instanceId: string; reused: boolean; acquisitionMs: number; readyMs: number; firstEventMs?: number }) => void
  }): Promise<SandboxExecutionResult> {
    const startedAt = performance.now()
    const warm = this.options.reuse ? await this.acquire(input.spec, input.agent, Boolean(input.submit.relayContext?.teamSteward)) : undefined
    const instance = warm?.instance ?? await this.orchestrator.launch(input.spec)
    const acquisitionMs = Math.round(performance.now() - startedAt)
    let readyMs = 0
    let measuredFirstEvent = false
    input.onInstance?.(instance.id)
    const abort = () => { void this.orchestrator.cancel(instance.id, 'cancelled').catch(() => undefined) }
    if (input.signal?.aborted) {
      await this.orchestrator.cancel(instance.id, 'cancelled').catch(() => undefined)
      throw new Error('Sandbox execution was cancelled before startup completed.')
    }
    input.signal?.addEventListener('abort', abort, { once: true })
    const heartbeat = setInterval(() => {
      void Promise.resolve().then(()=>this.orchestrator.heartbeat(instance.id)).then(alive=> {
        if(!alive) return this.orchestrator.cancel(instance.id,'heartbeat_rejected')
      }).catch(()=>this.orchestrator.cancel(instance.id,'heartbeat_failed').catch(()=>undefined))
    }, 30_000)
    heartbeat.unref?.()
    let channel: SandboxProtocolChannel | undefined
    let result: RuntimeTurnResult | undefined
    let ready = false
    let shutdownTimer: ReturnType<typeof setTimeout> | undefined
    try {
      channel = warm?.channel ?? await this.orchestrator.connect(instance.id)
      await channel.send({ type: 'initialize', grant: input.spec.grant, agent: input.agent, ...(warm ? { keepAlive: true } : {}) })
      for await (const event of channel.events) {
        // A process may have exited while its final events are still buffered.
        // Cleanup on lease loss, then drain events for the caller's separately
        // authorized terminal publication.
        if(!await this.orchestrator.heartbeat(instance.id)) await this.orchestrator.cancel(instance.id,'heartbeat_rejected').catch(()=>undefined)
        await input.onEvent?.(event)
        if (event.type === 'agent_event' && event.event.type === 'text_delta' && !measuredFirstEvent) {
          measuredFirstEvent = true
          input.onTiming?.({ instanceId: instance.id, reused: warm?.reused ?? false, acquisitionMs, readyMs,
            firstEventMs: Math.round(performance.now() - startedAt) })
        }
        if (event.type === 'fatal') throw new Error(`${event.code}: ${event.message}`)
        if (event.type === 'ready') {
          if (event.runId !== input.spec.grant.payload.runId) throw new Error('Executor ready event Run ID does not match RunGrant.')
          if (input.spec.grant.payload.approvalPolicy && event.approvalPolicyVersion !== 1) {
            throw new Error('Runtime image does not support the signed approval policy. Rebuild the Runtime image before enabling cloud permission modes.')
          }
          if (input.spec.grant.payload.network.egress && event.egressProxyVersion !== 1) throw new Error('Runtime image does not support the authorized public network proxy. Rebuild the Runtime image.')
          if (warm && !event.environmentReuse) throw new Error('Runtime image does not support session reuse. Rebuild the Runtime image or set SYNBEAT_SANDBOX_REUSE=false.')
          if (!ready) {
            ready = true
            readyMs = Math.round(performance.now() - startedAt)
            input.onTiming?.({ instanceId: instance.id, reused: warm?.reused ?? false, acquisitionMs, readyMs })
            await channel.send(input.submit)
          }
        } else if (event.type === 'approval_request') {
          if (!input.decideApproval) throw new Error('Executor requested approval but no approval handler is configured.')
          if(!await this.orchestrator.setAwaitingApproval(instance.id, true)) throw new Error('Sandbox environment authorization ended.')
          let decision: Awaited<ReturnType<NonNullable<typeof input.decideApproval>>>
          try { decision = await input.decideApproval(event.request) }
          finally {
            if(!await this.orchestrator.setAwaitingApproval(instance.id, false)) throw new Error('Sandbox authorization ended while awaiting approval.')
          }
          await channel.send({ type: 'approval_decision', requestId: event.request.id, actionDigest: event.request.actionDigest, ...decision })
        } else if (event.type === 'relay_request') {
          if (!input.dispatchRelay) throw new Error('Executor requested a relay but no relay handler is configured.')
          const result = await input.dispatchRelay({ requestId: event.requestId, context: event.context, input: event.input })
          await channel.send({ type: 'relay_result', requestId: event.requestId, result })
        } else if (event.type === 'result') {
          if (!ready) throw new Error('Executor returned a result before acknowledging this Run.')
          result = event.result
        } else if (event.type === 'status' && event.state === 'completed') {
          if (!result) throw new Error('Executor completed without a result.')
          if (warm && !result.error && !input.signal?.aborted) {
            const expiry = Math.min(Date.now() + (this.options.idleMs ?? 10 * 60_000),
              warm.createdAt + (this.options.maxLifetimeMs ?? 8 * 60 * 60_000))
            await this.orchestrator.idle!(instance.id, new Date(expiry).toISOString(), warm.writesTeam)
            warm.idleUntil = expiry
            warm.busy = false
            return { instanceId: instance.id, result }
          }
          await channel.send({ type: 'shutdown' })
          break
        }
      }
      if (!ready || !result) throw new Error('Executor protocol ended before completion.')
      const exit = await Promise.race([
        this.orchestrator.waitForExit(instance.id),
        new Promise<never>((_, reject) => {
          shutdownTimer = setTimeout(() => reject(new Error('Executor did not exit after shutdown.')), 10_000)
        }),
      ])
      await channel.close()
      if (exit.exitCode !== 0) throw new Error(`Executor exited with code ${exit.exitCode}.`)
      return { instanceId: instance.id, result }
    } catch (error) {
      if (warm) this.environments.delete(this.scope(input.spec))
      await channel?.close().catch(() => undefined)
      await this.orchestrator.cancel(instance.id, 'protocol_failed').catch(() => undefined)
      throw error
    } finally {
      if (shutdownTimer) clearTimeout(shutdownTimer)
      clearInterval(heartbeat)
      input.signal?.removeEventListener('abort', abort)
    }
  }
}
