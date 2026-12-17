import { setLanguage } from './language'
import { beforeAll, afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from './api'

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } })
  vi.stubGlobal('localStorage', { getItem: () => null })
})
afterEach(() => vi.unstubAllGlobals())

it('includes older SQL work items in the existing-work picker', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ items: [{ id: 'new' }], next_cursor: 'older-page' }))
    .mockResolvedValueOnce(Response.json({ items: [{ id: 'old' }], next_cursor: null }))
  vi.stubGlobal('fetch', fetch)
  expect((await api.workItems()).items.map(item => item.id)).toEqual(['new', 'old'])
  expect(new URL(fetch.mock.calls[1][0]).searchParams.get('before')).toBe('older-page')
})
it('still accepts the unpaged legacy work response', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [{ id: 'legacy' }] })))
  expect((await api.workItems()).items.map(item => item.id)).toEqual(['legacy'])
})
it('rejects repeating page cursors instead of silently dropping older work', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [], next_cursor: 'repeated' })))
  await expect(api.workItems()).rejects.toThrow('分页')
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
