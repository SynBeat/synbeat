import { useEffect, useRef } from 'react'

export type PhoneView = 'messages' | 'contacts' | 'files' | 'connectors' | 'market' | 'settings' | 'more'
export type SettingsSection = 'organization' | 'llm' | 'usage' | 'appearance' | 'account' | 'devices' | 'archive' | 'runtime'
const settingsSections: SettingsSection[] = ['organization', 'llm', 'usage', 'appearance', 'account', 'devices', 'archive','runtime']
export type PhoneRoute = { view: PhoneView; subjectId: string; sessionId?: string; settingsSection?: SettingsSection; page: 'list' | 'chat' | 'details' | 'workbench' }
const views: PhoneView[] = ['messages', 'contacts', 'files', 'connectors', 'market', 'settings', 'more']
const storageKey = (account: string) => `synbeat-phone-navigation:${account}`
function valid(value: unknown): value is PhoneRoute {
  if (!value || typeof value !== 'object') return false
  const route = value as PhoneRoute
  return (route.settingsSection === undefined || settingsSections.includes(route.settingsSection)) && views.includes(route.view) && typeof route.subjectId === 'string' && route.subjectId.length < 256 && (route.sessionId === undefined || (typeof route.sessionId === 'string' && route.sessionId.length < 256)) && ['list', 'chat', 'details', 'workbench'].includes(route.page)
}
export function readPhoneRoute(account: string): PhoneRoute | null {
  if (window.synbeatDesktop || !window.matchMedia('(max-width: 760px)').matches) return null
  try {
    const route: unknown = JSON.parse(sessionStorage.getItem(storageKey(account)) || 'null')
    // Restore navigation only. Dialogs and execution actions always need a fresh interaction.
    return valid(route) ? { ...route, page: route.page === 'list' ? 'list' : 'chat' } : null
  } catch { return null }
}
export function clearPhoneRoute(account: string) {
  try { sessionStorage.removeItem(storageKey(account)) } catch { /* Storage can be disabled. */ }
}
const routeKey = (route: PhoneRoute) => JSON.stringify([route.view, route.view === 'messages' ? route.page : route.view === 'settings' ? route.settingsSection || '' : '', route.view === 'messages' && route.page !== 'list' ? route.subjectId : ''])

// Session changes replace the current entry. Older detail/chat entries for
// the same agent must not undo a newer folder selection on Back or Forward.
export function restorePhoneSelection(saved: PhoneRoute, current: PhoneRoute): PhoneRoute {
  if (saved.view !== 'messages' || current.view !== 'messages' || saved.subjectId !== current.subjectId ||
      !current.subjectId.startsWith('agent:') || !current.sessionId || saved.sessionId === current.sessionId) return saved
  return { ...saved, sessionId: current.sessionId }
}

/** Browser history stores identifiers, never drafts, files, credentials or task actions. */
export function usePhoneNavigation(enabled: boolean, account: string, route: PhoneRoute, navigate: (route: PhoneRoute) => void) {
  const latest = useRef({account, route})
  latest.current = {account, route}
  const onNavigate = useRef(navigate)
  onNavigate.current = navigate
  useEffect(() => {
    if (!enabled) return
    const pop = (event: PopStateEvent) => {
      const saved = event.state?.synbeatTeamPhone
      if (saved?.account !== account || latest.current.account !== account || !valid(saved.route)) return
      const target = restorePhoneSelection(saved.route, latest.current.route)
      if (target !== saved.route) history.replaceState({ ...event.state, synbeatTeamPhone: { ...saved, route: target } }, '')
      onNavigate.current(target)
    }
    window.addEventListener('popstate', pop)
    return () => window.removeEventListener('popstate', pop)
  }, [enabled, account])
  const key = routeKey(route)
  useEffect(() => {
    if (!enabled) return
    try { sessionStorage.setItem(storageKey(account), JSON.stringify(route)) } catch { /* Navigation still works without storage. */ }
    const previous = history.state?.synbeatTeamPhone
    const sameAccount = previous?.account === account && valid(previous.route)
    const depth = sameAccount && Number.isSafeInteger(previous.depth) ? previous.depth : 0
    if (sameAccount && depth > 0 && previous.parentKey === key && routeKey(previous.route) !== key) {
      history.back()
      return
    }
    const changed = sameAccount && routeKey(previous.route) !== key
    // Returning from a chat should preserve its selection in the conversation list.
    if (changed && previous.route.view === 'messages' && previous.route.page === 'list' && route.view === 'messages' && route.page === 'chat') {
      history.replaceState({ ...history.state, synbeatTeamPhone: { ...previous, route: { ...previous.route, subjectId: route.subjectId, sessionId: route.sessionId } } }, '')
    }
    const next = { ...history.state, synbeatTeamPhone: {
      account, route, depth: changed ? depth + 1 : depth,
      parentKey: changed ? routeKey(previous.route) : sameAccount ? previous.parentKey : undefined,
    } }
    if (changed) history.pushState(next, '')
    else history.replaceState(next, '')
  }, [enabled, account, key, route.subjectId, route.sessionId])
}
