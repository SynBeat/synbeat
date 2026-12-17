import { setLanguage } from './language'
import { beforeAll, afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from './api'

describe('execution setup as part of joining', () => {
  const calls: Array<{ path: string; body: any }> = []
  let failSetup = false
  let failJoin = false
  let notices: string[] = []
  beforeEach(() => {
    calls.length = 0; failSetup = false; failJoin = false; notices = []
    vi.stubGlobal('window', { synbeatDesktop: { version: 1, apiOrigin: 'https://desktop.test' }, location: { origin: 'https://desktop.test' }, dispatchEvent: (event: CustomEvent) => { notices.push(event.detail); return true } })
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const path = new URL(String(url)).pathname
      calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      if (path.includes('/api/desktop/group/')) return Response.json({ detail: '设备离线' }, { status: failSetup ? 409 : 200 })
      if (failJoin && path === '/api/hub/rooms') return Response.json({ detail: '邀请失败' }, { status: 403 })
      return Response.json({ id: 'room' })
    }))
  })
  afterEach(() => vi.unstubAllGlobals())

  it('sets up deduplicated group/team members only after membership succeeds', async () => {
    await api.createRoom({ name: 'Team', conversation_kind: 'agent_team', agent_ids: ['a', 'b'], steward_agent_id: 'a' })
    const join = calls.findIndex(call => call.path === '/api/hub/rooms')
    const setups = calls.filter(call => call.path.includes('/api/desktop/group/'))
    expect(setups).toHaveLength(2)
    expect(calls.indexOf(setups[0])).toBeGreaterThan(join)
    expect(setups.map(call => call.body)).toEqual([{ enabled: true, automatic: true }, { enabled: true, automatic: true }])
  })
  it('covers individual agent invitations and team edits, but not human invitations', async () => {
    await api.addRoomMember('room', 'user', 'human')
    expect(calls.some(call => call.path.includes('/api/desktop/group/'))).toBe(false)
    await api.addRoomMember('room', 'agent', 'a')
    await api.updateAgentTeam('room', { name: 'Team', description: '', agent_ids: ['a', 'b'], steward_agent_id: 'a' })
    expect(calls.filter(call => call.path.includes('/api/desktop/group/'))).toHaveLength(3)
  })
  it('does not configure anything if room creation failed', async () => {
    failJoin = true
    await expect(api.createRoom({ name: 'Team', agent_ids: ['a'] })).rejects.toThrow('邀请失败')
    expect(calls.some(call => call.path.includes('/api/desktop/group/'))).toBe(false)
  })
  it('reports partial setup failure without pretending the room creation failed', async () => {
    failSetup = true
    expect(await api.createRoom({ name: 'Team', agent_ids: ['a'] })).toEqual({ id: 'room' })
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('已加入成功')
    expect(notices[0]).toContain('设备离线')
  })
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
