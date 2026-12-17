import { getRelayDispatcher, setRelayDispatcher } from '@synbeat/harness'
import { signRunGrant } from '@synbeat/security'
import type {
  ExecutorCommand, ExecutorEvent, RelayTurnContext, RunGrantV1, RuntimeSessionRef, RuntimeStreamEvent, RuntimeSubmitHandle, RuntimeSubmitRequest, RuntimeTurnResult,
} from '@synbeat/types'
import { afterEach, describe, expect, it } from 'vitest'
import { ExecutorRelayBridge, RuntimeExecutor, type ExecutorGateway } from './runtime.js'

const now = new Date('2026-01-01T00:00:00.000Z')

const relayContext: RelayTurnContext = {
  organizationId: 'org', roomId: 'room-a', fromAgentId: 'agent-a', messageId: 'msg-1', chainId: 'chain-1', hop: 1, requesterUserId: 7,
}

function payload(relay?: { roomId: string }): RunGrantV1 {
  return {
    version: 1, organizationId: 'org', workspaceId: 'workspace', agentId: 'agent', systemSessionId: 'session', runId: 'run', attempt: 1,
    harness: 'pi', permissionMode: 'workspace-write', workspace: { access: 'write', mountPath: '/workspace' }, skills: [],
    network: { mode: 'model-only', allowedDomains: [] }, secrets: [],
    limits: { cpu: 2, memoryMb: 2048, diskMb: 4096, pids: 256, timeoutSeconds: 60 }, policyDecisionId: 'policy',
    issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    ...(relay ? { relay } : {}),
  }
}

function initialize(relay?: { roomId: string }): Extract<ExecutorCommand, { type: 'initialize' }> {
  return {
    type: 'initialize', grant: signRunGrant(payload(relay), {}),
    agent: { name: 'Agent', llmProvider: 'test', llmModel: 'test-model', harnessConfig: {} },
  }
}

class FakeGateway implements ExecutorGateway {
  readonly session: RuntimeSessionRef = { type: 'pi', id: 'native-session' }
  closed = false
  readonly submitRequests: RuntimeSubmitRequest[] = []
  async createSession() { return this.session }
  submit(_session: RuntimeSessionRef, request: RuntimeSubmitRequest): RuntimeSubmitHandle {
    this.submitRequests.push(request)
    const stream = async function* (): AsyncGenerator<RuntimeStreamEvent> {
      yield { type: 'run.started', runId: 'native-run', source: 'fake', payload: { task: 'hello' } }
      yield { type: 'run.completed', runId: 'native-run', source: 'fake' }
    }
    const result: RuntimeTurnResult = { outputText: 'done', runtimeSessionId: this.session.id }
    return { runId: 'native-run', events: stream(), result: Promise.resolve(result), cancel: async () => undefined }
  }
  async closeSession() { this.closed = true }
}

afterEach(() => setRelayDispatcher(null))

describe('ExecutorRelayBridge', () => {
  it('fails closed when disabled or without a turn context', async () => {
    const emitted: ExecutorEvent[] = []
    const bridge = new ExecutorRelayBridge((event) => emitted.push(event))
    await expect(bridge.dispatch(relayContext, { toAgentRef: 'Bolt', intent: 'request', content: 'hi' })).resolves.toMatchObject({ ok: false })
    bridge.enable()
    await expect(bridge.dispatch(undefined, { toAgentRef: 'Bolt', intent: 'request', content: 'hi' })).resolves.toMatchObject({ ok: false })
    expect(emitted).toHaveLength(0)
  })

  it('round-trips a relay request and ignores unknown or late results', async () => {
    const emitted: ExecutorEvent[] = []
    const bridge = new ExecutorRelayBridge((event) => emitted.push(event))
    bridge.enable()
    const pending = bridge.dispatch(relayContext, { toAgentRef: 'Bolt', intent: 'request', content: '请接手第二步核对。' })
    const request = emitted.find((event) => event.type === 'relay_request')
    expect(request).toMatchObject({ type: 'relay_request', input: { toAgentRef: 'Bolt', intent: 'request' } })
    if (!request || request.type !== 'relay_request') throw new Error('relay_request missing')
    expect(request.context).toEqual(relayContext)
    expect(bridge.resolveResult('unknown-id', { ok: true, messageId: 'm', jobQueued: true })).toBe(false)
    expect(bridge.resolveResult(request.requestId, { ok: true, messageId: 'm1', jobQueued: true })).toBe(true)
    await expect(pending).resolves.toEqual({ ok: true, messageId: 'm1', jobQueued: true })
    expect(bridge.resolveResult(request.requestId, { ok: true, messageId: 'm2', jobQueued: true })).toBe(false)
  })

  it('times out a request that the Hub never answers', async () => {
    const bridge = new ExecutorRelayBridge(() => undefined, 10)
    bridge.enable()
    await expect(bridge.dispatch(relayContext, { toAgentRef: 'Bolt', intent: 'fyi', content: 'note' }))
      .resolves.toEqual({ ok: false, error: 'Relay request timed out' })
  })

  it('resolves every pending request on cancelAll', async () => {
    const bridge = new ExecutorRelayBridge(() => undefined, 60_000)
    bridge.enable()
    const pending = bridge.dispatch(relayContext, { toAgentRef: 'Bolt', intent: 'request', content: 'x' })
    bridge.cancelAll()
    await expect(pending).resolves.toEqual({ ok: false, error: 'Relay request was cancelled' })
  })
})

describe('RuntimeExecutor relay wiring', () => {
  it.each(['pi','dsh','opencode','hermes'] as const)('installs the authorized platform bridge for %s and forwards the turn context', async harness => {
    const emitted: ExecutorEvent[] = []
    const gateway = new FakeGateway()
    const executor = new RuntimeExecutor({ emit: (event) => emitted.push(event), gateway, env: {}, now: () => now })
    const command=initialize({ roomId: 'room-a' })
    command.grant=signRunGrant({...payload({roomId:'room-a'}),harness}, {})
    await executor.handle(command)
    expect(getRelayDispatcher()).not.toBeNull()
    await executor.handle({ type: 'submit', query: 'hello', systemPrompt: 'safe', history: [], relayContext })
    expect(gateway.submitRequests[0]?.relayContext).toEqual(relayContext)
    // A relay_result for an unknown id is dropped silently, not fatal.
    await expect(executor.handle({ type: 'relay_result', requestId: 'missing', result: { ok: true, messageId: 'm', jobQueued: true } })).resolves.toBe(false)
  })

  it('leaves the dispatcher unset without a relay grant', async () => {
    const executor = new RuntimeExecutor({ emit: () => undefined, gateway: new FakeGateway(), env: {}, now: () => now })
    await executor.handle(initialize())
    expect(getRelayDispatcher()).toBeNull()
  })
})
