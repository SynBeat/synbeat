import { closeDatabase, getDatabase, initDatabase, runGrants, runs, sandboxInstances, sandboxRunBindings, workspaceRunLeases } from '@synbeat/core'
import type { RunApprovalPolicy, RunGrantV1 } from '@synbeat/types'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { issueRunGrant, sandboxApprovalPolicy } from '../security/runGrant.js'
import { MockSandboxProvider } from '../worker/mockSandboxProvider.js'
import { SandboxExecutionManager } from './sandboxExecutionManager.js'
import { SandboxOrchestratorService } from './sandboxOrchestratorService.js'
import { WorkspaceRunLeaseService } from './workspaceRunLeaseService.js'

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5))
  if (!check()) throw new Error('condition timed out')
}

describe('warm sandbox environments', () => {
  let provider: MockSandboxProvider
  let manager: SandboxExecutionManager
  beforeEach(() => {
    closeDatabase(); initDatabase(':memory:')
    provider = new MockSandboxProvider()
    manager = new SandboxExecutionManager(new SandboxOrchestratorService(provider, getDatabase(), { env: {} }), { reuse: true })
  })
  afterEach(async () => { await manager.closeSession('org', 'session'); await manager.closeSession('org', 'other-session'); closeDatabase() })

  function input(runId: string, readOnly = false, sessionId = 'session', approvalMode?: RunApprovalPolicy['mode']) {
    const now = new Date()
    const payload: RunGrantV1 = {
      version: 1, organizationId: 'org', workspaceId: 'workspace', agentId: 'agent', systemSessionId: sessionId, runId, attempt: 1,
      harness: 'pi', permissionMode: readOnly ? 'read-only' : 'workspace-write', workspace: { access: readOnly ? 'read' : 'write', mountPath: '/workspace' }, skills: [],
      ...(approvalMode ? { approvalPolicy: sandboxApprovalPolicy(approvalMode) } : {}),
      network: { mode: 'offline', allowedDomains: [] }, secrets: [], limits: { cpu: 1, memoryMb: 512, diskMb: 512, pids: 64, timeoutSeconds: 60 },
      policyDecisionId: 'policy', issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    }
    getDatabase().insert(runs).values({ id: runId, organizationId: 'org', sessionId, workspaceId: 'workspace', state: 'running' }).run()
    return {
      spec: { grant: issueRunGrant(payload, {}), image: `runtime@sha256:${'a'.repeat(64)}`, workspaceSource: '/workspace', skillSources: [] },
      agent: { name: 'Agent', llmProvider: 'test', llmModel: 'model', harnessConfig: {} },
      submit: { type: 'submit' as const, query: runId, systemPrompt: 'safe', history: [] },
    }
  }

  async function finish(backend: string, runId: string) {
    await until(() => provider.commands(backend).some((c) => c.type === 'initialize' && c.grant.payload.runId === runId))
    provider.emit(backend, { type: 'ready', runId, runtimeSession: { type: 'pi', id: 'native' }, environmentReuse: true, approvalPolicyVersion: 1 })
    await until(() => provider.commands(backend).some((c) => c.type === 'submit' && c.query === runId))
    provider.emit(backend, { type: 'result', result: { outputText: runId }, runtimeSession: { type: 'pi', id: 'native' } })
    provider.emit(backend, { type: 'status', state: 'completed' })
  }

  it('reuses one container across two separately authorized Runs and revokes each capability', async () => {
    const first = manager.execute(input('run-1'))
    await until(() => provider.launches.length === 1)
    const backend = provider.launches[0]!.backendRef
    await finish(backend, 'run-1')
    await expect(first).resolves.toMatchObject({ result: { outputText: 'run-1' } })
    expect(getDatabase().select().from(runGrants).where(eq(runGrants.runId, 'run-1')).get()?.status).toBe('revoked')
    expect(provider.commands(backend).some((c) => c.type === 'shutdown')).toBe(false)
    const second = manager.execute(input('run-2'))
    await finish(backend, 'run-2')
    await expect(second).resolves.toMatchObject({ result: { outputText: 'run-2' } })
    expect(provider.launches).toHaveLength(1)
    expect(getDatabase().select().from(sandboxRunBindings).all()).toMatchObject([
      { runId: 'run-1', reused: false }, { runId: 'run-2', reused: true },
    ])
    expect(getDatabase().select().from(runGrants).where(eq(runGrants.runId, 'run-2')).get()?.status).toBe('revoked')
    expect(getDatabase().select().from(workspaceRunLeases).all().filter((l) => !l.releasedAt)).toHaveLength(1)
  })

  it('destroys and recreates the environment when permissions change', async () => {
    const first = manager.execute(input('run-1'))
    await until(() => provider.launches.length === 1)
    const old = provider.launches[0]!.backendRef
    await finish(old, 'run-1'); await first
    const second = manager.execute(input('run-2', true))
    await until(() => provider.launches.length === 2)
    expect(provider.get(old)?.state).toBe('destroyed')
    await finish(provider.launches[1]!.backendRef, 'run-2'); await second
  })

  it('recreates the environment when approval mode changes while mounts and network stay identical', async () => {
    const firstInput = input('run-1', false, 'session', 'request')
    const first = manager.execute(firstInput)
    await until(() => provider.launches.length === 1)
    const old = provider.launches[0]!.backendRef
    await finish(old, 'run-1'); await first
    const secondInput = input('run-2', false, 'session', 'full')
    const second = manager.execute(secondInput)
    await until(() => provider.launches.length === 2)
    expect(provider.get(old)?.state).toBe('destroyed')
    expect(secondInput.spec.grant.payload.workspace).toEqual(firstInput.spec.grant.payload.workspace)
    expect(secondInput.spec.grant.payload.network).toEqual(firstInput.spec.grant.payload.network)
    await finish(provider.launches[1]!.backendRef, 'run-2'); await second
  })

  it('rejects overlapping Runs before provisioning a second environment', async () => {
    const first = manager.execute(input('run-1'))
    await expect(manager.execute(input('run-2'))).rejects.toThrow('active Run')
    await until(() => provider.launches.length === 1)
    await finish(provider.launches[0]!.backendRef, 'run-1'); await first
    expect(provider.launches).toHaveLength(1)
  })

  it('automatically destroys an idle environment and releases its workspace lease', async () => {
    manager = new SandboxExecutionManager(new SandboxOrchestratorService(provider, getDatabase(), { env: {} }), { reuse: true, idleMs: 30 })
    const execution = manager.execute(input('run-1'))
    await until(() => provider.launches.length === 1)
    const backend = provider.launches[0]!.backendRef
    await finish(backend, 'run-1'); await execution
    await until(() => provider.get(backend)?.state === 'destroyed')
    expect(getDatabase().select().from(workspaceRunLeases).all().every((l) => l.releasedAt)).toBe(true)
    expect(getDatabase().select().from(sandboxInstances).all()[0]?.state).toBe('destroyed')
  })

  it('rejects revoked authorization rather than reusing a warm environment', async () => {
    const first = manager.execute(input('run-1'))
    await until(() => provider.launches.length === 1)
    const backend = provider.launches[0]!.backendRef
    await finish(backend, 'run-1'); await first
    const next = input('run-2')
    getDatabase().update(runGrants).set({ status: 'revoked' }).where(eq(runGrants.runId, 'run-2')).run()
    await expect(manager.execute(next)).rejects.toThrow('active Hub-issued grant')
    expect(provider.commands(backend).filter((c) => c.type === 'initialize')).toHaveLength(1)
  })

  it('never shares a container between conversations and evicts idle shared writers first', async () => {
    const first = manager.execute(input('run-1'))
    await until(() => provider.launches.length === 1)
    const backend = provider.launches[0]!.backendRef
    await finish(backend, 'run-1'); await first
    const second = manager.execute(input('run-2', false, 'other-session'))
    await until(() => provider.launches.length === 2)
    expect(provider.get(backend)?.state).toBe('destroyed')
    await finish(provider.launches[1]!.backendRef, 'run-2'); await second
    const bindings = getDatabase().select().from(sandboxRunBindings).all()
    expect(bindings[0]?.instanceId).not.toBe(bindings[1]?.instanceId)
  })

  it('enforces hot-environment capacity without evicting an active Run', async () => {
    manager = new SandboxExecutionManager(new SandboxOrchestratorService(provider, getDatabase(), { env: {} }), { reuse: true, maxEnvironments: 1 })
    const first = manager.execute(input('run-1', true))
    await until(() => provider.launches.length === 1)
    await expect(manager.execute(input('run-2', true, 'other-session'))).rejects.toThrow('capacity is busy')
    expect(provider.get(provider.launches[0]!.backendRef)?.state).toBe('running')
    await finish(provider.launches[0]!.backendRef, 'run-1'); await first
    const second = manager.execute(input('run-3', true, 'other-session'))
    await until(() => provider.launches.length === 2)
    await finish(provider.launches[1]!.backendRef, 'run-3'); await second
  })

  it('destroys a failed environment instead of returning it to the warm pool', async () => {
    const execution = manager.execute(input('run-1'))
    await until(() => provider.launches.length === 1)
    const backend = provider.launches[0]!.backendRef
    await until(() => provider.commands(backend).some((c) => c.type === 'initialize'))
    provider.emit(backend, { type: 'fatal', code: 'runtime_failed', message: 'broken runtime' })
    await expect(execution).rejects.toThrow('broken runtime')
    expect(provider.get(backend)?.state).toBe('destroyed')
  })

  it('does not block canonical ChangeSet publication while a private Working Copy is idle', async () => {
    const request = input('private-run')
    request.spec.grant = issuePrivateGrant(request.spec.grant.payload)
    const execution = manager.execute({ ...request, spec: { ...request.spec, teamWorkspaceSource: '/team' } })
    await until(() => provider.launches.length === 1)
    await finish(provider.launches[0]!.backendRef, 'private-run'); await execution
    expect(getDatabase().select().from(workspaceRunLeases).all().every((l) => l.releasedAt)).toBe(true)
    const leases = new WorkspaceRunLeaseService()
    expect(() => leases.acquire({ organizationId: 'org', workspaceId: 'workspace', runId: 'publish', workerId: 'hub',
      leaseType: 'write', expiresAt: new Date(Date.now() + 60_000).toISOString() })).not.toThrow()
    leases.releaseForRun('org', 'publish')
  })

  it('rejects an old one-shot Runtime image before submitting work', async () => {
    const execution = manager.execute(input('run-1'))
    await until(() => provider.launches.length === 1)
    const backend = provider.launches[0]!.backendRef
    await until(() => provider.commands(backend).some((c) => c.type === 'initialize'))
    provider.emit(backend, { type: 'ready', runId: 'run-1', runtimeSession: { type: 'pi', id: 'old-native' } })
    await expect(execution).rejects.toThrow('Rebuild the Runtime image')
    expect(provider.commands(backend).some((c) => c.type === 'submit')).toBe(false)
    expect(provider.get(backend)?.state).toBe('destroyed')
  })
})

function issuePrivateGrant(payload: RunGrantV1) {
  getDatabase().delete(runGrants).where(eq(runGrants.runId, payload.runId)).run()
  return issueRunGrant({ ...payload, teamWorkspace: { access: 'read', mountPath: '/team' } }, {})
}
