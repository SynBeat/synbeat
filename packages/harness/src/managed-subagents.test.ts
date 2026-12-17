import { describe, expect, it, vi } from 'vitest'
import type { AgentConfig, RuntimeDriver, RuntimeSessionRequest, RuntimeStreamEvent, RuntimeSubmitRequest } from '@synbeat/types'
import { ManagedSubagents, childApprovals } from './managed-subagents.js'
import { AsyncEventQueue } from './runtime-event-queue.js'

const agent = { id: 'parent', name: 'Parent', harnessKind: 'pi', llmProvider: 'custom', llmModel: 'model', harnessConfig: { kind: 'pi', subagentsEnabled: true, permissionMode: 'bypass', maxTokens: 24000 }, capabilities: [], catalogSkills: [{ id: 'secret', version: '1', path: '/secret' }], createdBy: 'test', createdAt: '' } as AgentConfig
function fixture(hold = false, timeoutMs = 1000, stream = false, parentDeadlineAt?: number) {
  const events: RuntimeStreamEvent[] = [], sessions: RuntimeSessionRequest[] = [], requests: RuntimeSubmitRequest[] = []
  const closed = vi.fn(async () => {}), usage = vi.fn(), releases: Array<() => void> = []
  const owner = new ManagedSubagents({ agent, workspace: '/workspace', parentSessionId: 'parent', parentRunId: 'run', systemPrompt: 'Authorized context', timeoutMs, parentDeadlineAt,
    emit: e => events.push(e), usage,
    createDriver: () => ({
      async createSession(request: RuntimeSessionRequest) { sessions.push(request); return { type: 'pi', id: request.systemSessionId! } },
      submit(_ref: unknown, request: RuntimeSubmitRequest) {
        requests.push(request)
        const queue = new AsyncEventQueue<RuntimeStreamEvent>()
        let complete!: (value: any) => void
        const result = new Promise(resolve => { complete = resolve })
        const finish = () => { queue.push({ type: 'run.completed', runId: 'child', source: 'pi', finalText: 'Verified evidence' }); queue.end(); complete({ outputText: 'Verified evidence', usage: { input: 10, output: 5 } }) }
        if (stream) queue.push({ type: 'text_delta', runId: 'child', source: 'pi', delta: 'Partial evidence' })
        releases.push(finish)
        if (!hold) finish()
        return { runId: 'child', result, events: queue.iterate(), cancel: async () => { queue.end(); complete({ error: 'cancelled', usage: { input: 1, output: 1 } }) } }
      }, closeSession: closed,
    } as unknown as RuntimeDriver),
  })
  return { owner, events, sessions, requests, closed, usage, releases }
}
const tasks = [{ label: 'Review', task: 'Check supplied facts' }]

describe('private managed subagents', () => {
  it('inherits model/workspace/tools and output budget, isolates history and returns findings with usage', async () => {
    const f = fixture(), result = await f.owner.execute({ tasks })
    expect(result.results[0]).toMatchObject({ status: 'completed', output: 'Verified evidence' })
    expect(f.sessions[0]).toMatchObject({ workspace: '/workspace', agentConfig: { llmModel: 'model', catalogSkills: agent.catalogSkills, harnessConfig: { kind: 'pi', subagentsEnabled: false, subagentChild: true, permissionMode: 'bypass', maxTokens: 24000 } } })
    expect(f.requests[0].history).toBeUndefined()
    expect(f.requests[0].relayContext).toBeUndefined()
    expect(f.events.map(e => e.type)).toEqual(['subagent_started', 'subagent_completed'])
    expect(f.usage).toHaveBeenCalledWith({ input: 10, output: 5 })
    expect(f.closed).toHaveBeenCalledOnce()
  })
  it('publishes partial output before final findings', async () => {
    const f = fixture(true, 1000, true)
    const pending = f.owner.execute({ tasks })
    await vi.waitFor(() => expect(f.events).toContainEqual(expect.objectContaining({ type: 'subagent_status', status: 'running', summary: 'Partial evidence' })))
    f.releases[0]()
    await pending
    expect(f.events.at(-1)).toMatchObject({ type: 'subagent_completed', output: 'Verified evidence' })
  })
  it('returns partial findings and leaves time for the parent to summarize', async () => {
    const parentDeadline = Date.now() + 30_060
    const f = fixture(true, 600_000, true, parentDeadline)
    const {results} = await f.owner.execute({tasks})
    expect(f.requests[0].deadlineAt).toBe(parentDeadline - 30_000)
    expect(results[0]).toMatchObject({status:'failed',output:expect.stringContaining('Partial evidence')})
    expect(results[0].output).toContain('子任务时间预算已用完')
    expect(f.closed).toHaveBeenCalledOnce()
    const late = fixture(false, 600_000, false, Date.now() + 10_000)
    expect((await late.owner.execute({tasks})).results[0].status).toBe('failed')
    expect(late.sessions).toHaveLength(0)
  })
  it('enforces parallel and total budgets across calls and rejects after parent stop', async () => {
    const f = fixture(true)
    const first = f.owner.execute({ tasks: [tasks[0], tasks[0], tasks[0]] })
    await expect(f.owner.execute({ tasks })).rejects.toThrow('limit')
    await vi.waitFor(() => expect(f.releases).toHaveLength(3))
    f.releases.forEach(release => release()); await first
    const second = f.owner.execute({ tasks: [tasks[0], tasks[0], tasks[0]] })
    await vi.waitFor(() => expect(f.releases).toHaveLength(6))
    f.releases.slice(3).forEach(release => release()); await second
    await expect(f.owner.execute({ tasks })).rejects.toThrow('limit')
    await f.owner.stop()
    await expect(f.owner.execute({ tasks })).rejects.toThrow()
  })
  it.each(['parent', 'timeout'])('cancels and drains every child on %s interruption', async reason => {
    const f = fixture(true, reason === 'timeout' ? 20 : 1000)
    const result = f.owner.execute({ tasks: [tasks[0], tasks[0]] })
    await vi.waitFor(() => expect(f.requests).toHaveLength(2))
    if (reason === 'parent') await f.owner.stop()
    expect((await result).results.map(r => r.status)).toEqual(Array(2).fill(reason === 'parent' ? 'cancelled' : 'failed'))
    expect(f.closed).toHaveBeenCalledTimes(2)
  })
})

it('routes child approvals into the parent chat without cancelling siblings', async () => {
  const { InMemoryApprovalService } = await import('./approval-service.js')
  const service = new InMemoryApprovalService()
  const a = childApprovals(service, 'parent'), b = childApprovals(service, 'parent')
  const request = { sessionId: 'child', toolName: 'write', toolInput: {}, severity: 'medium' as const, summary: 'write', timeoutMs: 30000 }
  const first = await a.createRequest(request), second = await b.createRequest(request)
  expect(first.sessionId).toBe('parent')
  await a.cancelAllPending('child')
  expect((await service.getPendingRequests('parent')).map(r => r.id)).toEqual([second.id])
})
