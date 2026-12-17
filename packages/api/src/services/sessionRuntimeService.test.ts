import { describe, expect, it } from 'vitest'
import { buildAgentConfig, loadSessionHistory } from './sessionRuntimeService.js'

it('does not enable private delegation from stored agent settings on generic or group paths', () => {
  const config = buildAgentConfig({ id: 'a', harnessKind: 'pi', harnessConfigJson: '{"subagentsEnabled":true}' }, { getLlmProvider: () => null })
  expect(config.harnessConfig.subagentsEnabled).toBe(false)
})

const rows = [
  { id: 1, role: 'user', content: 'Question' },
  { id: 2, role: 'reasoning', content: 'Reasoning signature source' },
  { id: 3, role: 'toolCall', content: '{"path":"note"}', tool_call_id: 'call', tool_name: 'read' },
  { id: 4, role: 'toolResult', content: 'file content', tool_call_id: 'call', tool_name: 'read', is_error: false },
  { id: 5, role: 'assistant', content: 'Answer' },
]
const db = { listMessagesBySession: () => rows }
describe('durable Team history restoration', () => {
  it('restores reasoning as assistant content beside its tool and answer sequence', () => {
    const history = loadSessionHistory(db, 'session')
    expect(history).toHaveLength(5)
    expect(history[1]).toMatchObject({ role: 'assistant', content: [{ type: 'reasoning', text: 'Reasoning signature source' }] })
    expect(history[2]).toMatchObject({ role: 'toolCall', toolCallId: 'call' })
    expect(history[3]).toMatchObject({ role: 'toolResult', toolCallId: 'call' })
  })
  it('does not replay history already included in a compaction checkpoint', () => {
    const history = loadSessionHistory(db, 'session', { harness: 'pi', version: 1, createdAt: 1, historyCursor: 4 } as never)
    expect(history).toEqual([expect.objectContaining({ role: 'assistant', content: 'Answer' })])
  })
})
