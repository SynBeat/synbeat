import { memoryContext } from './agent-memory.js'
import type { AgentMemoryOperation } from './agent-memory.js'
import { memoryBlocks, memoryEntryText, formatMemoryEntry } from './memory-document.js'

export class MemoryOperationError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

const secret = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[\w-]{16,}|gh[pousr]_[\w]{20,}|AKIA[A-Z0-9]{16})\b|(?:api[_ -]?key|password|passwd|authorization|access[_ -]?token)\s*[:=]\s*\S{6,}/i
export const memoryHasSecrets = (content: string) => secret.test(content)

export function memoryOperation(value: unknown): AgentMemoryOperation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new MemoryOperationError(422, '记忆请求无效。')
  const input = {...value} as Record<string, unknown>
  const keys = ['action', 'query', 'content', 'old_text', 'expected_version', 'evidence', 'scope']
  if (Object.keys(input).some(key => !keys.includes(key)) || !['recall', 'remember', 'forget'].includes(String(input.action))) throw new MemoryOperationError(422, '不支持此记忆请求；不能指定其他智能体或作用域。')
  for (const key of ['query', 'content', 'old_text', 'evidence']) if (input[key] !== undefined && (typeof input[key] !== 'string' || (input[key] as string).length > (key === 'old_text' ? 8000 : 2000))) throw new MemoryOperationError(422, '记忆条目过长或格式无效。')
  if (input.scope !== 'agent' && input.scope !== 'space') throw new MemoryOperationError(422, '请选择 agent 或 space 记忆范围。')
  // Tool schemas accept number|string for private counters and group hashes.
  // Models commonly serialize the private counter as "3"; normalize only the
  // canonical decimal form, retaining strict optimistic concurrency below.
  if(typeof input.expected_version==='string'&&/^(0|[1-9]\d*)$/.test(input.expected_version)&&Number.isSafeInteger(Number(input.expected_version)))input.expected_version=Number(input.expected_version)
  if (input.expected_version !== undefined && !(typeof input.expected_version === 'string' && /^[a-f0-9]{64}$/.test(input.expected_version) || Number.isSafeInteger(input.expected_version) && Number(input.expected_version) >= 0)) throw new MemoryOperationError(422, '记忆版本格式无效，请重新 recall，并原样使用返回的 version。')
  if (input.action === 'remember' && (typeof input.content !== 'string' || !input.content.trim() || secret.test(input.content) || typeof input.evidence === 'string' && secret.test(input.evidence))) throw new MemoryOperationError(422, '请提供简短事实；记忆不能保存密钥或密码。')
  if ((input.action === 'forget' || input.old_text !== undefined) && (typeof input.old_text !== 'string' || !input.old_text.trim() || input.expected_version === undefined)) throw new MemoryOperationError(422, '请先 recall，再提供版本和唯一匹配的 old_text。')
  return input as unknown as AgentMemoryOperation
}

export function recallMemory(content: string, query = '') {
  return recallMemoryResult(content, query).content
}

export function recallMemoryResult(content: string, query = '') {
  const entries = memoryBlocks(content).filter(block => block.kind === 'entry')
  const terms = [...new Set(query.normalize('NFKC').toLocaleLowerCase().split(/[\s,，;；、|]+/u).filter(Boolean))]
  const matched = terms.length ? entries.filter(block => terms.some(term => block.text.normalize('NFKC').toLocaleLowerCase().includes(term))) : entries
  const fallback = terms.length > 0 && matched.length === 0 && entries.length > 0
  const selected = memoryContext(!terms.length || fallback ? content : matched.map(block => block.text).join('\n\n'))
  return { content: selected.slice(0, 12000) + (selected.length > 12000 ? '\n[记忆已截断，请使用 query 缩小范围。]' : ''), total_entries: entries.length, matched_entries: matched.length, memory_empty: entries.length === 0, fallback_used: fallback, truncated: selected.length > 12000 }
}

/** Exact matching and optimistic versions protect concurrent edits and manual deletions. */
export function editMemory(content: string, operation: AgentMemoryOperation, source: string) {
  if (operation.action === 'recall') return content
  if (operation.old_text) {
    const start = content.indexOf(operation.old_text)
    if (start < 0 || content.indexOf(operation.old_text, start + 1) >= 0) throw new MemoryOperationError(409, 'old_text 必须唯一匹配，请重新 recall。')
    if (operation.action === 'forget') {
      const lineStart = content.lastIndexOf('\n', start - 1) + 1
      const nextLine = content.indexOf('\n', start)
      const lineEnd = nextLine < 0 ? content.length : nextLine
      const line = content.slice(lineStart, lineEnd)
      if (line.replace(/^[-*]\s*/, '').split(' [source:')[0] === operation.old_text) return content.slice(0, lineStart) + content.slice(nextLine < 0 ? lineEnd : lineEnd + 1)
    }
    return content.slice(0, start) + (operation.action === 'forget' ? '' : operation.content!.trim()) + content.slice(start + operation.old_text.length)
  }
  const fact = operation.content!.trim()
  if (memoryBlocks(content).some(block => memoryEntryText(block.text).split(/(?: |\n\n)\[source:/)[0] === fact)) return content
  const metadata = `[source: ${source}; added: ${new Date().toISOString()}]`
  const entry = formatMemoryEntry(fact + (fact.includes('\n') ? '\n\n' : ' ') + metadata)
  return `${content.trimEnd()}${content.trim() ? '\n' : ''}${entry}\n`
}
