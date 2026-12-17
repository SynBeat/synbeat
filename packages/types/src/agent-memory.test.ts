import { expect, it } from 'vitest'
import { AGENT_MEMORY_DESCRIPTION, AGENT_MEMORY_INSTRUCTIONS, memoryContext } from './agent-memory.js'
it('exposes memory scopes and tool access without advertising a storage filename', () => {
  for (const text of [AGENT_MEMORY_DESCRIPTION, AGENT_MEMORY_INSTRUCTIONS]) {
    expect(text).not.toContain('AGENTS.md')
    expect(text).toContain('host manages')
    expect(text).toContain('backing files')
  }
  expect(AGENT_MEMORY_INSTRUCTIONS).toContain('scope="agent"')
  expect(AGENT_MEMORY_INSTRUCTIONS).toContain('scope="space"')
  expect(AGENT_MEMORY_INSTRUCTIONS).toContain('pending_review is not active')
  expect(AGENT_MEMORY_INSTRUCTIONS).toContain('tool is unavailable or denies access')
})
it('removes audit identifiers while retaining facts and environment scope', () => {
  const audit = '[source: session:local-example; evidence-sha256:abcdef; added: 2026-10-30T14:37:16.309Z]'
  expect(memoryContext(`- 用户偏好 ${audit}`)).toBe('- 用户偏好')
  expect(memoryContext('- Python 使用已验证路径 [source: session:local-example; device:mac-a; workspace:work-a; evidence-sha256:abcdef; added: 2026-10-30T14:37:16.309Z]')).toBe('- Python 使用已验证路径 [scope: device:mac-a; workspace:work-a]')
  expect(memoryContext('- 普通 [source: 用户手写引用]')).toBe('- 普通 [source: 用户手写引用]')
})
