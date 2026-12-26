import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentConfig, RuntimeDriver, RuntimeSessionRequest, RuntimeTurnResult } from '@synbeat/types'
import { RuntimeDriverRegistry } from '@synbeat/harness'
import { nativeSessionPolicy, SessionRuntimeGateway } from './sessionRuntimeGateway.js'

const agent: AgentConfig = { id: 'agent', name: 'Agent', harnessKind: 'fake', harnessConfig: { kind: 'fake', organizationId: 'org' }, llmProvider: 'fixture', llmModel: 'fixture', capabilities: [], createdBy: 'owner', createdAt: '' }
const request = (id: string): RuntimeSessionRequest => ({ agentConfig: agent, systemSessionId: id, workspace: '/workspace' })
const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}
function setup(policy: Partial<ReturnType<typeof nativeSessionPolicy>> = {}) {
  const result = deferred<RuntimeTurnResult>()
  const driver: RuntimeDriver = {
    descriptor: { id: 'fake', kind: 'fake', displayName: 'fixture', version: '1' }, features: {},
    canUse: () => ({ usable: true }),
    createSession: vi.fn(async input => input.runtimeSession || { type: 'fake', id: input.systemSessionId! }),
    submit: vi.fn(() => ({ runId: 'run', result: result.promise, events: (async function* () {})(), cancel: async () => {} })),
    closeSession: vi.fn(async () => {}), prewarm: vi.fn(async () => {}), compactSession: vi.fn(async () => ({ summary: 'compact' })),
  }
  const gateway = new SessionRuntimeGateway({ idleMs: 1000, maxLifetimeMs: 10_000, maxSessions: 2, ...policy }, new RuntimeDriverRegistry())
  gateway.registerRuntimeDriver(driver)
  return { gateway, driver, result }
}
afterEach(() => vi.useRealTimers())

