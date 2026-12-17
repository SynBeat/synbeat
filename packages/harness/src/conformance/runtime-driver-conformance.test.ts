import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type {
  AgentConfig,
  InterruptState,
  RuntimeDriver,
  RuntimeSessionRef,
  RuntimeSessionRequest,
  RuntimeStreamEvent,
  RuntimeSubmitHandle,
  RuntimeSubmitRequest,
  RuntimeTurnResult,
} from '@synbeat/types'
import { RuntimeGateway } from '../gateway.js'
import { createBuiltinRuntimeRegistry } from '../registry.js'
import { DshAcpDriver } from '../drivers/dsh-acp.js'
import { PiEventMapper } from '../event-mappers/pi.js'
import { collectRuntimeEvents, featureMatrixShape, terminalRuntimeEvents, unsupportedFeatureClaims } from './runtime-driver-conformance.js'

class EventQueue {
  private readonly values: RuntimeStreamEvent[] = []
  private readonly waiters: Array<(value: IteratorResult<RuntimeStreamEvent>) => void> = []
  private ended = false

  push(event: RuntimeStreamEvent): void {
    const waiter = this.waiters.shift()
    if (waiter) waiter({ value: event, done: false })
    else this.values.push(event)
  }

  end(): void {
    this.ended = true
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true })
  }

  async *events(): AsyncIterable<RuntimeStreamEvent> {
    while (true) {
      if (this.values.length > 0) yield this.values.shift()!
      else if (this.ended) return
      else {
        const next = await new Promise<IteratorResult<RuntimeStreamEvent>>((resolve) => this.waiters.push(resolve))
        if (next.done) return
        yield next.value
      }
    }
  }
}

interface FakeSession {
  ref: RuntimeSessionRef
  active?: { runId: string; cancelRequested: boolean; cancel: () => void }
  interrupt?: InterruptState
}

class ConformantFakeDriver implements RuntimeDriver {
  readonly descriptor = { id: 'conformant-fake', kind: 'conformant-fake', displayName: 'Conformant Fake', version: '1.0.0' }
  readonly features = {
    textStreaming: { status: 'supported' as const },
    reasoningStreaming: { status: 'supported' as const },
    cancellation: { status: 'supported' as const, mode: 'cooperative' },
    abort: { status: 'supported' as const, mode: 'cooperative' },
    followUp: { status: 'supported' as const, mode: 'native_queue' },
    steer: { status: 'supported' as const, mode: 'native_queue' },
    close: { status: 'supported' as const },
  }
  readonly sessions = new Map<string, FakeSession>()
  cancelCalls = 0

  canUse() { return { usable: true } }

  async createSession(request: RuntimeSessionRequest): Promise<RuntimeSessionRef> {
    const ref = request.runtimeSession ?? { type: this.descriptor.kind, id: request.systemSessionId || randomUUID() }
    const prior = this.sessions.get(ref.id)
    if (prior?.active) throw new Error(`Runtime session ${ref.id} is busy`)
    this.sessions.set(ref.id, prior ?? { ref })
    return ref
  }

  submit(ref: RuntimeSessionRef, request: RuntimeSubmitRequest): RuntimeSubmitHandle {
    const session = this.sessions.get(ref.id)
    if (!session) throw new Error(`Runtime session not found: ${ref.id}`)
    if (session.active) throw new Error(`Runtime session ${ref.id} already has an active run`)
    const runId = randomUUID()
    const queue = new EventQueue()
    let cancelled = false
    let release: (() => void) | undefined
    const wait = new Promise<void>((resolve) => { release = resolve })
    const active = { runId, cancelRequested: false, cancel: () => { cancelled = true; release?.() } }
    session.active = active
    const result = Promise.resolve().then(async (): Promise<RuntimeTurnResult> => {
      queue.push({ type: 'run.started', runId, source: this.descriptor.id, payload: { task: request.query } })
      queue.push({ type: 'reasoning_delta', runId, source: this.descriptor.id, delta: 'thinking', partial: 'thinking' })
      queue.push({ type: 'text_delta', runId, source: this.descriptor.id, delta: 'answer', partial: 'answer' })
      if (request.query === 'hold') await wait
      if (cancelled) {
        session.interrupt = { interrupted: true, reason: 'cancelled', timestamp: Date.now(), partialOutput: 'answer', danglingToolCalls: [] }
        queue.push({ type: 'run.cancelled', runId, source: this.descriptor.id, reason: 'cancelled' })
        return { outputText: 'answer', error: 'cancelled' }
      }
      if (request.query === 'fail') {
        queue.push({ type: 'run.failed', runId, source: this.descriptor.id, message: 'expected failure' })
        return { outputText: 'answer', error: 'expected failure' }
      }
      session.interrupt = undefined
      queue.push({ type: 'run.completed', runId, source: this.descriptor.id })
      return { outputText: 'answer' }
    }).finally(() => {
      if (session.active?.runId === runId) session.active = undefined
      queue.end()
    })
    return { runId, events: queue.events(), result, cancel: () => this.cancelTurn(ref, runId) }
  }

  async cancelTurn(ref: RuntimeSessionRef, runId: string): Promise<void> {
    const active = this.sessions.get(ref.id)?.active
    if (!active || active.runId !== runId) return
    if (active.cancelRequested) return
    active.cancelRequested = true
    this.cancelCalls += 1
    active.cancel()
  }

