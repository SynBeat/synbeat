import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api, peekWorkspaceDirectory, clearSession } from './api'
let token = 'account-a'
beforeEach(() => {
  token = 'account-a'
  vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1' } })
  vi.stubGlobal('localStorage', { getItem: (key: string) => key === 'hub_access_token' ? token : null, removeItem: () => {} })
})
afterEach(async () => { await clearSession(); vi.useRealTimers(); vi.unstubAllGlobals() })
const directory = { workspace_id: 'ws', path: '', entries: [{ path: 'note.txt', name: 'note.txt', is_dir: false, size: 4 }] }
it('shows a short-lived snapshot but revalidates every visit, clearing revoked access', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(directory)).mockResolvedValueOnce(Response.json({ detail: 'denied' }, { status: 403 }))
  vi.stubGlobal('fetch', fetch)
  await api.workspaceDirectory('ws')
  expect(peekWorkspaceDirectory('ws')).toEqual(directory)
  await expect(api.workspaceDirectory('ws')).rejects.toMatchObject({ status: 403 })
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(peekWorkspaceDirectory('ws')).toBeUndefined()
})
it('isolates accounts and sessions and expires snapshots', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(directory)))
  await api.workspaceDirectory('ws', '', 'session-a')
  expect(peekWorkspaceDirectory('ws', '', 'session-b')).toBeUndefined()
  expect(peekWorkspaceDirectory('ws', '', 'session-a')).toEqual(directory)
  vi.advanceTimersByTime(30_001)
  expect(peekWorkspaceDirectory('ws', '', 'session-a')).toBeUndefined()
  await api.workspaceDirectory('ws')
  token = 'account-b'
  expect(peekWorkspaceDirectory('ws')).toBeUndefined()
})
it('shares concurrent reads but never restores pre-write directory data', async () => {
  let resolve!: (value: Response) => void
  const fetch = vi.fn().mockImplementationOnce(() => new Promise<Response>(done => { resolve = done })).mockResolvedValueOnce(Response.json({ ok: true }))
  vi.stubGlobal('fetch', fetch)
  const first = api.workspaceDirectory('ws'), second = api.workspaceDirectory('ws')
  expect(fetch).toHaveBeenCalledTimes(1)
  await api.updateWorkspaceFile('ws', 'note.txt', 'new', 'old')
  resolve(Response.json(directory))
  await Promise.all([first, second])
  expect(peekWorkspaceDirectory('ws')).toBeUndefined()
})
