import { closeDatabase, getDatabase, initDatabase, runs } from '@synbeat/core'
import type { ApprovalRequest, ExecutorEvent, RelayDispatchInput, RelayDispatchResult, RelayTurnContext, RunGrantV1 } from '@synbeat/types'
import { afterEach, describe, expect, it } from 'vitest'
import { issueRunGrant, sandboxApprovalPolicy } from '../security/runGrant.js'
import { MockSandboxProvider } from '../worker/mockSandboxProvider.js'
import { SandboxExecutionManager } from './sandboxExecutionManager.js'
import { SandboxOrchestratorService } from './sandboxOrchestratorService.js'

async function until(check: () => boolean): Promise<void> {
  for (let index = 0; index < 100 && !check(); index += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  if (!check()) throw new Error('condition timed out')
}

const relayContext: RelayTurnContext = {
  organizationId: 'org', roomId: 'room-a', fromAgentId: 'agent', messageId: 'msg-1', chainId: 'chain-1', hop: 1, requesterUserId: 7,
}

describe('SandboxExecutionManager', () => {
  afterEach(() => closeDatabase())
  it.each([false, true])('runs initialize, submit, exact approval, result, shutdown and cleanup (signed policy: %s)', async (withPolicy) => {
    closeDatabase(); initDatabase(':memory:')
    const now = new Date('2026-01-01T00:00:00.000Z')
    getDatabase().insert(runs).values({ id: 'run', organizationId: 'org', sessionId: 'session', workspaceId: 'workspace', state: 'running' }).run()
    const payload: RunGrantV1 = {
      version: 1, organizationId: 'org', workspaceId: 'workspace', agentId: 'agent', systemSessionId: 'session', runId: 'run', attempt: 1,
      harness: 'pi', permissionMode: 'workspace-write', workspace: { access: 'write', mountPath: '/workspace' }, skills: [],
      ...(withPolicy ? { approvalPolicy: sandboxApprovalPolicy('request') } : {}),
      network: { mode: 'offline', allowedDomains: [] }, secrets: [], limits: { cpu: 1, memoryMb: 512, diskMb: 512, pids: 64, timeoutSeconds: 60 },
      policyDecisionId: 'policy', issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    }
    const grant = issueRunGrant(payload, {})
    const provider = new MockSandboxProvider()
    const orchestrator = new SandboxOrchestratorService(provider, getDatabase(), { env: {}, clock: () => now })
    const manager = new SandboxExecutionManager(orchestrator)
    const seen: ExecutorEvent[] = []
    const execution = manager.execute({
      spec: { grant, image: `runtime@sha256:${'a'.repeat(64)}`, workspaceSource: '/workspace', skillSources: [] },
      agent: { name: 'Agent', llmProvider: 'test', llmModel: 'model', harnessConfig: {} },
      submit: { type: 'submit', query: 'work', systemPrompt: 'safe', history: [] },
      onEvent: (event) => { seen.push(event) },
      decideApproval: async () => ({ decision: 'approved' }),
    })
    await until(() => provider.launches.length === 1)
    const backend = provider.launches[0]!.backendRef
    await until(() => provider.commands(backend).some((item) => item.type === 'initialize'))
    provider.emit(backend, { type: 'ready', runId: 'run', runtimeSession: { type: 'pi', id: 'native' }, ...(withPolicy ? { approvalPolicyVersion: 1 as const } : {}) })
    await until(() => provider.commands(backend).some((item) => item.type === 'submit'))
    const approval: ApprovalRequest = { id: 'approval', sessionId: 'session', actionDigest: 'digest', toolName: 'write', toolInput: { path: 'a' }, severity: 'high', summary: 'write', createdAt: 1, timeoutMs: 1000 }
    provider.emit(backend, { type: 'approval_request', request: approval })
    await until(() => provider.commands(backend).some((item) => item.type === 'approval_decision'))
    provider.emit(backend, { type: 'result', result: { outputText: 'done' }, runtimeSession: { type: 'pi', id: 'native' } })
    provider.emit(backend, { type: 'status', state: 'completed' })
    await until(() => provider.commands(backend).some((item) => item.type === 'shutdown'))
    provider.complete(backend, { exitCode: 0 })
    await expect(execution).resolves.toMatchObject({ result: { outputText: 'done' } })
    expect(provider.commands(backend).find((item) => item.type === 'approval_decision')).toMatchObject({ requestId: 'approval', actionDigest: 'digest', decision: 'approved' })
    expect(seen.map((event) => event.type)).toEqual(['ready', 'approval_request', 'result', 'status'])
  })

  it.each(['approval', 'egress'])('destroys an old image before submit if it cannot acknowledge %s support', async missing => {
    closeDatabase(); initDatabase(':memory:')
    const now = new Date('2026-01-01T00:00:00.000Z')
    getDatabase().insert(runs).values({ id: 'run', organizationId: 'org', sessionId: 'session', workspaceId: 'workspace', state: 'running' }).run()
    const payload: RunGrantV1 = {
      version: 1, organizationId: 'org', workspaceId: 'workspace', agentId: 'agent', systemSessionId: 'session', runId: 'run', attempt: 1,
      harness: 'pi', permissionMode: 'workspace-write', workspace: { access: 'write', mountPath: '/workspace' }, skills: [],
      approvalPolicy: sandboxApprovalPolicy('full'), network: missing === 'egress' ? { mode: 'model-only', allowedDomains: ['gateway.example'], egress: { proxyOrigin: 'https://gateway.example' } } : { mode: 'offline', allowedDomains: [] }, secrets: [],
      limits: { cpu: 1, memoryMb: 512, diskMb: 512, pids: 64, timeoutSeconds: 60 },
      policyDecisionId: 'policy', issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    }
    const provider = new MockSandboxProvider()
    const manager = new SandboxExecutionManager(new SandboxOrchestratorService(provider, getDatabase(), { env: {}, clock: () => now }))
    const execution = manager.execute({
      spec: { grant: issueRunGrant(payload, {}), image: `runtime@sha256:${'a'.repeat(64)}`, workspaceSource: '/workspace', skillSources: [] },
      agent: { name: 'Agent', llmProvider: 'test', llmModel: 'model', harnessConfig: {} },
      submit: { type: 'submit', query: 'work', systemPrompt: '', history: [] },
    })
    const rejected = expect(execution).rejects.toThrow(missing === 'egress' ? 'authorized public network proxy' : 'does not support the signed approval policy')
    await until(() => provider.launches.length === 1)
    const backend = provider.launches[0]!.backendRef
    await until(() => provider.commands(backend).some(command => command.type === 'initialize'))
    provider.emit(backend, { type: 'ready', runId: 'run', runtimeSession: { type: 'pi', id: 'old-runtime' }, ...(missing === 'egress' ? { approvalPolicyVersion: 1 as const } : {}) })
    await rejected
    expect(provider.commands(backend).some(command => command.type === 'submit')).toBe(false)
    expect(provider.get(backend)?.state).toBe('destroyed')
  })

  it('answers a relay_request with a relay_result for the same request id', async () => {
    closeDatabase(); initDatabase(':memory:')
    const now = new Date('2026-01-01T00:00:00.000Z')
    getDatabase().insert(runs).values({ id: 'run', organizationId: 'org', sessionId: 'session', workspaceId: 'workspace', state: 'running' }).run()
    const payload: RunGrantV1 = {
      version: 1, organizationId: 'org', workspaceId: 'workspace', agentId: 'agent', systemSessionId: 'session', runId: 'run', attempt: 1,
      harness: 'pi', permissionMode: 'workspace-write', workspace: { access: 'write', mountPath: '/workspace' }, relay: { roomId: 'room-a' }, skills: [],
      network: { mode: 'offline', allowedDomains: [] }, secrets: [], limits: { cpu: 1, memoryMb: 512, diskMb: 512, pids: 64, timeoutSeconds: 60 },
      policyDecisionId: 'policy', issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    }
    const grant = issueRunGrant(payload, {})
    const provider = new MockSandboxProvider()
    const orchestrator = new SandboxOrchestratorService(provider, getDatabase(), { env: {}, clock: () => now })
    const manager = new SandboxExecutionManager(orchestrator)
    const dispatched: Array<{ requestId: string; context: RelayTurnContext; input: RelayDispatchInput }> = []
    const execution = manager.execute({
      spec: { grant, image: `runtime@sha256:${'a'.repeat(64)}`, workspaceSource: '/workspace', skillSources: [] },
      agent: { name: 'Agent', llmProvider: 'test', llmModel: 'model', harnessConfig: {} },
      submit: { type: 'submit', query: 'work', systemPrompt: 'safe', history: [], relayContext },
      dispatchRelay: async (request) => {
        dispatched.push(request)
        const result: RelayDispatchResult = { ok: true, messageId: 'm1', jobQueued: true }
        return result
      },
    })
    await until(() => provider.launches.length === 1)
    const backend = provider.launches[0]!.backendRef
    provider.emit(backend, { type: 'ready', runId: 'run', runtimeSession: { type: 'pi', id: 'native' } })
    await until(() => provider.commands(backend).some((item) => item.type === 'submit'))
    provider.emit(backend, { type: 'relay_request', requestId: 'relay-1', context: relayContext, input: { toAgentRef: 'Bolt', intent: 'request', content: '请接手第二步核对。' } })
    await until(() => provider.commands(backend).some((item) => item.type === 'relay_result'))
    expect(dispatched).toEqual([{
      requestId: 'relay-1', context: relayContext, input: { toAgentRef: 'Bolt', intent: 'request', content: '请接手第二步核对。' },
    }])
    expect(provider.commands(backend).find((item) => item.type === 'relay_result')).toMatchObject({
      requestId: 'relay-1', result: { ok: true, messageId: 'm1', jobQueued: true },
    })
    provider.emit(backend, { type: 'result', result: { outputText: 'done' }, runtimeSession: { type: 'pi', id: 'native' } })
    provider.emit(backend, { type: 'status', state: 'completed' })
    await until(() => provider.commands(backend).some((item) => item.type === 'shutdown'))
    provider.complete(backend, { exitCode: 0 })
    await expect(execution).resolves.toMatchObject({ result: { outputText: 'done' } })
  })

  it('fails closed when a relay_request arrives with no relay handler', async () => {
    closeDatabase(); initDatabase(':memory:')
    const now = new Date('2026-01-01T00:00:00.000Z')
    getDatabase().insert(runs).values({ id: 'run', organizationId: 'org', sessionId: 'session', workspaceId: 'workspace', state: 'running' }).run()
    const payload: RunGrantV1 = {
      version: 1, organizationId: 'org', workspaceId: 'workspace', agentId: 'agent', systemSessionId: 'session', runId: 'run', attempt: 1,
      harness: 'pi', permissionMode: 'workspace-write', workspace: { access: 'write', mountPath: '/workspace' }, skills: [],
      network: { mode: 'offline', allowedDomains: [] }, secrets: [], limits: { cpu: 1, memoryMb: 512, diskMb: 512, pids: 64, timeoutSeconds: 60 },
      policyDecisionId: 'policy', issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    }
    const grant = issueRunGrant(payload, {})
    const provider = new MockSandboxProvider()
    const orchestrator = new SandboxOrchestratorService(provider, getDatabase(), { env: {}, clock: () => now })
    const manager = new SandboxExecutionManager(orchestrator)
    const execution = manager.execute({
      spec: { grant, image: `runtime@sha256:${'a'.repeat(64)}`, workspaceSource: '/workspace', skillSources: [] },
      agent: { name: 'Agent', llmProvider: 'test', llmModel: 'model', harnessConfig: {} },
      submit: { type: 'submit', query: 'work', systemPrompt: 'safe', history: [] },
    })
    await until(() => provider.launches.length === 1)
    const backend = provider.launches[0]!.backendRef
    provider.emit(backend, { type: 'ready', runId: 'run', runtimeSession: { type: 'pi', id: 'native' } })
    await until(() => provider.commands(backend).some((item) => item.type === 'submit'))
    provider.emit(backend, { type: 'relay_request', requestId: 'relay-1', context: relayContext, input: { toAgentRef: 'Bolt', intent: 'request', content: 'x' } })
    await expect(execution).rejects.toThrow('no relay handler')
    // The failure path tears the sandbox down (cancel then destroy).
    await until(() => provider.get(backend)?.state === 'destroyed')
  })
})
