import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeSessionRef, RuntimeSubmitHandle } from '@synbeat/types'
import { prepareAgentExecution, type AgentExecutionTarget } from './agentExecutionService.js'

function nativeTarget() {
  const previous: RuntimeSessionRef = { type: 'pi', id: 'session' }
  const target: Extract<AgentExecutionTarget, { kind: 'server-native' }> = {
    kind: 'server-native',
    gateway: {
      createSession: vi.fn().mockResolvedValue(previous),
      getDescriptor: vi.fn().mockReturnValue({ id: 'pi' }),
      submit: vi.fn().mockReturnValue({}),
    },
    sessionRequest: { agentConfig: { id: 'agent', harnessKind: 'pi' } as never, systemSessionId: 'session', runtimeSession: previous, workspace: '/project', deadlineAt: 123 },
    persistSession: vi.fn(),
  }
  return target
}

describe('shared agent execution boundary', () => {
  beforeEach(() => {
    vi.stubEnv('SYNBEAT_RUNTIME_EXECUTION_MODE', 'local')
    vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', 'true')
  })
  afterEach(() => vi.unstubAllEnvs())

  it('denies native execution in development without explicit opt-in, before creating a driver', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', '')
    const target = nativeTarget()
    await expect(prepareAgentExecution(target)).rejects.toThrow('尚未配置受保护的执行环境')
    expect(target.gateway.createSession).not.toHaveBeenCalled()
    expect(target.gateway.submit).not.toHaveBeenCalled()
  })

  it('rechecks native permission before submission after preparation', async () => {
    const target = nativeTarget()
    const execution = await prepareAgentExecution(target)
    vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', '')
    expect(() => execution.submit({ query: 'hello', history: [] })).toThrow('尚未配置受保护的执行环境')
    expect(target.gateway.submit).not.toHaveBeenCalled()
  })

  it('can restore without submitting work, leaving time for durable cancellation checks', async () => {
    const target = nativeTarget()
    const execution = await prepareAgentExecution(target)
    expect(target.gateway.createSession).toHaveBeenCalledWith(target.sessionRequest)
    expect(execution.source).toBe('pi')
    expect(target.persistSession).not.toHaveBeenCalled()
    expect(target.gateway.submit).not.toHaveBeenCalled()
  })

  it('persists a restored native reference before any submit', async () => {
    const target = nativeTarget()
    const restored: RuntimeSessionRef = { type: 'pi', id: 'restored' }
    vi.mocked(target.gateway.createSession).mockResolvedValue(restored)
    const execution = await prepareAgentExecution(target)
    expect(target.persistSession).toHaveBeenCalledWith(restored)
    const request = { query: 'hello', workspace: '/project', history: [] }
    execution.submit(request)
    expect(target.gateway.submit).toHaveBeenCalledWith(restored, request)
  })

  it('does not submit or persist when native restoration fails', async () => {
    const target = nativeTarget()
    vi.mocked(target.gateway.createSession).mockRejectedValue(new Error('restore failed'))
    await expect(prepareAgentExecution(target)).rejects.toThrow('restore failed')
    expect(target.gateway.submit).not.toHaveBeenCalled()
    expect(target.persistSession).not.toHaveBeenCalled()
  })

  it('does not start work when persisting the restored reference fails', async () => {
    const target = nativeTarget()
    vi.mocked(target.gateway.createSession).mockResolvedValue({ type: 'pi', id: 'restored' })
    vi.mocked(target.persistSession).mockImplementation(() => { throw new Error('database unavailable') })
    await expect(prepareAgentExecution(target)).rejects.toThrow('database unavailable')
    expect(target.gateway.submit).not.toHaveBeenCalled()
  })

  it('rejects invalid native references before initializing a driver', async () => {
    const target = nativeTarget()
    target.sessionRequest.runtimeSession = undefined
    await expect(prepareAgentExecution(target)).rejects.toThrow('Invalid runtime session')
    expect(target.gateway.createSession).not.toHaveBeenCalled()
  })

  it('keeps sandbox launch lazy and passes through the authorized grant, approval and relay handlers', async () => {
    const target = {
      kind: 'server-sandbox',
      execution: {
        runId: 'run', spec: { grant: { payload: { systemSessionId: 'session' } } },
        manager: {}, agent: {}, approvals: {}, relay: { dispatcher: {}, context: { roomId: 'room' } },
      },
    } as Extract<AgentExecutionTarget, { kind: 'server-sandbox' }>
    const handle = {} as RuntimeSubmitHandle
    const launch = vi.fn().mockReturnValue(handle)
    const execution = await prepareAgentExecution(target, launch)
    expect(launch).not.toHaveBeenCalled()
    expect(execution.session).toEqual({ type: 'sandbox', id: 'session', metadata: { runId: 'run' } })
    const request = { query: 'group message', history: [], relayContext: target.execution.relay!.context }
    expect(execution.submit(request)).toBe(handle)
    const launched = launch.mock.calls[0][0]
    expect(launched.spec).toBe(target.execution.spec)
    expect(launched.approvals).toBe(target.execution.approvals)
    expect(launched.relay).toBe(target.execution.relay)
    expect(launched.submit).toEqual({ ...request, type: 'submit', systemPrompt: '', contextCheckpoint: undefined })
  })

  it('rejects unimplemented local targets without invoking a server backend', async () => {
    const launch = vi.fn()
    await expect(prepareAgentExecution({ kind: 'local-node' } as unknown as AgentExecutionTarget, launch)).rejects.toThrow('Unsupported execution target')
    expect(launch).not.toHaveBeenCalled()
  })
})
