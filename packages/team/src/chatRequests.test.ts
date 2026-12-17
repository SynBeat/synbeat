import { setLanguage } from './language'
import { beforeAll, afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from './api'

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1' } })
  vi.stubGlobal('localStorage', { getItem: (key: string) => key === 'hub_access_token' ? 'fixture-token' : null })
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

function pendingFetch() {
  vi.stubGlobal('fetch', vi.fn((_url, options: RequestInit) => new Promise((_resolve, reject) => {
    const signal = options.signal!
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })))
}

describe('chat history reads', () => {
  it('keeps explicit cancellation distinct from a failed Hub connection', async () => {
    pendingFetch()
    const controller = new AbortController()
    const response = api.roomMessages('room', controller.signal)
    controller.abort()
    await expect(response).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('reports a stalled history request as a retryable timeout', async () => {
    vi.useFakeTimers()
    pendingFetch()
    const response = api.directMessages('bob')
    const rejected = expect(response).rejects.toMatchObject({ status: 408, detail: '连接 SynBeat Hub 超时，请重试' })
    vi.advanceTimersByTime(15000)
    await rejected
    expect(vi.getTimerCount()).toBe(0)
  })

  it('bypasses browser HTTP history caching while retaining application-level history', async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL, _options: RequestInit) => new Response(JSON.stringify({ items: [] })))
    vi.stubGlobal('fetch', fetch)
    await api.roomMessages('room')
    expect(fetch.mock.calls[0][1]).toMatchObject({ cache: 'no-store', headers: { Authorization: 'Bearer fixture-token' } })
  })

  it('still reports network failures as connection errors', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    await expect(api.directMessages('bob')).rejects.toEqual(new ApiError(0, '无法连接 SynBeat Hub'))
  })
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
