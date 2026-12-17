import { describe, expect, it } from 'vitest'
import { formatMemoryEntry, memoryBlocks, memoryEntryText } from './memory-document.js'

describe('logical Markdown memory entries', () => {
  it('keeps multi-paragraph notes, nested lists and code inside one editor entry', () => {
    const body = 'Python 环境经验\n\n先试解释器：\n- /opt/homebrew/bin/python3\n\n```sh\npython3 --version\n\n# not a heading\n```'
    const encoded = formatMemoryEntry(body)
    expect(memoryBlocks(encoded)).toEqual([{ kind: 'entry', text: encoded }])
    expect(memoryEntryText(encoded)).toBe(body)
    expect(memoryBlocks(encoded+'\n\n'+formatMemoryEntry('另一条偏好'))).toHaveLength(2)
  })
  it('preserves legacy paragraphs and treats headings as structure rather than facts', () => {
    const blocks = memoryBlocks('# 空间记忆\n\n> 使用说明\n\n## 环境\n\n- Python 路径\n  第二行说明\n\n  另一段说明\n- 另一个事实\n\n旧的段落。')
    expect(blocks.filter(block => block.kind === 'entry')).toHaveLength(3)
    expect(blocks.filter(block => block.kind === 'heading')).toHaveLength(2)
    expect(blocks.find(block => block.text.startsWith('- Python'))?.text).toContain('另一段说明')
  })
  it('does not split a fenced code block on blank lines, lists or headings', () => {
    const content = '````md\n# Title\n\n- list\n```\n````'
    expect(memoryBlocks(content)).toEqual([{ kind: 'entry', text: content }])
  })
})
