import { closeDatabase, events, getDatabase, initDatabase, runs, workspaceRunLeases } from '@synbeat/core'
import type { ApprovalService, RelayDispatchResult, RelayDispatcher, RelayTurnContext, RunGrantV1 } from '@synbeat/types'
import { and, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { issueRunGrant } from '../security/runGrant.js'
import { MockSandboxProvider } from '../worker/mockSandboxProvider.js'
import { SandboxExecutionManager } from './sandboxExecutionManager.js'
import { SandboxOrchestratorService } from './sandboxOrchestratorService.js'
import { createSandboxRuntimeHandle, sameRelayContext } from './sandboxRuntimeHandle.js'

async function until(check: () => boolean): Promise<void> {
  for (let index = 0; index < 200 && !check(); index += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  if (!check()) throw new Error('condition timed out')
}

const relayContext: RelayTurnContext = {
  organizationId: 'org', roomId: 'room-a', fromAgentId: 'agent', messageId: 'msg-1', chainId: 'chain-1', hop: 1, requesterUserId: 7,
}

const stubApprovals: ApprovalService = {
  createRequest: async (request) => ({ ...request, id: 'approval', createdAt: Date.now(), actionDigest: 'digest' }),
  waitForDecision: async () => 'approved',
  approve: async () => undefined,
  reject: async () => undefined,
  getPendingRequests: async () => [],
  cancelAllPending: async () => undefined,
}

describe('sameRelayContext', () => {
  it('requires every field to match exactly', () => {
    expect(sameRelayContext(relayContext, relayContext)).toBe(true)
    expect(sameRelayContext(undefined, relayContext)).toBe(false)
    for (const drift of [
      { ...relayContext, organizationId: 'other' },
      { ...relayContext, roomId: 'room-b' },
      { ...relayContext, fromAgentId: 'other-agent' },
      { ...relayContext, messageId: 'msg-2' },
      { ...relayContext, chainId: 'chain-2' },
      { ...relayContext, hop: 2 },
      { ...relayContext, requesterUserId: 8 },
    ]) {
      expect(sameRelayContext(drift, relayContext)).toBe(false)
    }
  })
})

describe('createSandboxRuntimeHandle relay guard', () => {
  afterEach(() => closeDatabase())

  function setup() {
    closeDatabase(); initDatabase(':memory:')
    const now = new Date('2026-01-01T00:00:00.000Z')
    getDatabase().insert(runs).values({ id: 'run', organizationId: 'org', sessionId: 'session', workspaceId: 'workspace', state: 'running' }).run()
    const payload: RunGrantV1 = {
      version: 1, organizationId: 'org', workspaceId: 'workspace', agentId: 'agent', systemSessionId: 'session', runId: 'run', attempt: 1,
      harness: 'pi', permissionMode: 'workspace-write', workspace: { access: 'write', mountPath: '/workspace' }, relay: { roomId: 'room-a' }, skills: [],
      network: { mode: 'offline', allowedDomains: [] }, secrets: [], limits: { cpu: 1, memoryMb: 512, diskMb: 512, pids: 64, timeoutSeconds: 60 },
      policyDecisionId: 'policy', issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    }
    const provider = new MockSandboxProvider()
    const orchestrator = new SandboxOrchestratorService(provider, getDatabase(), { env: {}, clock: () => now })
    return { provider, manager: new SandboxExecutionManager(orchestrator), grant: issueRunGrant(payload, {}) }
  }

  it('publishes completion only after the container and Workspace lease are cleaned up', async () => {
    const { provider, manager, grant } = setup()
    const handle = createSandboxRuntimeHandle({
      runId: 'run', manager, spec: { grant, image: `runtime@sha256:${'a'.repeat(64)}`, workspaceSource: '/workspace', skillSources: [] },
      agent: { name: 'Agent', llmProvider: 'test', llmModel: 'model', harnessConfig: {} },
      submit: { type: 'submit', query: 'work', systemPrompt: 'safe', history: [] },
      approvals: stubApprovals,
    })
    await until(() => provider.launches.length === 1)
    const backend = provider.launches[0]!.backendRef
    provider.emit(backend, { type: 'ready', runId: 'run', runtimeSession: { type: 'pi', id: 'native' } })
    await until(() => provider.commands(backend).some((item) => item.type === 'submit'))
    provider.emit(backend, { type: 'agent_event', event: { type: 'run.completed', runId: 'run', source: 'pi' } })
    provider.emit(backend, { type: 'result', result: { outputText: 'done' }, runtimeSession: { type: 'pi', id: 'native' } })
    provider.emit(backend, { type: 'status', state: 'completed' })
    await until(() => provider.commands(backend).some((item) => item.type === 'shutdown'))
    expect(getDatabase().select().from(workspaceRunLeases).all().some((lease) => !lease.releasedAt)).toBe(true)
    const next = handle.events[Symbol.asyncIterator]().next()
    let published = false
    void next.then(() => { published = true })
    await Promise.resolve()
    expect(published).toBe(false)
    provider.complete(backend, { exitCode: 0 })
    expect((await next).value?.type).toBe('run.completed')
    expect(getDatabase().select().from(workspaceRunLeases).all().every((lease) => Boolean(lease.releasedAt))).toBe(true)
    await expect(handle.result).resolves.toMatchObject({ outputText: 'done' })
  })

  it('dispatches with the Hub-held context when the echo matches', async () => {
    const { provider, manager, grant } = setup()
    const calls: Array<{ context: RelayTurnContext | undefined; to: string }> = []
    const originalDispatcher: RelayDispatcher = {
      dispatch: async (context, input) => {
        calls.push({ context, to: input.toAgentRef })
        return { ok: true, messageId: 'm1', jobQueued: true }
      },
    }
    const handle = createSandboxRuntimeHandle({
      runId: 'run', manager, spec: { grant, image: `runtime@sha256:${'a'.repeat(64)}`, workspaceSource: '/workspace', skillSources: [] },
      agent: { name: 'Agent', llmProvider: 'test', llmModel: 'model', harnessConfig: {} },
      submit: { type: 'submit', query: 'work', systemPrompt: 'safe', history: [], relayContext },
      approvals: stubApprovals,
      relay: { dispatcher: originalDispatcher, context: relayContext },
    })
    void handle.result.catch(() => undefined)
    await until(() => provider.launches.length === 1)
    const backend = provider.launches[0]!.backendRef
    provider.emit(backend, { type: 'ready', runId: 'run', runtimeSession: { type: 'pi', id: 'native' } })
    await until(() => provider.commands(backend).some((item) => item.type === 'submit'))
    // Key-order-shuffled but field-identical echo must still pass.
    const shuffled = { hop: relayContext.hop, roomId: relayContext.roomId, requesterUserId: relayContext.requesterUserId, organizationId: relayContext.organizationId, chainId: relayContext.chainId, fromAgentId: relayContext.fromAgentId, messageId: relayContext.messageId }
    provider.emit(backend, { type: 'relay_request', requestId: 'relay-1', context: shuffled, input: { toAgentRef: 'Bolt', intent: 'request', content: '请接手' } })
    await until(() => provider.commands(backend).some((item) => item.type === 'relay_result'))
    expect(calls).toEqual([{ context: relayContext, to: 'Bolt' }])
    expect(provider.commands(backend).find((item) => item.type === 'relay_result')).toMatchObject({ requestId: 'relay-1', result: { ok: true } })
    provider.emit(backend, { type: 'result', result: { outputText: 'done' }, runtimeSession: { type: 'pi', id: 'native' } })
    provider.emit(backend, { type: 'status', state: 'completed' })
    await until(() => provider.commands(backend).some((item) => item.type === 'shutdown'))
    provider.complete(backend, { exitCode: 0 })
    await expect(handle.result).resolves.toMatchObject({ outputText: 'done' })
  })

  it('denies a mismatched echo, audits it, and never calls the dispatcher', async () => {
    const { provider, manager, grant } = setup()
    const dispatcher: RelayDispatcher = {
      dispatch: async (): Promise<RelayDispatchResult> => ({ ok: true, messageId: 'never', jobQueued: true }),
    }
    const handle = createSandboxRuntimeHandle({
      runId: 'run', manager, spec: { grant, image: `runtime@sha256:${'a'.repeat(64)}`, workspaceSource: '/workspace', skillSources: [] },
      agent: { name: 'Agent', llmProvider: 'test', llmModel: 'model', harnessConfig: {} },
      submit: { type: 'submit', query: 'work', systemPrompt: 'safe', history: [], relayContext },
      approvals: stubApprovals,
      relay: { dispatcher, context: relayContext },
    })
    void handle.result.catch(() => undefined)
    await until(() => provider.launches.length === 1)
    const backend = provider.launches[0]!.backendRef
    provider.emit(backend, { type: 'ready', runId: 'run', runtimeSession: { type: 'pi', id: 'native' } })
    await until(() => provider.commands(backend).some((item) => item.type === 'submit'))
    // A compromised executor tries to relay as a different agent.
    provider.emit(backend, { type: 'relay_request', requestId: 'relay-1', context: { ...relayContext, fromAgentId: 'other-agent' }, input: { toAgentRef: 'Bolt', intent: 'request', content: 'x' } })
    await until(() => provider.commands(backend).some((item) => item.type === 'relay_result'))
    expect(provider.commands(backend).find((item) => item.type === 'relay_result')).toMatchObject({
      requestId: 'relay-1', result: { ok: false, error: 'Relay context mismatch' },
    })
    expect(getDatabase().select().from(events).where(and(eq(events.action, 'runtime.relay_context_mismatch'), eq(events.objectId, 'run'))).all()).toHaveLength(1)
    provider.emit(backend, { type: 'result', result: { outputText: 'done' }, runtimeSession: { type: 'pi', id: 'native' } })
    provider.emit(backend, { type: 'status', state: 'completed' })
    await until(() => provider.commands(backend).some((item) => item.type === 'shutdown'))
    provider.complete(backend, { exitCode: 0 })
    await expect(handle.result).resolves.toMatchObject({ outputText: 'done' })
  })
})
