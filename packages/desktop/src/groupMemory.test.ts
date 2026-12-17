import { describe, expect, it, vi } from 'vitest'
import { groupMemoryTool, approvedGroupMemoryPrompt } from './groupMemory.js'

describe('group memory proposals', () => {
  function fixture(status = 201, workspace = 'workspace') {
    const request = vi.fn(async (path: string, init?: RequestInit) => path.endsWith('/memory')
      ? Response.json({ content: 'Shared facts\n', workspace_id: workspace })
      : Response.json({ id: 'proposal' }, { status }))
    const controller = new AbortController()
    const tool = groupMemoryTool({ roomId: 'room', workspaceId: 'workspace', agentId: 'agent', runId: 'run', readOnly: false, signal: controller.signal, validate: () => {}, request })
    return { tool, request, controller }
  }
  it('reads only the assigned group and creates an unapplied candidate with the exact base', async () => {
    const { tool, request } = fixture()
    const read = await tool({ action: 'recall', scope: 'space' })
    expect(read).toMatchObject({ scope: 'space', status: 'recalled', content: 'Shared facts\n' })
    const saved = await tool({ action: 'remember', scope: 'space', content: 'Agreed decision', expected_version: read.version })
    expect(saved).toMatchObject({ status: 'pending_review', proposal_id: 'proposal' })
    const post = request.mock.calls.at(-1)!
    expect(post[0]).toBe('/api/hub/rooms/room/memory-proposals')
    expect(JSON.parse(String(post[1]?.body))).toMatchObject({ expected_content: 'Shared facts\n', expected_workspace_id: 'workspace' })
    expect(request.mock.calls.some(([path]) => path.includes('private') || path.includes('/apply'))).toBe(false)
  })
  it('does not claim success when the Hub rejects permission', async () => {
    await expect(fixture(403).tool({ action: 'remember', scope: 'space', content: 'Fact' })).rejects.toThrow('管理员')
  })
  it('sees approved content on the next recall in the same running task', async () => {
    let content = '- 初始事实\n'
    const tool = groupMemoryTool({ roomId: 'room', workspaceId: 'workspace', agentId: 'agent', runId: 'run', readOnly: false, signal: new AbortController().signal, validate() {}, request: async () => Response.json({content,workspace_id:'workspace'}) })
    const before = await tool({action:'recall', scope: 'space'})
    expect(await approvedGroupMemoryPrompt(tool)).toContain('初始事实')
    content = '- Python 使用 /opt/homebrew/bin/python3\n  本机环境下已验证。\n'
    const after = await tool({action:'recall', scope: 'space',query:'python3 路径'})
    expect(after.version).not.toBe(before.version)
    expect(after.content).toContain('本机环境下已验证')
    expect(after).toMatchObject({matched_entries:1,memory_empty:false,fallback_used:false})
    const prompt = await approvedGroupMemoryPrompt(tool)
    expect(prompt).toContain('/opt/homebrew/bin/python3')
    expect(prompt).not.toContain('初始事实')
  })
  it('retains multiple facts in a run without pretending the draft is applied', async () => {
    const { tool, request } = fixture()
    await tool({ action: 'remember', scope: 'space', content: 'First fact' })
    await tool({ action: 'remember', scope: 'space', content: 'Second fact' })
    const body = JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body))
    expect(body.proposed_content).toContain('First fact')
    expect(body.proposed_content).toContain('Second fact')
    const state = await tool({ action: 'recall', scope: 'space' })
    expect(state.content).not.toContain('First fact')
    expect(state.pending_content).toContain('Second fact')
  })
  it('rejects stale workspaces and versions before proposing a change', async () => {
    const changed = fixture(201, 'other-workspace')
    await expect(changed.tool({ action: 'remember', scope: 'space', content: 'Fact' })).rejects.toThrow('工作空间')
    expect(changed.request).toHaveBeenCalledTimes(1)
    const current = fixture()
    await expect(current.tool({ action: 'forget', scope: 'space', old_text: 'Shared facts', expected_version: '0'.repeat(64) })).rejects.toThrow('版本')
    expect(current.request).toHaveBeenCalledTimes(1)
  })
})
