/** The automatic title stored for a native task, also used to recognize legacy chat labels. */
export function nativeSubmissionTitle(message: string): string {
  return Array.from(message.trim().replace(/\s+/g, ' ')).slice(0, 80).join('')
}

/** A fast, deterministic label from the first question; no model request or hidden context. */
export function conversationTitle(message: string): string | null {
  const lines = message.slice(0, 4096)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .split(/\r?\n/)
    .filter(line => !/^\s*(?:```|~~~)/.test(line))
    .map(line => line.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, '').replace(/[*`]/g, '').trim())
    .filter(Boolean)
  const candidate = lines.find(line => !/^(?:你好|您好|嗨|hi|hello)[！!，,.。\s]*$/i.test(line)) || lines[0]
  if (!candidate) return null
  const normalized = candidate.replace(/\s+/g, ' ').trim()
  const sentence = normalized.match(/^[^。！？]+[。！？]?/u)?.[0] || normalized
  const chars = Array.from(sentence)
  return chars.length > 36 ? chars.slice(0, 35).join('').trimEnd() + '…' : sentence
}
