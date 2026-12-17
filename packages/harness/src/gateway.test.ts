import { describe, expect, it, vi } from 'vitest'
import type {
  AgentConfig,
  InterruptState,
  RuntimeDriver,
  RuntimeMessageDeliveryMode,
  RuntimeSessionRef,
  RuntimeSessionRequest,
  RuntimeSubmitHandle,
  RuntimeSubmitRequest,
} from '@synbeat/types'
import { RuntimeGateway } from './gateway.js'
import { RuntimeDriverRegistry } from './registry.js'

const agent: AgentConfig = {
  id: 'agent-1', name: 'gateway test agent', harnessKind: 'fake', harnessConfig: { kind: 'fake' },
  llmProvider: 'test', llmModel: 'test-model', capabilities: [], createdBy: 'test', createdAt: new Date(0).toISOString(),
}

class FakeRuntimeDriver implements RuntimeDriver {
  readonly descriptor = { id: 'fake', kind: 'fake', displayName: 'External Fake', version: '1.0' }
  readonly features = {
    textStreaming: { status: 'supported' as const },
    followUp: { status: 'supported' as const },
    steer: { status: 'supported' as const },
  }
  readonly created: RuntimeSessionRequest[] = []
  readonly delivered: Array<{ runId: string; message: string; mode: RuntimeMessageDeliveryMode }> = []
  interrupt?: InterruptState
  closed = false

  canUse() { return { usable: true } }

  async createSession(request: RuntimeSessionRequest): Promise<RuntimeSessionRef> {
    this.created.push(request)
    return request.runtimeSession ?? { type: 'fake', id: request.systemSessionId || 'generated' }
  }

  submit(ref: RuntimeSessionRef, request: RuntimeSubmitRequest): RuntimeSubmitHandle {
    const runId = 'run-1'
    const events = (async function* () {
      yield { type: 'run.started' as const, runId, source: 'fake', payload: { task: request.query } }
      yield { type: 'text_delta' as const, runId, source: 'fake', delta: 'ok', partial: 'ok' }
      yield { type: 'run.completed' as const, runId, source: 'fake' }
    })()
    return {
      runId,
      events,
      result: Promise.resolve({ outputText: 'ok', runtimeSessionId: ref.id }),
      cancel: async () => {},
    }
  }

  async sendMessage(_ref: RuntimeSessionRef, runId: string, message: string, mode: RuntimeMessageDeliveryMode): Promise<void> {
    this.delivered.push({ runId, message, mode })
  }

  getInterruptState(): InterruptState | undefined { return this.interrupt }
  clearInterruptState(): void { this.interrupt = undefined }
  async closeSession(): Promise<void> { this.closed = true }
}

describe('RuntimeGateway native driver routing', () => {
  it('loads an external RuntimeDriver through the registry without gateway changes', async () => {
    const driver = new FakeRuntimeDriver()
    const registry = new RuntimeDriverRegistry().register({
      descriptor: driver.descriptor,
      features: driver.features,
      createDriver: async () => driver,
    })
    const gateway = new RuntimeGateway(registry)
    expect(gateway.listDescriptors()).toEqual([expect.objectContaining({ id: 'fake', displayName: 'External Fake' })])
    const ref = await gateway.createSession({ agentConfig: agent, systemSessionId: 'external-1' })
    const events = []
    const handle = gateway.submit(ref, { query: 'hello' })
    for await (const event of handle.events) events.push(event)
    await expect(handle.result).resolves.toMatchObject({ outputText: 'ok' })
    expect(events.map((event) => event.type)).toEqual(['run.started', 'text_delta', 'run.completed'])
    expect(driver.created).toHaveLength(1)
  })

  it('constructs one lazy driver for concurrent sessions', async () => {
    const driver = new FakeRuntimeDriver()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const factory = vi.fn(async () => { await gate; return driver })
    const gateway = new RuntimeGateway(new RuntimeDriverRegistry().register({ descriptor: driver.descriptor, features: driver.features, createDriver: factory }))
    const first = gateway.createSession({ agentConfig: agent, systemSessionId: 'first' })
    const second = gateway.createSession({ agentConfig: agent, systemSessionId: 'second' })
    await vi.waitFor(() => expect(factory).toHaveBeenCalledTimes(1))
    release()
    expect((await Promise.all([first, second])).map(ref => ref.id)).toEqual(['first', 'second'])
    expect(driver.created).toHaveLength(2)
  })

  it('serializes a foreground open after warmup and applies its changed permission floor', async () => {
    const driver = new FakeRuntimeDriver()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const nativeOpen = driver.createSession.bind(driver)
    driver.createSession = async request => { if (!driver.created.length) { driver.created.push(request); await gate; return { type: 'fake', id: 'warm' } }; return nativeOpen(request) }
    const gateway = new RuntimeGateway().registerRuntimeDriver(driver)
    const warming = gateway.createSession({ agentConfig: agent, systemSessionId: 'same' })
    const foreground = gateway.createSession({ agentConfig: { ...agent, harnessConfig: { kind: 'fake', permissionMode: 'explore' } }, systemSessionId: 'same' })
    await vi.waitFor(() => expect(driver.created).toHaveLength(1))
    release()
    await Promise.all([warming, foreground])
    expect(driver.created[1].runtimeSession?.id).toBe('warm')
    expect(driver.created[1].agentConfig.harnessConfig.permissionMode).toBe('explore')
  })

  it('bounds a queued foreground caller without dropping the initialization barrier', async () => {
    const driver = new FakeRuntimeDriver()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const nativeOpen = driver.createSession.bind(driver)
    let calls = 0
    driver.createSession = async request => { calls++; if (calls === 1) await gate; return nativeOpen(request) }
    const gateway = new RuntimeGateway().registerRuntimeDriver(driver)
    const warming = gateway.createSession({ agentConfig: agent, systemSessionId: 'deadline' })
    const timedOut = gateway.createSession({ agentConfig: agent, systemSessionId: 'deadline', deadlineAt: Date.now() + 30 })
    await expect(timedOut).rejects.toThrow('time limit')
    const next = gateway.createSession({ agentConfig: agent, systemSessionId: 'deadline' })
    await Promise.resolve()
    expect(calls).toBe(1)
    release()
    await Promise.all([warming, next])
    expect(calls).toBe(2)
  })

  it('delegates active messages, interrupt state, and close to the owning driver', async () => {
    const driver = new FakeRuntimeDriver()
    const gateway = new RuntimeGateway().registerRuntimeDriver(driver)
    const ref = await gateway.createSession({ agentConfig: agent, systemSessionId: 'session-1' })
    expect(await gateway.sendMessage(ref, 'run-1', 'later', 'follow_up')).toBe(true)
    expect(await gateway.sendMessage(ref, 'run-1', 'change', 'steer')).toBe(true)
    expect(driver.delivered).toEqual([
      { runId: 'run-1', message: 'later', mode: 'follow_up' },
      { runId: 'run-1', message: 'change', mode: 'steer' },
    ])
    driver.interrupt = { interrupted: true, reason: 'cancelled', timestamp: 1 }
    expect(gateway.getInterruptState(ref)?.reason).toBe('cancelled')
    gateway.clearInterruptState(ref)
    expect(gateway.getInterruptState(ref)).toBeUndefined()
    await gateway.closeSession(ref)
    expect(driver.closed).toBe(true)
  })
})
