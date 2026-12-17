import { closeDatabase, getDatabase, initDatabase, runs, sandboxInstances, workspaceRunLeases } from '@synbeat/core'
import type { RunGrantV1, SignedRunGrant } from '@synbeat/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { issueRunGrant } from '../security/runGrant.js'
import { MockSandboxProvider } from '../worker/mockSandboxProvider.js'
import type { SandboxLaunchSpec } from '../worker/sandboxProvider.js'
import { SandboxOrchestratorService } from './sandboxOrchestratorService.js'

const env = { SYNBEAT_RUN_GRANT_SECRET: 'test-secret' } as NodeJS.ProcessEnv
const image = `registry.example/synbeat-runtime@sha256:${'b'.repeat(64)}`
let now: Date

function grantPayload(runId: string, expiresInMs = 60_000, withTeamWorkspace = false): RunGrantV1 {
  return {
    version: 1,
    organizationId: 'org-1',
    workspaceId: 'workspace-1',
    agentId: 'agent-1',
    systemSessionId: 'session-1',
    runId,
    attempt: 1,
    harness: 'pi',
    permissionMode: 'workspace-write',
    workspace: { access: 'write', mountPath: '/workspace' },
    ...(withTeamWorkspace ? { teamWorkspace: { access: 'read' as const, mountPath: '/team' as const } } : {}),
    skills: [],
    network: { mode: 'model-only', allowedDomains: [] },
    secrets: [],
    limits: { cpu: 2, memoryMb: 2048, diskMb: 4096, pids: 256, timeoutSeconds: 60 },
    policyDecisionId: 'policy-1',
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + expiresInMs).toISOString(),
  }
}

function createGrant(runId: string, expiresInMs = 60_000, withTeamWorkspace = false): SignedRunGrant {
  getDatabase().insert(runs).values({
    id: runId, organizationId: 'org-1', sessionId: 'session-1', workspaceId: 'workspace-1', attempt: 1, state: 'running',
  }).run()
  return issueRunGrant(grantPayload(runId, expiresInMs, withTeamWorkspace), env)
}

function launchSpec(grant: SignedRunGrant): SandboxLaunchSpec {
  return {
    grant,
    image,
    workspaceSource: `C:\\task-spaces\\${grant.payload.runId}`,
    ...(grant.payload.teamWorkspace ? { teamWorkspaceSource: 'C:\\workspaces\\workspace-1' } : {}),
    skillSources: [],
  }
}

