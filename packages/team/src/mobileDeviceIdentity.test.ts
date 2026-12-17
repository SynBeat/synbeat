import { expect, it, vi } from 'vitest'
import { createDeviceIdentity } from './mobileDeviceIdentity'

const id = '11111111-1111-4111-8111-111111111111'
const other = '22222222-2222-4222-8222-222222222222'
function storage(initial?: string) {
  let saved = initial
  return { getItem: () => saved || null, setItem: (_key: string, value: string) => { saved = value } }
}
it('migrates the browser identity once and reuses native storage after WebView storage loss', async () => {
  let nativeId: string | undefined
  const bridge = { getIdentity: vi.fn(async ({ legacyId }: { legacyId?: string }) => ({ id: nativeId ??= legacyId || other })) }
  const first = createDeviceIdentity(storage(id), bridge)
  expect(await Promise.all([first(), first()])).toEqual([id, id])
  expect(bridge.getIdentity).toHaveBeenCalledTimes(1)
  expect(await createDeviceIdentity(storage(), bridge)()).toBe(id)
  expect(await createDeviceIdentity(storage(other), bridge)()).toBe(id)
})
it('does not fall back to a new browser ID on native failure and retries later', async () => {
  const store = storage(id)
  const bridge = { getIdentity: vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue({ id }) }
  const resolve = createDeviceIdentity(store, bridge)
  await expect(resolve()).rejects.toThrow('busy')
  expect(store.getItem()).toBe(id)
  expect(await resolve()).toBe(id)
})
it('keeps the browser ID across reloads and rejects nonpersistent browser storage', async () => {
  const store = storage()
  const first = await createDeviceIdentity(store)()
  expect(first).toMatch(/^[a-f0-9-]{36}$/)
  expect(await createDeviceIdentity(store)()).toBe(first)
  const blocked = { getItem: () => null, setItem: () => { throw new Error('blocked') } }
  await expect(createDeviceIdentity(blocked)()).rejects.toThrow('storage unavailable')
  expect(await createDeviceIdentity(blocked, { getIdentity: async () => ({ id }) })()).toBe(id)
})
it('rejects a malformed native identity without overwriting the legacy value', async () => {
  const store = storage(id)
  await expect(createDeviceIdentity(store, { getIdentity: async () => ({ id: 'bad' }) })()).rejects.toThrow('Invalid device identity')
  expect(store.getItem()).toBe(id)
})
