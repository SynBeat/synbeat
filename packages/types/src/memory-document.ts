/** Markdown-backed memory: top-level list items are logical entries;
 * indented continuation paragraphs, nested lists and fenced code stay together. */
export interface MemoryBlock { kind: 'entry' | 'heading' | 'context'; text: string }
export function memoryBlocks(content: string): MemoryBlock[] {
  const result: MemoryBlock[] = []
  let current: string[] = [], list = false, fence = '', fenceLength = 0
  const flush = () => {
    const text = current.join('\n').trim()
    if (text) result.push({ kind: /^#{1,6}\s/.test(text) ? 'heading' : /^>/.test(text) ? 'context' : 'entry', text })
    current = []; list = false
  }
  for (const line of content.replace(/\r\n/g, '\n').split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      current.push(line)
      if (marker?.[0] === fence && marker.length >= fenceLength && /^\s*(?:`+|~+)\s*$/.test(line)) fence = ''
      continue
    }
    if (/^#{1,6}\s/.test(line)) { flush(); current.push(line); flush(); continue }
    if (/^(?:[-*+]\s|\d+[.)]\s)/.test(line)) { flush(); list = true }
    else if (!line.trim()) { if (list) current.push(line); else flush(); continue }
    else if (list && !/^(?: {2,}|\t)/.test(line)) flush()
    current.push(line)
    if (marker) { fence = marker[0]; fenceLength = marker.length }
  }
  flush()
  return result
}

export function memoryEntryText(text: string): string {
  if (!/^(?:[-*+]\s|\d+[.)]\s)/.test(text)) return text
  return text.replace(/^(?:[-*+]\s|\d+[.)]\s)/, '').split('\n').map((line, i) => i ? line.replace(/^ {2}/, '') : line).join('\n')
}

/** An editor's single entry stays single even when its body contains blank lines or lists. */
export function formatMemoryEntry(text: string): string {
  return '- ' + text.trim().split('\n').join('\n  ')
}
