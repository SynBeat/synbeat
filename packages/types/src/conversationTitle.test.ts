import { describe, expect, it } from 'vitest'
import { conversationTitle } from './conversationTitle.js'

describe('conversation title from the first question', () => {
  it('extracts a readable question without greeting or Markdown syntax', () => {
    expect(conversationTitle('你好！\n\n## 帮我检查 **登录问题**\n这里是日志')).toBe('帮我检查 登录问题')
    expect(conversationTitle('检查[接口文档](https://example.test/docs)。然后整理改进建议。')).toBe('检查接口文档。')
    expect(conversationTitle('Hello\nFix the login redirect')).toBe('Fix the login redirect')
  })
  it('bounds long labels without splitting UTF-16 characters', () => {
    expect(conversationTitle('😀'.repeat(50))).toBe('😀'.repeat(35) + '…')
    expect(conversationTitle('hello')).toBe('hello')
    expect(conversationTitle('   \n')).toBeNull()
  })
})
