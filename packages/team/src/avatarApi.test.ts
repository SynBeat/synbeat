import { afterEach, expect, it, vi } from 'vitest'
import { api } from './api'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('resolves the same bundled avatar through list, detail and membership endpoints', async () => {
  vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1' } })
  vi.stubGlobal('localStorage', { getItem: () => 'avatar-fixture-token' })
  const agent = { id: 'researcher', name: '研究员', avatarAsset: 'researcher', avatarDataUrl: null }
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const path = new URL(input, 'http://127.0.0.1').pathname
    const body = path.endsWith('/members') || path.includes('/work-items/') ? { items: [{ agent }] }
      : path.endsWith('/agents') ? { items: [agent] } : agent
    return Response.json(body)
  }))
  const listed = (await api.agents(true)).items[0]
  const detail = await api.agent(agent.id)
  const room = (await api.roomMembers('room')).items[0].agent!
  const work = (await api.workItemAgents('work')).items[0].agent
  expect(listed.avatarDataUrl).toContain('avatars/synbeat/02-mint.png')
  for (const entry of [detail, room, work]) expect(entry.avatarDataUrl).toBe(listed.avatarDataUrl)
})
