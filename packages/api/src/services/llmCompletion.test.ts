import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDatabase, getDatabase, initDatabase, llmProviders, newId, nowIso } from '@synbeat/core'
import { completeChat, LlmCallError, LlmUnavailableError, resolveSharedChatProvider, setLlmFetchImpl } from './llmCompletion.js'

const now = '2026-09-23T00:00:00.000Z'

function seedProvider(kind: string, overrides: Record<string, unknown> = {}) {
  getDatabase().insert(llmProviders).values({
    id: newId(), organizationId: 'org-a', userId: null, kind, name: `${kind}-shared`,
    apiKey: 'sk-test', baseUrl: '', modelsJson: '["model-x"]', enabled: true, createdAt: now, ...overrides,
  } as typeof llmProviders.$inferInsert).run()
}

interface CapturedRequest { url: string; headers: Record<string, string>; body: any }

function captureFetch(reply: (request: CapturedRequest) => { status: number; body: unknown }) {
  const calls: CapturedRequest[] = []
  const impl = (async (input: any, init?: RequestInit) => {
    const request: CapturedRequest = {
      url: String(input),
      headers: (init?.headers as Record<string, string>) || {},
      body: JSON.parse(String(init?.body)),
    }
    calls.push(request)
    const answer = reply(request)
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { impl, calls }
}

describe('llmCompletion', () => {
  beforeEach(async () => {
    await initDatabase(':memory:')
  })

  afterEach(() => {
    setLlmFetchImpl(null)
    closeDatabase()
  })

  it('resolves the first enabled shared provider with a model, skipping private/disabled/empty ones', () => {
    const iso = nowIso()
    seedProvider('openai', { userId: 7, createdAt: iso })
    seedProvider('deepseek', { enabled: false, createdAt: iso })
    seedProvider('deepseek', { modelsJson: '[]', createdAt: iso })
    seedProvider('deepseek', { baseUrl: 'https://api.deepseek.com/v1/', createdAt: iso })
    const provider = resolveSharedChatProvider('org-a')
    expect(provider?.kind).toBe('deepseek')
    expect(provider?.model).toBe('model-x')
    expect(provider?.baseUrl).toBe('https://api.deepseek.com/v1')
    expect(provider?.apiKey).toBe('sk-test')
  })

  it('falls back to the built-in endpoint per provider kind', () => {
    seedProvider('dashscope')
    expect(resolveSharedChatProvider('org-a')?.baseUrl).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1')
    seedProvider('anthropic', { baseUrl: 'https://proxy.example.com' })
    expect(resolveSharedChatProvider('org-b')).toBeNull()
  })

  it('posts an OpenAI-compatible body with JSON mode for non-anthropic kinds', async () => {
    seedProvider('deepseek', { baseUrl: 'https://api.deepseek.com/v1' })
    const { impl, calls } = captureFetch(() => ({ status: 200, body: { choices: [{ message: { content: '{"ok":true}' } }] } }))
    setLlmFetchImpl(impl)
    const result = await completeChat('org-a', { systemPrompt: 'sys', userPrompt: 'usr', json: true })
    expect(result).toMatchObject({ text: '{"ok":true}', providerKind: 'deepseek', model: 'model-x' })
    expect(calls[0].url).toBe('https://api.deepseek.com/v1/chat/completions')
    expect(calls[0].headers.authorization).toBe('Bearer sk-test')
    expect(calls[0].body.response_format).toEqual({ type: 'json_object' })
    expect(calls[0].body.messages[0]).toEqual({ role: 'system', content: 'sys' })
  })

  it('posts an Anthropic messages body and joins text blocks', async () => {
    seedProvider('anthropic', { baseUrl: 'https://api.anthropic.com' })
    const { impl, calls } = captureFetch(() => ({ status: 200, body: { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] } }))
    setLlmFetchImpl(impl)
    const result = await completeChat('org-a', { systemPrompt: 'sys', userPrompt: 'usr' })
    expect(result.text).toBe('ab')
    expect(result.providerKind).toBe('anthropic')
    expect(calls[0].url).toBe('https://api.anthropic.com/v1/messages')
    expect(calls[0].headers['x-api-key']).toBe('sk-test')
    expect(calls[0].headers['anthropic-version']).toBe('2023-06-01')
    expect(calls[0].body.system).toBe('sys')
    expect(calls[0].body.messages).toEqual([{ role: 'user', content: 'usr' }])
    expect(calls[0].body.response_format).toBeUndefined()
  })

  it('tolerates an anthropic baseUrl that already ends with /v1', async () => {
    seedProvider('anthropic', { baseUrl: 'https://proxy.example.com/v1' })
    const { impl, calls } = captureFetch(() => ({ status: 200, body: { content: [{ type: 'text', text: 'x' }] } }))
    setLlmFetchImpl(impl)
    await completeChat('org-a', { systemPrompt: 's', userPrompt: 'u' })
    expect(calls[0].url).toBe('https://proxy.example.com/v1/messages')
  })

  it('maps provider absence, HTTP errors, timeouts and empty output', async () => {
    await expect(completeChat('org-a', { systemPrompt: 's', userPrompt: 'u' })).rejects.toBeInstanceOf(LlmUnavailableError)

    seedProvider('deepseek')
    setLlmFetchImpl((async () => new Response('boom', { status: 500 })) as unknown as typeof fetch)
    await expect(completeChat('org-a', { systemPrompt: 's', userPrompt: 'u' })).rejects.toMatchObject({ name: 'LlmCallError', status: 500 })

    setLlmFetchImpl((async () => new Response(JSON.stringify({}), { status: 200 })) as unknown as typeof fetch)
    await expect(completeChat('org-a', { systemPrompt: 's', userPrompt: 'u' })).rejects.toBeInstanceOf(LlmCallError)

    setLlmFetchImpl((async (_input: any, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' })))
    })) as unknown as typeof fetch)
    await expect(completeChat('org-a', { systemPrompt: 's', userPrompt: 'u', timeoutMs: 20 })).rejects.toMatchObject({ name: 'LlmCallError' })
  })
})
