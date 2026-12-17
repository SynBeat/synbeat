import { describe, expect, it } from 'vitest'
import type { AgentConfig } from '@synbeat/types'
import { agentSystemPrompt } from './agentSystemPrompt.js'

const agent: AgentConfig = {
  id: 'agent', name: 'Agent', harnessKind: 'pi', harnessConfig: { kind: 'pi' },
  llmProvider: '', llmModel: '', capabilities: [], createdBy: 'test', createdAt: '',
}

describe('agentSystemPrompt', () => {
  it('uses configured instructions and falls back when they are blank', () => {
    expect(agentSystemPrompt({ ...agent, harnessConfig: { kind: 'pi', systemPrompt: '  Be rigorous.  ' } }, 'fallback')).toBe('Be rigorous.')
    expect(agentSystemPrompt(agent, 'fallback')).toBe('fallback')
  })
})