  async sendMessage(): Promise<void> {}
  async closeSession(ref: RuntimeSessionRef): Promise<void> { this.sessions.delete(ref.id) }
  getInterruptState(sessionId: string): InterruptState | undefined { return this.sessions.get(sessionId)?.interrupt }
  clearInterruptState(sessionId: string): void { if (this.sessions.get(sessionId)) this.sessions.get(sessionId)!.interrupt = undefined }
}

const agent: AgentConfig = {
  id: 'fake-agent', name: 'Fake', harnessKind: 'conformant-fake', harnessConfig: { kind: 'conformant-fake' },
  llmProvider: 'fake', llmModel: 'fake', capabilities: [], createdBy: 'test', createdAt: new Date(0).toISOString(),
}

describe('RuntimeDriver conformance kit', () => {
  it('locks session single-flight, cancellation, terminal events, and interrupt state', async () => {
    const driver = new ConformantFakeDriver()
    const gateway = new RuntimeGateway().registerRuntimeDriver(driver)
    const ref = await gateway.createSession({ agentConfig: agent, systemSessionId: 'session-1' })

    for (const query of ['complete', 'fail']) {
      const events = await collectRuntimeEvents(gateway.submit(ref, { query }))
      expect(events[0]).toMatchObject({ type: 'run.started' })
      expect(terminalRuntimeEvents(events)).toHaveLength(1)
      expect(terminalRuntimeEvents(events)[0]?.type).toBe(query === 'fail' ? 'run.failed' : 'run.completed')
    }

    const held = gateway.submit(ref, { query: 'hold' })
    expect(() => gateway.submit(ref, { query: 'overlap' })).toThrow(/active run/)
    await held.cancel()
    await held.cancel()
    const cancelled = await collectRuntimeEvents(held)
    expect(driver.cancelCalls).toBe(1)
    expect(terminalRuntimeEvents(cancelled)).toEqual([expect.objectContaining({ type: 'run.cancelled' })])
    expect(gateway.getInterruptState(ref)).toMatchObject({ interrupted: true, reason: 'cancelled', partialOutput: 'answer' })
    gateway.clearInterruptState(ref)
    expect(gateway.getInterruptState(ref)).toBeUndefined()
    expect(unsupportedFeatureClaims(driver)).toEqual([])
  })
})

describe('built-in feature declarations', () => {
  it('pins Pi 0.84.3 and DSH ACP v1 matrices to executable driver paths', async () => {
    const registry = createBuiltinRuntimeRegistry()
    const pi = registry.get('pi')!
    const dsh = registry.get('dsh')!
    expect(pi.descriptor.version).toBe('0.84.3')
    expect(dsh.descriptor.version).toBe('0.2.0-rc.2/acp-v1')

    const piDriver = await pi.createDriver()
    const dshDriver = await dsh.createDriver()
    expect(featureMatrixShape(pi.features)).toEqual(featureMatrixShape(piDriver.features))
    expect(featureMatrixShape(dsh.features)).toEqual(featureMatrixShape(dshDriver.features))
    expect(unsupportedFeatureClaims(piDriver, pi.features, {
      approval: (driver) => typeof (driver as any).approvalService?.createRequest === 'function',
    })).toEqual([])
    expect(new PiEventMapper().convert({
      type: 'message_update',
      assistantMessageEvent: { type: 'thinking_delta', delta: 'reason', partial: { content: [{ type: 'thinking', thinking: 'reason' }] } },
    } as any)).toEqual([{ type: 'reasoning_delta', delta: 'reason', partial: 'reason' }])
    // Exercise the actual ACP session projection, rather than accepting a flag.
    let projected: unknown
    const projectionDriver = new DshAcpDriver(async () => ({
      newSession: async (params) => { projected = params.mcpServers; return { sessionId: 'probe-mcp' } },
      resumeSession: async () => ({}),
      setSessionConfigOption: async () => ({ configOptions: [] }),
      prompt: async () => ({ stopReason: 'end_turn' }),
      cancel: async () => {},
      closeSession: async () => {},
      dispose: async () => {},
    }))
    const projectionRef = await projectionDriver.createSession({
      agentConfig: { ...agent, harnessKind: 'dsh', harnessConfig: { kind: 'dsh' }, llmProvider: '', llmModel: '', catalogMcps: [{ id: 'probe', version: '1', name: 'Probe', transport: 'http', url: 'https://mcp.example.test/probe', sha256: 'a'.repeat(64) }] },
      workspace: '/tmp/synbeat-conformance', systemSessionId: 'probe-mcp',
    })
    expect(projected).toEqual([{ type: 'http', name: 'Probe', url: 'https://mcp.example.test/probe', headers: [] }])
    await projectionDriver.closeSession(projectionRef)
    expect(unsupportedFeatureClaims(dshDriver, dsh.features, {
      approval: (driver) => typeof (driver as any).approvals?.createRequest === 'function',
      subagents: (driver) => driver instanceof DshAcpDriver,
      mcpProjection: (driver) => driver instanceof DshAcpDriver && Array.isArray(projected) && projected.length === 1,
    })).toEqual([])
  })
})
