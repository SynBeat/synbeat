import { serviceError } from './serviceErrors'
import { Capacitor, registerPlugin } from '@capacitor/core'

const key = 'synbeat-mobile-device-id'
const valid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
interface DeviceIdentityBridge { getIdentity(options: { legacyId?: string }): Promise<{ id: string }> }
const bridge = registerPlugin<DeviceIdentityBridge>('DeviceIdentity')

function randomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

// One in-flight lookup also prevents StrictMode and presence/settings from racing.
export function createDeviceIdentity(storage: Pick<Storage, 'getItem' | 'setItem'>, native?: DeviceIdentityBridge) {
  let pending: Promise<string> | undefined
  return () => pending ??= (async () => {
    let legacyId: string | undefined
    try { const saved = storage.getItem(key); if (valid(saved)) legacyId = saved } catch { /* Native storage remains available. */ }
    const id = native ? (await native.getIdentity({ legacyId })).id : legacyId || randomId()
    if (!valid(id)) throw new Error('Invalid device identity')
    try { storage.setItem(key, id) } catch {
      // A browser without persistent storage must not mint a new device on each visit.
      if (!native && !legacyId) throw new Error('Device storage unavailable')
    }
    return id
  })().catch(error => { pending = undefined; throw error })
}
let resolveIdentity: ReturnType<typeof createDeviceIdentity> | undefined
export function mobileDeviceId() {
  resolveIdentity ??= createDeviceIdentity({
    getItem: key => localStorage.getItem(key),
    setItem: (key, value) => localStorage.setItem(key, value),
  }, Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('DeviceIdentity') ? bridge : undefined)
  return resolveIdentity().catch(error => {
    if (error instanceof Error && serviceError(error.message) !== error.message) throw new Error(serviceError(error.message))
    throw error
  })
}
