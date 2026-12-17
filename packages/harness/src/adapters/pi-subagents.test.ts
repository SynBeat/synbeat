import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { RuntimeStreamEvent } from '@synbeat/types'
import { PiAdapter } from './pi.js'

it.each(['private-inline', 'private-worker', 'private-write', 'private-write-worker', 'private-partial', 'private-collision', 'cancel', 'group', 'disabled'])('enforces managed child boundaries through %s', async mode => {
  const writes = mode.startsWith('private-write') || mode === 'private-partial' || mode === 'private-collision'
  const requests: any[] = [], reads: any[] = []
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw); requests.push(body)
    const names = body.tools?.map((t: any) => t.function.name) || []
    const last = body.messages.at(-1)
    const parent = names.includes('delegate_tasks')
    const child = JSON.stringify(body.messages.filter((m: any) => m.role === 'user')).match(/verify ([ABC])/i)?.[1]
    if (mode === 'cancel' && !parent) return // Hold child model responses until parent cancellation.
    let content = '', calls: any[] | undefined
    if (mode === 'group' || mode === 'disabled') content = 'Delegation unavailable.'
    else if (parent && last.role !== 'tool') calls = [{ index: 0, id: 'delegate', type: 'function', function: { name: 'delegate_tasks', arguments: JSON.stringify({ tasks: [{ label: 'Check A', task: 'Read brief.md and independently verify A.' }, { label: 'Check B', task: 'Read brief.md and independently verify B.' }, { label: 'Check C', task: 'Read brief.md and independently verify C.' }] }) } }]
    else if (!parent && last.role !== 'tool') calls = [{ index: 0, id: 'same-read-id', type: 'function', function: { name: writes ? 'write' : 'read', arguments: JSON.stringify(writes ? { path: mode === 'private-collision' ? 'shared.md' : `${child}.md`, content: 'verified' } : { path: 'brief.md' }) } }]
    else content = parent ? 'Checks completed; total is 40.' : (mode === 'private-partial' && child === 'B' || mode === 'private-collision') ? JSON.stringify(last.content) : 'Verified 40 using brief.md.'
    const delta = { role: 'assistant', ...(calls ? { tool_calls: calls } : { content }) }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const workspace = await mkdtemp(join(tmpdir(), 'synbeat-managed-children-'))
  const Driver = ['private-worker', 'private-write-worker', 'private-partial', 'private-collision', 'cancel'].includes(mode) ? (await import(new URL('../../dist/drivers/pi-isolated.js', import.meta.url).href)).PiIsolatedDriver : PiAdapter
  const driver: PiAdapter & { dispose?(): Promise<void> } = new Driver({ remoteTools: async (input: unknown) => { reads.push(input); if (mode === 'private-partial' && (input as any).operation.path === 'B.md') throw new Error('FIXTURE_B_REJECTED'); return { output: '30 + 10 = 40' } } })
  const ref = await driver.createSession({ systemSessionId: 'private-chat', workspace,
    agentConfig: { id: 'agent', name: 'Agent', harnessKind: 'pi', llmProvider: 'custom', llmModel: 'fixture', capabilities: [], createdBy: 'test', createdAt: '',
      harnessConfig: { kind: 'pi', subagentsEnabled: mode !== 'disabled', permissionMode: writes ? 'bypass' : 'explore', maxTokens: 24000, apiKey: 'fixture', baseUrl: `http://127.0.0.1:${(server.address() as any).port}/v1` } } })
  try {
    const turn = driver.submit(ref, { query: 'Delegate three independent checks.', systemPrompt: 'Use only the authorized workspace.', ...(mode === 'group' ? { relayContext: {} as any } : {}) })
    const events: RuntimeStreamEvent[] = []
    const drain = (async () => { for await (const e of turn.events) events.push(e) })()
    if (mode === 'cancel') {
      await vi.waitFor(() => expect(requests.filter(r => !r.tools.some((t: any) => t.function.name === 'delegate_tasks'))).toHaveLength(3))
      await turn.cancel()
      const result = await turn.result; await drain
      expect(result.error).toBe('cancelled')
      expect(events.filter(e => e.type === 'subagent_status' && e.status === 'cancelled')).toHaveLength(3)
      return
    }
    const result = await turn.result; await drain
    expect(result.error).toBeUndefined()
    if (mode === 'group' || mode === 'disabled') {
      expect(requests.every(r => !r.tools.some((t: any) => t.function.name === 'delegate_tasks'))).toBe(true)
      expect(events.some(e => e.type === 'subagent_started')).toBe(false)
      return
    }
    expect(events.filter(e => e.type === 'subagent_started')).toHaveLength(3)
    expect(events.filter(e => e.type === 'subagent_completed')).toHaveLength(3)
    if (mode === 'private-collision') {
      expect(reads).toHaveLength(1)
      expect(JSON.stringify(events)).toContain('SUBAGENT_WRITE_CONFLICT')
      return
    }
    expect(reads).toHaveLength(3)
    expect(reads.every(r => r.sessionId === 'private-chat' && r.runId === turn.runId && r.operation.operation === (writes ? 'write' : 'read'))).toBe(true)
    expect(new Set(reads.map(r => r.toolCallId)).size).toBe(3)
    const children = requests.filter(r => !r.tools.some((t: any) => t.function.name === 'delegate_tasks'))
    expect(children).toHaveLength(6)
    const parentRequest = requests.find(r => r.tools.some((t: any) => t.function.name === 'delegate_tasks'))
    const budget = (r: any) => r.max_tokens ?? r.max_completion_tokens
    expect(budget(children[0])).toBe(budget(parentRequest))
    expect(budget(children[0])).toBeGreaterThan(4096)
    expect(children.every(r => writes ? r.tools.some((t: any) => t.function.name === 'write') && !r.tools.some((t: any) => ['memory','delegate_tasks','send_to_agent'].includes(t.function.name)) : r.tools.length === 1 && r.tools[0].function.name === 'read')).toBe(true)
    expect(events.find(e => e.type === 'tool_result' && e.toolName === 'delegate_tasks')).toMatchObject({ isError: false, content: expect.stringContaining('Verified 40') })
    if (mode === 'private-partial') expect(JSON.stringify(events)).toContain('FIXTURE_B_REJECTED')
    expect(result.usage).toMatchObject({ input: 80, output: 40 })
  } finally {
    await driver.closeSession(ref)
    await driver.dispose?.()
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
    await rm(workspace, { recursive: true, force: true })
  }
}, 30000)