describe('Team native session residency', () => {
  it('retains the same native ref between turns, revalidating changed runtime configuration', async () => {
    const { gateway, driver, result } = setup()
    const first = await gateway.createSession(request('chat'))
    const handle = gateway.submit(first, { query: 'first', history: [] })
    result.resolve({ outputText: 'done' }); await handle.result
    const second = await gateway.createSession({ ...request('chat'), agentConfig: { ...agent, llmModel: 'new-model' } })
    expect(second).toEqual(first)
    expect(driver.createSession).toHaveBeenLastCalledWith(expect.objectContaining({ agentConfig: expect.objectContaining({ llmModel: 'new-model' }), runtimeSession: first }))
    expect(driver.closeSession).not.toHaveBeenCalled()
    await gateway.closeSession(second)
  })

  it('automatically retires idle sessions and permits restoration from the durable ref', async () => {
    vi.useFakeTimers()
    const { gateway, driver } = setup()
    const ref = await gateway.createSession(request('chat'))
    await vi.advanceTimersByTimeAsync(1001)
    expect(driver.closeSession).toHaveBeenCalledWith(ref)
    expect(() => gateway.submit(ref, { query: 'stale' })).toThrow('reopen')
    await gateway.createSession({ ...request('chat'), runtimeSession: ref })
    expect(driver.createSession).toHaveBeenCalledTimes(2)
    await gateway.closeSession(ref)
  })

  it('protects active Runs, enforces capacity during concurrent openings and evicts the least recently used idle session', async () => {
    const { gateway, driver, result } = setup({ maxSessions: 1 })
    const [first, second] = await Promise.allSettled([gateway.createSession(request('one')), gateway.createSession(request('two'))])
    expect(first.status).toBe('fulfilled'); expect(second.status).toBe('rejected')
    const ref = (first as PromiseFulfilledResult<{ type: string; id: string }>).value
    const handle = gateway.submit(ref, { query: 'busy' })
    await expect(gateway.createSession(request('three'))).rejects.toThrow('capacity is busy')
    await expect(gateway.closeSession(ref)).rejects.toThrow('busy')
    result.resolve({ outputText: 'done' }); await handle.result
    await gateway.createSession(request('three'))
    expect(driver.closeSession).toHaveBeenCalledWith(ref)
    await gateway.closeSession({ type: 'fake', id: 'three' })
  })

  it('never retires active work at idle or lifetime deadlines; retires it after completion', async () => {
    vi.useFakeTimers()
    const { gateway, driver, result } = setup({ maxLifetimeMs: 500 })
    const ref = await gateway.createSession(request('chat'))
    const handle = gateway.submit(ref, { query: 'work' })
    await vi.advanceTimersByTimeAsync(2000)
    expect(driver.closeSession).not.toHaveBeenCalled()
    result.resolve({ outputText: 'done' }); await handle.result
    await vi.advanceTimersByTimeAsync(2)
    expect(driver.closeSession).toHaveBeenCalledWith(ref)
  })

  it('protects prewarm and compaction from idle eviction', async () => {
    vi.useFakeTimers()
    const { gateway, driver } = setup()
    for (const method of ['prewarm', 'compactSession'] as const) {
      const ref = await gateway.createSession(request(method))
      const gate = deferred<any>()
      vi.mocked(driver[method]!).mockReturnValueOnce(gate.promise)
      const work = method === 'prewarm' ? gateway.prewarm(ref, {}) : gateway.compactSession(ref)
      await vi.advanceTimersByTimeAsync(1500)
      expect(driver.closeSession).not.toHaveBeenCalledWith(ref)
      gate.resolve({ summary: 'done' }); await work
      await vi.advanceTimersByTimeAsync(1001)
      expect(driver.closeSession).toHaveBeenCalledWith(ref)
    }
  })

  it('keeps a timed-out initialization reserved until it truly settles and then reclaims it', async () => {
    const { gateway, driver } = setup({ maxSessions: 1, idleMs: 10 })
    const gate = deferred<{ type: string; id: string }>()
    vi.mocked(driver.createSession).mockReturnValueOnce(gate.promise)
    await expect(gateway.createSession({ ...request('late'), deadlineAt: Date.now() + 15 })).rejects.toThrow('time limit')
    await expect(gateway.createSession(request('next'))).rejects.toThrow('capacity is busy')
    expect(driver.closeSession).not.toHaveBeenCalled()
    gate.resolve({ type: 'fake', id: 'late' })
    await vi.waitFor(() => expect(driver.closeSession).toHaveBeenCalledWith({ type: 'fake', id: 'late' }))
  })

  it('holds uncertain cleanup slots unavailable rather than oversubscribing the process', async () => {
    const { gateway, driver } = setup({ maxSessions: 1 })
    const ref = await gateway.createSession(request('chat'))
    vi.mocked(driver.closeSession!).mockRejectedValue(new Error('close failed'))
    await expect(gateway.closeSession(ref)).rejects.toThrow('close failed')
    await expect(gateway.createSession(request('next'))).rejects.toThrow('close failed')
    expect(driver.createSession).toHaveBeenCalledTimes(1)
  })

  it('evicts the least recently used idle session across conversations', async () => {
    const { gateway, driver } = setup()
    await gateway.createSession(request('one'))
    await gateway.createSession(request('two'))
    await gateway.createSession(request('one'))
    await gateway.createSession(request('three'))
    expect(driver.closeSession).toHaveBeenCalledExactlyOnceWith({ type: 'fake', id: 'two' })
    await gateway.closeSession({ type: 'fake', id: 'one' })
    await gateway.closeSession({ type: 'fake', id: 'three' })
  })

  it('discards failed or cancelled native state before another Run can reuse it', async () => {
    vi.useFakeTimers()
    const { gateway, driver, result } = setup()
    const ref = await gateway.createSession(request('chat'))
    const handle = gateway.submit(ref, { query: 'work' })
    result.resolve({ error: 'cancelled' }); await handle.result
    await gateway.createSession({ ...request('chat'), runtimeSession: ref })
    expect(driver.closeSession).toHaveBeenCalledWith(ref)
    await gateway.closeSession(ref)
  })

  it('uses bounded server defaults and rejects invalid environment values', () => {
    expect(nativeSessionPolicy({})).toEqual({ idleMs: 1_800_000, maxLifetimeMs: 28_800_000, maxSessions: 32 })
    expect(nativeSessionPolicy({ SYNBEAT_SESSION_IDLE_SECONDS: '-1', SYNBEAT_SESSION_MAX_LIFETIME_SECONDS: 'NaN', SYNBEAT_SESSION_MAX_RESIDENT: '99999' })).toEqual({ idleMs: 1_800_000, maxLifetimeMs: 28_800_000, maxSessions: 1024 })
  })
})
