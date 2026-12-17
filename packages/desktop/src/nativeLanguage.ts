let language: 'en' | 'zh-CN' = 'en'

export function setNativeLanguage(value: unknown) {
  if ((value !== 'en' && value !== 'zh-CN') || language === value) return false
  language = value
  return true
}

export function localText(english: string, chinese: string) {
  return language === 'zh-CN' ? chinese : english
}
