import { serviceError } from './serviceErrors'
import { environmentStatus } from './executionEnvironment'
import { agentProgressLabel } from './agentProgress'
import { describe, expect, it } from 'vitest'
import { currentLanguage, parsePreference, resolveLanguage, setLanguage } from './language'
import { messages, translator } from './messages.i18n'

describe('Team language', () => {
  it('uses Chinese for Chinese system locales and English otherwise', () => {
    for (const tag of ['zh', 'zh-CN', 'zh-Hant-TW']) expect(resolveLanguage('system', tag)).toBe('zh-CN')
    for (const tag of ['en-US', 'fr', '', 'zhx']) expect(resolveLanguage('system', tag)).toBe('en')
  })
  it('respects an explicit language and rejects invalid stored values', () => {
    expect(resolveLanguage('en', 'zh-CN')).toBe('en')
    expect(resolveLanguage('zh-CN', 'en')).toBe('zh-CN')
    expect(parsePreference('unexpected')).toBe('system')
    try {
      setLanguage('zh-CN')
      expect(currentLanguage()).toBe('zh-CN')
      setLanguage('en')
      expect(currentLanguage()).toBe('en')
    } finally { setLanguage('system') }
  })
  it('keeps user-provided names opaque, including placeholders and replacement tokens', () => {
    const name = '小周 $& {name} <team>'
    expect(translator('en')('messageTo', { name })).toBe('Message ' + name)
    expect(translator('zh-CN')('deleteQuestion', { name })).toBe('删除「' + name + '」？')
    expect(translator('en')('askTool', { actor: name, tool: 'read' })).toBe(name + ' wants to use read')
  })
  it('switches execution prompts and known native errors without rewriting diagnostics', () => {
    const signature = '安装包签名与当前应用不一致，无法覆盖更新。'
    try {
      setLanguage('en')
      expect(serviceError(signature)).toContain('signature')
      expect(serviceError('更新服务器暂不可用（HTTP 503）。')).toBe('Update server unavailable (HTTP 503).')
      expect(serviceError('模型服务不可用。')).toBe('Model service unavailable.')
      expect(serviceError('custom: 原始诊断')).toBe('custom: 原始诊断')
      expect(environmentStatus(null, null).label).toBe('Checking connection')
      expect(agentProgressLabel()).toBe('Agent working')
      setLanguage('zh-CN')
      expect(environmentStatus(null, null).label).toBe('连接状态待确认')
      expect(serviceError(signature)).toBe(signature)
      expect(agentProgressLabel()).toBe('智能体正在处理')
    } finally { setLanguage('system') }
  })
  it('supplies both versions of each label', () => {
    for (const [english, chinese] of Object.values(messages)) {
      const fields = (s: string) => s.match(/\{\w+\}/g)?.sort() ?? []
      expect(fields(english)).toEqual(fields(chinese))
      expect(english.trim()).not.toBe('')
      expect(chinese.trim()).not.toBe('')
    }
  })
})
