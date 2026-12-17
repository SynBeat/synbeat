import { describe, expect, it } from 'vitest'
import { modelUpstreamUrl } from './modelUpstreamUrl.js'

describe('Model Gateway upstream protocols', () => {
  it('routes DSH Messages and Files to the official compatible API', () => {
    expect(modelUpstreamUrl('deepseek', 'https://api.deepseek.com/v1', 'v1/messages').href).toBe('https://api.deepseek.com/anthropic/v1/messages')
    expect(modelUpstreamUrl('deepseek', 'https://api.deepseek.com', 'v1/files/file-1').href).toBe('https://api.deepseek.com/anthropic/v1/files/file-1')
  })
  it('preserves Pi Chat Completions and custom provider paths', () => {
    expect(modelUpstreamUrl('deepseek', 'https://api.deepseek.com/v1', 'chat/completions').href).toBe('https://api.deepseek.com/v1/chat/completions')
    expect(modelUpstreamUrl('deepseek', 'https://proxy.test/team/v1', 'v1/messages').href).toBe('https://proxy.test/team/v1/messages')
    expect(modelUpstreamUrl('anthropic', 'https://api.anthropic.com', 'v1/messages').href).toBe('https://api.anthropic.com/v1/messages')
  })
})

it('preserves GLM Anthropic prefixes and avoids duplicate v1 segments', () => {
  expect(modelUpstreamUrl('anthropic','https://open.bigmodel.cn/api/anthropic','v1/messages').href).toBe('https://open.bigmodel.cn/api/anthropic/v1/messages')
  expect(modelUpstreamUrl('anthropic','https://open.bigmodel.cn/api/anthropic/v1','v1/messages').href).toBe('https://open.bigmodel.cn/api/anthropic/v1/messages')
})
