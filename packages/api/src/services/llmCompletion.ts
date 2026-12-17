import { and, asc, eq, isNull } from 'drizzle-orm'
import { getDatabase, llmProviders } from '@synbeat/core'
import { isOfficialModelProvider, limitOfficialModelRequest, officialModelSettings } from './officialModelService.js'
import { beginModelUsage, endModelUsage, ModelUsageAccumulator } from './modelUsageService.js'

/** The organization has no enabled shared LLM provider — callers decide how to degrade. */
export class LlmUnavailableError extends Error {
  constructor(message = '组织没有配置启用的共享模型服务。') {
    super(message)
    this.name = 'LlmUnavailableError'
  }
}

/** A provider exists but the call failed (network, HTTP error, timeout, empty output). */
export class LlmCallError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message)
    this.name = 'LlmCallError'
  }
}

let llmFetch: typeof fetch | null = null

/** Test seam: swap the transport so suites never hit a real provider. */
export function setLlmFetchImpl(impl: typeof fetch | null): void {
  llmFetch = impl
}

export interface CompleteChatOptions {
  /** Interactive requests are accountable and may use the metered official pool. */
  userId?: number
  systemPrompt: string
  userPrompt: string
  maxTokens?: number
  timeoutMs?: number
  /** Ask OpenAI-compatible providers for guaranteed JSON output. */
  json?: boolean
}

export interface CompleteChatResult {
  text: string
  providerKind: string
  model: string
}

interface SharedChatProvider {
  id: string
  kind: string
  model: string
  baseUrl: string
  apiKey: string
}

const DEFAULT_TIMEOUT_MS = 60_000
const DEFAULT_MAX_TOKENS = 2_048

const KIND_BASE_URLS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  deepseek: 'https://api.deepseek.com/v1',
  dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  ollama: 'http://localhost:11434/v1',
  vllm: 'http://localhost:8000/v1',
}

/** First enabled organization-shared provider that actually has a usable model + endpoint. */
export function resolveSharedChatProvider(organizationId: string, includeOfficial = false): SharedChatProvider | null {
  const rows = getDatabase().select().from(llmProviders).where(and(
    eq(llmProviders.organizationId, organizationId),
    isNull(llmProviders.userId),
    eq(llmProviders.enabled, true),
  )).orderBy(asc(llmProviders.createdAt)).all()
  for (const row of rows) {
    // Background calls without an accountable human must not consume the beta pool.
    if (!includeOfficial && isOfficialModelProvider(organizationId, row.id)) continue
    let models: string[] = []
    try {
      const parsed = JSON.parse(row.modelsJson || '[]')
      if (Array.isArray(parsed)) models = parsed.filter((model): model is string => typeof model === 'string' && Boolean(model.trim()))
    } catch { /* malformed legacy rows are skipped, the settings UI keeps them repairable */ }
    const official = isOfficialModelProvider(organizationId, row.id), settings = official ? officialModelSettings(organizationId) : undefined
    if (official && settings?.provider_id !== row.id) continue
    const model = official ? settings?.model : models[0]
    if (!model) continue
    const baseUrl = (row.baseUrl || '').trim().replace(/\/+$/, '') || KIND_BASE_URLS[row.kind] || ''
    if (!baseUrl) continue
    return { id: row.id, kind: row.kind, model, baseUrl, apiKey: row.apiKey || '' }
  }
  return null
}

function joinUrl(base: string, suffix: string): string {
  return base.endsWith(suffix) ? base : `${base}${suffix}`
}

async function postJson(url: string, headers: Record<string, string>, payload: unknown, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await (llmFetch ?? fetch)(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    const body = await response.text()
    if (!response.ok) throw new LlmCallError(`模型服务返回 ${response.status}：${body.slice(0, 300)}`, response.status)
    try {
      return JSON.parse(body)
    } catch {
      throw new LlmCallError('模型服务返回了无法解析的内容。')
    }
  } catch (error) {
    if (error instanceof LlmCallError) throw error
    if (error instanceof Error && error.name === 'AbortError') throw new LlmCallError('模型服务调用超时，请稍后重试。')
    throw new LlmCallError(`模型服务调用失败：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timer)
  }
}

function extractText(data: unknown): string {
  const value = data as { choices?: Array<{ message?: { content?: unknown } }>; content?: Array<{ type?: string; text?: unknown }> }
  const content = value?.choices?.[0]?.message?.content
  if (typeof content === 'string' && content.trim()) return content
  const joined = (value?.content || []).filter((block) => block?.type === 'text').map((block) => String(block.text ?? '')).join('')
  if (joined.trim()) return joined
  throw new LlmCallError('模型返回了空内容。')
}

/** One-shot server-side completion against the organization's shared provider. Never logs the API key. */
export async function completeChat(organizationId: string, options: CompleteChatOptions): Promise<CompleteChatResult> {
  const provider = resolveSharedChatProvider(organizationId, options.userId !== undefined)
  if (!provider) throw new LlmUnavailableError()
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const usage = options.userId === undefined ? null : beginModelUsage({ organizationId, userId: options.userId }, provider, provider.model)
  const accumulator = new ModelUsageAccumulator()
  try {
    const anthropic = provider.kind === 'anthropic'
    const payload = anthropic
      ? { model: provider.model, system: options.systemPrompt, max_tokens: maxTokens, messages: [{ role: 'user', content: options.userPrompt }] }
      : { model: provider.model, max_tokens: maxTokens, messages: [{ role: 'system', content: options.systemPrompt }, { role: 'user', content: options.userPrompt }], ...(options.json ? { response_format: { type: 'json_object' } } : {}) }
    const bounded = JSON.parse(new TextDecoder().decode(limitOfficialModelRequest(organizationId, provider.id, new TextEncoder().encode(JSON.stringify(payload)), 'chat')))
    const headers: Record<string, string> = anthropic ? { 'x-api-key': provider.apiKey, 'anthropic-version': '2023-06-01' } : provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {}
    const suffix = anthropic ? provider.baseUrl.endsWith('/v1') ? '/messages' : '/v1/messages' : '/chat/completions'
    const data = await postJson(joinUrl(provider.baseUrl, suffix), headers, bounded, timeoutMs)
    accumulator.accept(data, anthropic ? 'messages' : 'chat')
    const text = extractText(data)
    if (usage) endModelUsage(usage, 'completed', accumulator)
    return { text, providerKind: provider.kind, model: provider.model }
  } catch (error) {
    if (usage) endModelUsage(usage, 'failed', accumulator)
    throw error
  }
}
