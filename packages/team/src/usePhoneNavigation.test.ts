import { afterEach, expect, it, vi } from 'vitest'
import { clearPhoneRoute, readPhoneRoute, restorePhoneSelection } from './usePhoneNavigation'

afterEach(() => vi.unstubAllGlobals())

it('keeps the selected folder’s chat when leaving details via the close button or browser Back', () => {
  const parent = {view:'messages',subjectId:'agent:one',page:'chat',sessionId:'old'} as const
  for(const page of ['details','chat','workbench'] as const){
    const current={...parent,page,sessionId:'new'}
    expect(restorePhoneSelection(parent,current)).toEqual({...parent,sessionId:'new'})
    expect(restorePhoneSelection(parent,{...current,sessionId:'native-draft'})).toEqual({...parent,sessionId:'native-draft'})
    expect(restorePhoneSelection(parent,{...current,subjectId:'agent:two'})).toBe(parent)
    expect(restorePhoneSelection(parent,{...current,view:'settings'})).toBe(parent)
  }
})
function storage() {
  const values = new Map<string, string>()
  vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) })
  vi.stubGlobal('sessionStorage', { getItem: (key: string) => values.get(key) ?? null, removeItem: (key: string) => values.delete(key) })
  return values
}
it('restores the selected session for its account without reopening dialogs', () => {
  const values = storage()
  values.set('synbeat-phone-navigation:hub-a:org:alice', JSON.stringify({ view: 'messages', subjectId: 'agent:one', sessionId: 'older-session', page: 'details' }))
  expect(readPhoneRoute('hub-a:org:alice')).toEqual({ view: 'messages', subjectId: 'agent:one', sessionId: 'older-session', page: 'chat' })
  expect(readPhoneRoute('hub-a:org:bob')).toBeNull()
  expect(readPhoneRoute('hub-b:org:alice')).toBeNull()
  clearPhoneRoute('hub-a:org:alice')
  expect(readPhoneRoute('hub-a:org:alice')).toBeNull()
})
it('ignores malformed saved navigation and unsupported session identifiers', () => {
  const values = storage()
  for (const saved of ['bad-json', JSON.stringify({ view: 'other', subjectId: 'agent:one', page: 'chat' }), JSON.stringify({ view: 'messages', subjectId: 'agent:one', sessionId: { token: 'not-an-id' }, page: 'chat' })]) {
    values.set('synbeat-phone-navigation:alice', saved)
    expect(readPhoneRoute('alice')).toBeNull()
  }
})
it('does not restore phone navigation inside a native desktop app', () => {
  const values = storage()
  values.set('synbeat-phone-navigation:alice', JSON.stringify({ view: 'messages', subjectId: 'agent:one', page: 'chat' }))
  vi.stubGlobal('window', { synbeatDesktop: { version: 1 } })
  expect(readPhoneRoute('alice')).toBeNull()
})

it('restores a settings detail and rejects unknown settings destinations', () => {
  const values = storage()
  const route = { view: 'settings', subjectId: '', page: 'list', settingsSection: 'appearance' }
  values.set('synbeat-phone-navigation:alice', JSON.stringify(route))
  expect(readPhoneRoute('alice')).toEqual(route)
  values.set('synbeat-phone-navigation:alice', JSON.stringify({ ...route, settingsSection: 'unknown' }))
  expect(readPhoneRoute('alice')).toBeNull()
})
