import { HttpError, type teamRoomMessages } from '@synbeat/core'
import { completeChat, LlmCallError, LlmUnavailableError } from './llmCompletion.js'

export type MemoryProposalMessage = typeof teamRoomMessages.$inferSelect

export interface MemoryCandidateInput {
  organizationId: string
  baseContent: string
  messages: MemoryProposalMessage[]
}

export interface MemoryCandidateResult {
  content: string
  sourceIds: string[]
  generationMode: 'extractive' | 'model_summarized'
  generatorLabel: string | null
  notice: string | null
}

const PER_MESSAGE_CHAR_LIMIT = 600
const TOTAL_PROMPT_CHAR_LIMIT = 24_000
const MODEL_MAX_TOKENS = 4096

/** Conservative keyword extraction — the fallback that works without any model configuration. */
export function extractiveCandidate(baseContent: string, messages: MemoryProposalMessage[]) {
  const durablePattern = /(决定|约定|以后|后续|默认|目标|规则|截止|负责人|偏好|必须|不要|禁止|统一|采用|确认|结论|长期|记住|沉淀|规范|原则|优先)/u
  const candidates = messages.flatMap((message) => {
    if (message.senderType === 'system') return []
    const text = message.body.replace(/@[\p{L}\p{N}_.-]+/gu, '').replace(/\s+/g, ' ').trim()
    if (text.length < 6 || text.length > 600) return []
    return [{ message, text, durable: durablePattern.test(text) }]
  })
  const preferred = candidates.filter((item) => item.durable)
  const picked = (preferred.length ? preferred : candidates.slice(-8)).slice(-12).sort((a, b) => a.message.sequence - b.message.sequence)
  if (!picked.length) throw new HttpError(422, '近期群聊里还没有可生成记忆候选的内容。')
  const unique = picked.filter((item, index, all) => all.findIndex((candidate) => candidate.text.toLocaleLowerCase() === item.text.toLocaleLowerCase()) === index)
  const date = new Date().toISOString().slice(0, 10)
  const bullets = unique.map(({ message, text }) => `- ${message.senderId}：${text}`)
  return {
    content: `${baseContent.trimEnd()}\n\n## 群聊沉淀（${date}）\n\n${bullets.join('\n')}\n`,
    sourceIds: unique.map((item) => item.message.id),
  }
}

function messageLines(messages: MemoryProposalMessage[]): string[] {
  const lines: string[] = []
  let total = 0
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.senderType === 'system') continue
    const text = message.body.replace(/\s+/g, ' ').trim().slice(0, PER_MESSAGE_CHAR_LIMIT)
    if (!text) continue
    const line = `#${message.sequence} [${message.senderId}${message.senderType === 'agent' ? '/智能体' : ''}] ${text}`
    if (total + line.length > TOTAL_PROMPT_CHAR_LIMIT) break
    lines.unshift(line)
    total += line.length
  }
  return lines
}

const SUMMARY_SYSTEM_PROMPT = [
  '你是企业群聊的知识沉淀助手，负责整理群的长期共享空间记忆（Markdown 格式）。',
  '你会收到当前的记忆内容和一批新群消息，请把长期有价值的信息合并进记忆：',
  '- 只记录目标、约定、决定、规范、事实、负责人、截止日期等长期内容；忽略寒暄、闲聊和临时性消息。',
  '- 保留现有记忆中仍然有效的内容，不要无故删除或改写。',
  '- 新信息与现有内容冲突时，以新信息为准并删除过时表述。',
  '- 不要编造消息里没有的内容。',
  '- 保持 Markdown 结构简洁：沿用现有标题结构，条目用要点列表，每条一行。',
  '只输出 JSON 对象，不输出任何其他文本。',
].join('\n')

function parseJsonObject(text: string): Record<string, unknown> {
  const stripped = text.replace(/```(?:json)?/gu, '').trim()
  const start = stripped.indexOf('{')
  const end = stripped.lastIndexOf('}')
  if (start < 0 || end <= start) throw new LlmCallError('模型输出中找不到 JSON 内容。')
  try {
    const parsed = JSON.parse(stripped.slice(start, end + 1)) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    return parsed as Record<string, unknown>
  } catch {
    throw new LlmCallError('模型输出的 JSON 无法解析。')
  }
}

async function modelSummarizedCandidate(input: MemoryCandidateInput): Promise<MemoryCandidateResult> {
  const lines = messageLines(input.messages)
  if (!lines.length) throw new LlmCallError('选定范围内没有可供总结的群消息。')
  const userPrompt = [
    `当前长期共享空间记忆：\n\n${input.baseContent}`,
    `待沉淀的群消息（#序号 [发送者] 内容）：\n${lines.join('\n')}`,
    '请输出 JSON：{"content": "合并后的完整记忆内容", "source_message_positions": [使用到的消息序号，整数数组]}',
  ].join('\n\n')
  const completion = await completeChat(input.organizationId, { systemPrompt: SUMMARY_SYSTEM_PROMPT, userPrompt, json: true, maxTokens: MODEL_MAX_TOKENS })
  const parsed = parseJsonObject(completion.text)
  const content = typeof parsed.content === 'string' ? parsed.content.trim() : ''
  if (!content) throw new LlmCallError('模型总结结果为空。')
  if (input.baseContent.length >= 200 && content.length < input.baseContent.length * 0.3) {
    throw new LlmCallError('模型总结大幅缩短了现有记忆，已按失败处理，请重试或改用手动候选。')
  }
  const sequenceById = new Map(input.messages.map((message) => [message.sequence, message.id]))
  const positions = Array.isArray(parsed.source_message_positions) ? parsed.source_message_positions : []
  const sourceIds = [...new Set(positions.map((position) => Number(position)).filter((position) => Number.isInteger(position)).map((position) => sequenceById.get(position)).filter((id): id is string => Boolean(id)))]
  return {
    content: `${content}\n`,
    sourceIds,
    generationMode: 'model_summarized',
    generatorLabel: `${completion.providerKind}/${completion.model}`,
    notice: null,
  }
}

/**
 * Model summarization when the organization has a shared provider; keyword
 * extraction otherwise. A configured provider that fails is surfaced as a 502
 * so quality never degrades silently.
 */
export async function generateMemoryCandidate(input: MemoryCandidateInput): Promise<MemoryCandidateResult> {
  try {
    return await modelSummarizedCandidate(input)
  } catch (error) {
    if (error instanceof LlmUnavailableError) {
      const fallback = extractiveCandidate(input.baseContent, input.messages)
      return {
        ...fallback,
        generationMode: 'extractive',
        generatorLabel: null,
        notice: '组织未配置共享模型服务，本次用关键词抽取模式生成。可在「设置 → 模型服务」配置后重新生成。',
      }
    }
    if (error instanceof LlmCallError) throw new HttpError(502, `模型总结失败：${error.message}`)
    throw error
  }
}
