import { Languages } from 'lucide-react'
import { useSyncExternalStore } from 'react'

export type Language = 'en' | 'zh-CN'
export type Preference = Language | 'system'
const key = 'synbeat-language'
const listeners = new Set<() => void>()

export function resolveLanguage(choice: Preference, browser: string): Language {
  return choice === 'system' ? (/^zh(?:-|$)/i.test(browser) ? 'zh-CN' : 'en') : choice
}

export function parsePreference(value: string | null): Preference {
  return value === 'en' || value === 'zh-CN' ? value : 'system'
}

function storedPreference(): Preference {
  try { return parsePreference(localStorage.getItem(key)) } catch { return 'system' }
}

let choice = storedPreference()
export function currentLanguage() {
  return resolveLanguage(choice, typeof navigator === 'undefined' ? 'en' : navigator.language)
}

export function localText(english: string, chinese: string) {
  return currentLanguage() === 'zh-CN' ? chinese : english
}

function notify() {
  if (typeof document !== 'undefined') {
    const lang = currentLanguage()
    document.documentElement.lang = lang
    document.title = lang === 'en' ? 'SynBeat' : '即应 SynBeat'
  }
  listeners.forEach(update => update())
}

export function initializeLanguage() {
  notify()
  window.addEventListener('languagechange', notify)
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) {
      choice = storedPreference()
      notify()
    }
  })
}

function subscribe(update: () => void) {
  listeners.add(update)
  return () => { listeners.delete(update) }
}

export function useLanguage() {
  return useSyncExternalStore(subscribe, currentLanguage)
}

export function setLanguage(value: Preference) {
  choice = value
  try { localStorage.setItem(key, value) } catch { /* Session only when storage is unavailable. */ }
  notify()
}

export function LanguagePicker({ compact = false }: { compact?: boolean }) {
  const value = useSyncExternalStore(subscribe, () => choice)
  const zh = useLanguage() === 'zh-CN'
  const picker = <select value={value} aria-label={zh ? '语言' : 'Language'} data-testid="language-picker"
    title={compact ? (zh ? '切换语言' : 'Change language') : undefined}
    className="ml-auto min-h-9 max-w-full rounded-lg border border-border bg-card px-2 text-xs text-foreground"
    onChange={event => setLanguage(parsePreference(event.target.value))}>
    <option value="system">{zh ? '跟随系统' : 'System default'}</option>
    <option value="en" lang="en">English</option>
    <option value="zh-CN" lang="zh-CN">简体中文</option>
  </select>
  if (!compact) return picker
  return <label className="login-language relative ml-auto grid shrink-0 place-items-center">
    <Languages aria-hidden="true" size={18} />
    {picker}
  </label>
}
