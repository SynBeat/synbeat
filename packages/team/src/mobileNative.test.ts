import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const native = vi.hoisted(() => ({ enabled: true, handlers: new Map<string, (value?: unknown) => void>(), minimize: vi.fn() }))
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => native.enabled, getPlatform: () => 'android' } }))
vi.mock('@capacitor/app', () => ({ App: { addListener: vi.fn(async (name: string, callback: (value?: unknown) => void) => { native.handlers.set(name, callback); return { remove: vi.fn() } }), minimizeApp: native.minimize } }))
import { connectMobileHub, initializeMobileNative, isAppVisible, normalizeMobileHub } from './mobileNative'
let local: Record<string, string>, session: Record<string, string>
beforeEach(() => {
  vi.stubGlobal('AbortSignal', class {})
  local = { hub_access_token: 'old-token', access_token: 'legacy-token', synbeat_hub_url: 'https://old.example.com' }
  session = { 'synbeat-phone-navigation:old': 'old identifiers', unrelated: 'keep' }
  vi.stubGlobal('localStorage', { getItem: (key: string) => local[key] ?? null, setItem: (key: string, value: string) => { local[key] = value }, removeItem: (key: string) => { delete local[key] } })
  vi.stubGlobal('sessionStorage', new Proxy(session, { get: (target, key) => key === 'removeItem' ? (id: string) => { delete target[id] } : target[key as string] }))
  native.enabled = true; native.handlers.clear(); native.minimize.mockClear()
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
it('accepts an HTTPS Hub origin and rejects credentials, paths, queries and cleartext', () => {
  expect(normalizeMobileHub(' https://team.example.com:9443/ ')).toBe('https://team.example.com:9443')
  for (const url of ['http://10.0.0.1', 'https://alice:secret@team.example.com', 'https://team.example.com/path', 'https://team.example.com?token=x', 'https://team.example.com#fragment', 'javascript:alert(1)', 'invalid']) expect(() => normalizeMobileHub(url)).toThrow()
})
it('checks the new Hub without credentials and clears the old login only after successful verification', async () => {
  const fetch = vi.fn(async (_url: string, _options?: RequestInit) => new Response(JSON.stringify({ service: 'synbeat-hub' }), { status: 200 }))
  vi.stubGlobal('fetch', fetch)
  await connectMobileHub('https://new.example.com/')
  expect(fetch.mock.calls[0][0]).toBe('https://new.example.com/api/hub/health')
  expect(fetch.mock.calls[0][1]).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' })
  expect(fetch.mock.calls[0][1]).not.toHaveProperty('headers')
  expect(local.synbeat_hub_url).toBe('https://new.example.com')
  expect(local.hub_access_token).toBeUndefined(); expect(local.access_token).toBeUndefined()
  expect(session).toEqual({ unrelated: 'keep' })
})
it('keeps the existing Hub and login when the candidate is unreachable or is not SynBeat', async () => {
  for (const fetch of [vi.fn(async () => { throw Error('network') }), vi.fn(async () => new Response(JSON.stringify({ service: 'other' })))]) {
    vi.stubGlobal('fetch', fetch)
    await expect(connectMobileHub('https://new.example.com')).rejects.toThrow()
    expect(local.synbeat_hub_url).toBe('https://old.example.com'); expect(local.hub_access_token).toBe('old-token')
  }
})
it('bridges native foreground events and Android Back without approving or submitting work', async () => {
  const browser = new EventTarget(), page = new EventTarget(), back = vi.fn()
  const resumed = vi.fn(), key = vi.fn(); browser.addEventListener('synbeat:resume', resumed); page.addEventListener('keydown', key)
  let modal = false
  Object.assign(page, { visibilityState:'visible', querySelector: (selector: string) => selector === '.app-shell' ? {} : modal ? {} : null })
  vi.stubGlobal('window', browser); vi.stubGlobal('document', page); vi.stubGlobal('history', { state: { synbeatTeamPhone: { depth: 1 } }, back })
  vi.stubGlobal('KeyboardEvent', class extends Event { key: string; constructor(type: string, options: KeyboardEventInit) { super(type, options); this.key = options.key || '' } })
  await initializeMobileNative()
  native.handlers.get('appStateChange')?.({ isActive: false }); expect(resumed).not.toHaveBeenCalled(); expect(isAppVisible()).toBe(false)
  native.handlers.get('appStateChange')?.({ isActive: true }); expect(resumed).toHaveBeenCalledOnce(); expect(isAppVisible()).toBe(true)
  modal = true; native.handlers.get('backButton')?.(); expect(key).toHaveBeenCalledOnce(); expect(back).not.toHaveBeenCalled()
  modal = false; native.handlers.get('backButton')?.(); expect(back).toHaveBeenCalledOnce()
  history.state.synbeatTeamPhone.depth = 0; native.handlers.get('backButton')?.(); expect(native.minimize).toHaveBeenCalledOnce()
})
it('leaves browser and desktop lifecycle handling untouched', async () => {
  native.enabled = false
  await initializeMobileNative()
  expect(native.handlers.size).toBe(0)
})