describe('SandboxOrchestratorService', () => {
  it('bounds a stuck stop monitor and keeps the lease until another manager confirms destruction',async()=>{
    class StuckWaitProvider extends MockSandboxProvider{override async launch(id:string,spec:SandboxLaunchSpec){const handle=await super.launch(id,spec);return {...handle,wait:()=>new Promise<import('../worker/sandboxProvider.js').SandboxExit>(()=>undefined)}}}
    const provider=new StuckWaitProvider(),service=new SandboxOrchestratorService(provider,getDatabase(),{env,clock:()=>now,providerOperationTimeoutMs:20})
    const instance=await service.launch(launchSpec(createGrant('stuck-wait')))
    await expect(service.cancel(instance.id)).rejects.toThrow('timed out')
    expect(getDatabase().select().from(sandboxInstances).get()?.state).toBe('orphaned')
    expect(getDatabase().select().from(workspaceRunLeases).get()?.releasedAt).toBeNull()
    const reaper=new SandboxOrchestratorService(provider,getDatabase(),{env,clock:()=>now})
    expect(await reaper.reapOrphans()).toBe(1)
    expect(getDatabase().select().from(workspaceRunLeases).get()?.releasedAt).not.toBeNull()
  })
  it('keeps an ambiguous create fenced after timeout and destroys a late-created backend before releasing it',async()=>{
    let release!:()=>void
    const gate=new Promise<void>(resolve=>{release=resolve})
    class LateProvider extends MockSandboxProvider{override async launch(id:string,spec:SandboxLaunchSpec){await gate;return super.launch(id,spec)}}
    const provider=new LateProvider()
    const service=new SandboxOrchestratorService(provider,getDatabase(),{env,clock:()=>now,providerOperationTimeoutMs:20})
    try{
      await expect(service.launch(launchSpec(createGrant('late-create')))).rejects.toThrow('timed out')
      expect(getDatabase().select().from(sandboxInstances).get()).toMatchObject({state:'orphaned',destroyedAt:null,failureCode:'launch_unconfirmed'})
      expect(getDatabase().select().from(workspaceRunLeases).get()?.releasedAt).toBeNull()
      expect(await service.reapOrphans()).toBe(0)
      release()
      await vi.waitFor(()=>expect(getDatabase().select().from(sandboxInstances).get()?.state).toBe('destroyed'))
      expect(getDatabase().select().from(workspaceRunLeases).get()?.releasedAt).not.toBeNull()
      expect(provider.launches[0].destroyCount).toBe(1)
    }finally{release()}
  })
  it('retains an unknown backend after a failed lookup and retries when the daemon is reachable',async()=>{
    class LostProvider extends MockSandboxProvider{
      lost=true
      override async launch(id:string,spec:SandboxLaunchSpec):Promise<never>{await super.launch(id,spec);throw new Error('lost create reply')}
      override async lookup(id:string){if(this.lost)throw new Error('daemon unavailable');return super.lookup(id)}
    }
    const provider=new LostProvider(),service=new SandboxOrchestratorService(provider,getDatabase(),{env,clock:()=>now})
    await expect(service.launch(launchSpec(createGrant('lost-create')))).rejects.toThrow('daemon unavailable')
    expect(getDatabase().select().from(workspaceRunLeases).get()?.releasedAt).toBeNull()
    expect(await service.reapOrphans()).toBe(0)
    provider.lost=false;expect(await service.reapOrphans()).toBe(1)
    expect(getDatabase().select().from(workspaceRunLeases).get()?.releasedAt).not.toBeNull()
  })
  beforeEach(() => {
    closeDatabase()
    initDatabase(':memory:')
    now = new Date('2026-01-01T00:00:00.000Z')
  })

  afterEach(() => closeDatabase())

  it('persists launch, approval, heartbeat, exit, and mandatory destruction', async () => {
    const provider = new MockSandboxProvider()
    const service = new SandboxOrchestratorService(provider, getDatabase(), { env, clock: () => now, workerId: 'manager-1' })
    const instance = await service.launch(launchSpec(createGrant('run-success')))
    expect(getDatabase().select().from(sandboxInstances).where(eq(sandboxInstances.id, instance.id)).get()).toMatchObject({
      state: 'running', backendRef: instance.backendRef, workerId: 'manager-1', policyDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect(getDatabase().select().from(workspaceRunLeases).where(eq(workspaceRunLeases.runId, 'run-success')).get()).toMatchObject({
      leaseType: 'write', releasedAt: null,
    })

    expect(service.setAwaitingApproval(instance.id, true)).toBe(true)
    now = new Date('2026-01-01T00:00:10.000Z')
    expect(service.heartbeat(instance.id)).toBe(true)
    expect(service.setAwaitingApproval(instance.id, false)).toBe(true)

    const waiting = service.waitForExit(instance.id)
    provider.complete(instance.backendRef, { exitCode: 0 })
    await expect(waiting).resolves.toEqual({ exitCode: 0 })
    await expect(service.waitForExit(instance.id)).resolves.toEqual({ exitCode: 0 })
    expect(getDatabase().select().from(sandboxInstances).where(eq(sandboxInstances.id, instance.id)).get()).toMatchObject({
      state: 'destroyed', failureCode: null, destroyedAt: now.toISOString(),
    })
    expect(provider.get(instance.backendRef)).toMatchObject({ state: 'destroyed', destroyCount: 1 })
    expect(getDatabase().select().from(workspaceRunLeases).where(eq(workspaceRunLeases.runId, 'run-success')).get()?.releasedAt).toBe(now.toISOString())
  })

  it('allows concurrent private Task Spaces to share one read-only Team Workspace', async () => {
    const provider = new MockSandboxProvider()
    const service = new SandboxOrchestratorService(provider, getDatabase(), { env, clock: () => now, workerId: 'manager-1' })
    const first = await service.launch(launchSpec(createGrant('run-task-a', 60_000, true)))
    const second = await service.launch(launchSpec(createGrant('run-task-b', 60_000, true)))
    expect(getDatabase().select().from(workspaceRunLeases).all().filter((lease) => !lease.releasedAt)).toEqual([
      expect.objectContaining({ runId: 'run-task-a', leaseType: 'read' }),
      expect.objectContaining({ runId: 'run-task-b', leaseType: 'read' }),
    ])
    provider.complete(first.backendRef)
    provider.complete(second.backendRef)
    await Promise.all([service.waitForExit(first.id), service.waitForExit(second.id)])
  })

  it('rejects tampered grants before creating an instance', async () => {
    const provider = new MockSandboxProvider()
    const service = new SandboxOrchestratorService(provider, getDatabase(), { env, clock: () => now })
    const grant = createGrant('run-tampered')
    const tampered = { ...grant, payload: { ...grant.payload, workspaceId: 'workspace-other' } }
    await expect(service.launch(launchSpec(tampered))).rejects.toThrow('invalid, tampered, or expired')
    expect(getDatabase().select().from(sandboxInstances).all()).toEqual([])
    expect(provider.launches).toEqual([])
  })

  it('cancels and destroys an instance even when recovered by another manager process', async () => {
    const provider = new MockSandboxProvider()
    const grant = createGrant('run-orphan', 1_000)
    const spec = launchSpec(grant)
    const backend = await provider.launch('instance-orphan', spec)
    getDatabase().insert(sandboxInstances).values({
      id: 'instance-orphan', organizationId: 'org-1', workspaceId: 'workspace-1', runId: 'run-orphan', attempt: 1,
      workerId: 'dead-manager', provider: 'mock', backendRef: backend.backendRef, imageDigest: image,
      state: 'running', policyDigest: grant.payloadDigest, createdAt: now.toISOString(), startedAt: now.toISOString(),
      heartbeatAt: now.toISOString(), expiresAt: grant.payload.expiresAt,
    }).run()

    now = new Date('2026-01-01T00:00:02.000Z')
    const recovered = new SandboxOrchestratorService(provider, getDatabase(), { env, clock: () => now, workerId: 'manager-2' })
    await expect(recovered.reapOrphans()).resolves.toBe(1)
    expect(getDatabase().select().from(sandboxInstances).where(eq(sandboxInstances.id, 'instance-orphan')).get()).toMatchObject({
      state: 'destroyed', failureCode: 'expired', destroyedAt: now.toISOString(),
    })
    expect(provider.get(backend.backendRef)).toMatchObject({ state: 'destroyed', cancelCount: 1, destroyCount: 1 })
  })

  it('records a non-zero provider exit as failed after cleanup', async () => {
    const provider = new MockSandboxProvider()
    const service = new SandboxOrchestratorService(provider, getDatabase(), { env, clock: () => now })
    const instance = await service.launch(launchSpec(createGrant('run-failed')))
    const waiting = service.waitForExit(instance.id)
    provider.complete(instance.backendRef, { exitCode: 17 })
    await expect(waiting).resolves.toEqual({ exitCode: 17 })
    expect(getDatabase().select().from(sandboxInstances).where(eq(sandboxInstances.id, instance.id)).get()).toMatchObject({
      state: 'failed', failureCode: 'exit_17', destroyedAt: now.toISOString(),
    })
  })

  it('automatically cancels and destroys a sandbox when its grant expires', async () => {
    const provider = new MockSandboxProvider()
    const service = new SandboxOrchestratorService(provider, getDatabase(), { env, clock: () => now })
    const instance = await service.launch(launchSpec(createGrant('run-expiring', 20)))
    await expect(service.waitForExit(instance.id)).resolves.toMatchObject({ exitCode: 143, failureCode: 'cancelled' })
    expect(getDatabase().select().from(sandboxInstances).where(eq(sandboxInstances.id, instance.id)).get()).toMatchObject({
      state: 'destroyed', failureCode: 'expired',
    })
  })

  it('recovers and destroys a backend created before an ambiguous launch failure', async () => {
    class AmbiguousLaunchProvider extends MockSandboxProvider {
      override async launch(instanceId: string, spec: SandboxLaunchSpec): Promise<never> {
        await super.launch(instanceId, spec)
        throw new Error('connection lost after create')
      }
    }
    const provider = new AmbiguousLaunchProvider()
    const service = new SandboxOrchestratorService(provider, getDatabase(), { env, clock: () => now })
    await expect(service.launch(launchSpec(createGrant('run-ambiguous')))).rejects.toThrow('connection lost')
    const row = getDatabase().select().from(sandboxInstances).where(eq(sandboxInstances.runId, 'run-ambiguous')).get()
    expect(row).toMatchObject({ state: 'failed', failureCode: 'provider_launch_failed:Error', destroyedAt: now.toISOString() })
    expect(provider.get(row!.backendRef!)).toMatchObject({ state: 'destroyed', destroyCount: 1 })
  })

  it('destroys a sandbox if the Run is cancelled while the provider is starting', async () => {
    class CancellingLaunchProvider extends MockSandboxProvider {
      override async launch(instanceId: string, spec: SandboxLaunchSpec) {
        const handle = await super.launch(instanceId, spec)
        getDatabase().update(runs).set({ state: 'cancelled' }).where(eq(runs.id, spec.grant.payload.runId)).run()
        return handle
      }
    }
    const provider = new CancellingLaunchProvider()
    const service = new SandboxOrchestratorService(provider, getDatabase(), { env, clock: () => now })
    await expect(service.launch(launchSpec(createGrant('run-cancel-race')))).rejects.toThrow('authorization changed')
    const row = getDatabase().select().from(sandboxInstances).where(eq(sandboxInstances.runId, 'run-cancel-race')).get()
    expect(row).toMatchObject({ state: 'destroyed', failureCode: 'authorization_changed', destroyedAt: now.toISOString() })
    expect(provider.get(row!.backendRef!)).toMatchObject({ state: 'destroyed', cancelCount: 1, destroyCount: 1 })
  })
})
