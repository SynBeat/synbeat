import { describe, expect, it } from 'vitest'
import { conversationActivityLabel } from './conversationActivity'
import type { AgentActivity } from './useAgentActivity'

const activity = (subjectId: string, extra: Partial<AgentActivity> = {}): AgentActivity => ({
  id: subjectId, subjectId, agentId: 'worker', name: '执行助手', state: 'working', approvals: [], ...extra,
})

describe('conversation activity ownership', () => {
  it.each(['group', 'team'])('keeps %s work on its own conversation, leaving the agent private chat idle', room => {
    const activities = [activity(`room:${room}`)]
    expect(conversationActivityLabel(`room:${room}`, activities)).toBe('工作中')
    expect(conversationActivityLabel('room:other', activities)).toBe('')
    expect(conversationActivityLabel('agent:worker', activities)).toBe('')
  })

  it('does not attach a group approval to an unrelated private run by the same agent', () => {
    const activities = [activity('room:team', { state: 'approval', approvals: [{ id: 'approve', summary: '执行命令' }] }), activity('agent:worker', { sessionId: 'private-chat' })]
    expect(conversationActivityLabel('room:team', activities)).toBe('等待授权')
    expect(conversationActivityLabel('agent:worker', activities)).toBe('工作中')
  })

  it.each(['private-chat', 'assigned-work-session'])('shows actual private activity in %s, including approvals', sessionId => {
    const run = activity('agent:worker', { sessionId })
    expect(conversationActivityLabel('agent:worker', [run])).toBe('工作中')
    expect(conversationActivityLabel('room:team', [run])).toBe('')
    expect(conversationActivityLabel('agent:worker', [{ ...run, state: 'approval' }])).toBe('等待授权')
  })

  it('shows a locally started private turn before polling catches up, and clears it when it finishes', () => {
    expect(conversationActivityLabel('agent:worker', [], true)).toBe('工作中')
    expect(conversationActivityLabel('agent:worker', [])).toBe('')
  })
})
