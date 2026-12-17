import { describe, expect, it } from 'vitest'
import { join, resolve } from 'node:path'
import type { AgentConfig } from '@synbeat/types'
import { dshDeepSeekMessagesBaseUrl, dshCatalogSkillRoot, normalizeDshProvider } from './dsh-util.js'

const agent: AgentConfig = {
  id: 'agent-1', name: 'DSH test agent', harnessKind: 'dsh', harnessConfig: { kind: 'dsh' },
  llmProvider: 'deepseek-official', llmModel: 'deepseek-v4-flash', capabilities: [],
  createdBy: 'test', createdAt: new Date(0).toISOString(),
}

describe('DSH runtime utilities', () => {
  it('adapts existing official Chat Completions roots to Messages without rewriting custom endpoints', () => {
    for (const root of ['https://api.deepseek.com', 'https://api.deepseek.com/v1/']) {
      expect(dshDeepSeekMessagesBaseUrl(root)).toBe('https://api.deepseek.com/anthropic')
    }
    for (const root of ['', 'https://api.deepseek.com/anthropic', 'https://gateway.test/provider/v1', 'https://other.test/v1']) {
      expect(dshDeepSeekMessagesBaseUrl(root)).toBe(root)
    }
  })

  it('maps the SynBeat DeepSeek provider name to the native DSH route', () => {
    expect(normalizeDshProvider('deepseek')).toBe('deepseek-official')
    expect(normalizeDshProvider('deepseek-official')).toBe('deepseek-official')
    expect(normalizeDshProvider(undefined)).toBe('deepseek-official')
  })

  it('exposes one exact immutable Catalog root to DSH', () => {
    const root = resolve(join('runtime', 'sets', 'snapshot'))
    expect(dshCatalogSkillRoot({
      ...agent,
      catalogSkills: [
        { id: 'one', version: '1.0.0', path: join(root, '01-one') },
        { id: 'two', version: '2.0.0', path: join(root, '02-two') },
      ],
    })).toBe(root)
  })

  it('rejects Catalog packages from different roots', () => {
    expect(() => dshCatalogSkillRoot({
      ...agent,
      catalogSkills: [
        { id: 'one', version: '1.0.0', path: '/runtime/a/one' },
        { id: 'two', version: '1.0.0', path: '/runtime/b/two' },
      ],
    })).toThrow(/share one immutable Skill root/)
  })
})
