import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDatabase, initDatabase, type AuthUserRow } from '@synbeat/core'
import { DeviceWorkspaceService } from './deviceWorkspaceService.js'

// Phone presence uses the real database; unrelated execution engines stay unloaded.
vi.mock('./cloudSandboxService.js', () => ({ CloudSandboxService: class { available() { return false } } }))
vi.mock('./executionNodeService.js', () => ({ NODE_LEASE_MS: 45_000, nodeSupportsHarness: () => false }))
vi.mock('./privateExecutionControlService.js', () => ({ PrivateExecutionControlService: class {} }))
vi.mock('./remoteToolQueueService.js', () => ({ RemoteToolQueueService: class {} }))
vi.mock('./nativeRuntimeConnectionService.js', () => ({ NativeRuntimeConnectionService: class {} }))

const alice = { id: 1, username: 'alice', role: 'user', __jwtPayload: { org_id: 'org' } } as unknown as AuthUserRow
const bob = { id: 2, username: 'bob', role: 'user', __jwtPayload: { org_id: 'org' } } as unknown as AuthUserRow
const otherOrg = { ...alice, __jwtPayload: { org_id: 'other' } } as unknown as AuthUserRow
const id = '11111111-1111-4111-8111-111111111111'
const second = '22222222-2222-4222-8222-222222222222'
let now: number, service: DeviceWorkspaceService
beforeEach(() => { closeDatabase(); initDatabase(':memory:'); now = Date.now(); service = new DeviceWorkspaceService(() => now) })
afterEach(() => closeDatabase())
it('updates one phone across repeated heartbeats without merging distinct Android installs', () => {
  service.touchPhone(alice, { id, platform: 'android' })
  now += 1000
  service.touchPhone(alice, { id, platform: 'android' })
  expect(service.devices(alice).phones).toEqual([{ id, platform: 'android', online: true, last_seen_at: new Date(now).toISOString() }])
  service.touchPhone(alice, { id: second, platform: 'android' })
  expect(service.devices(alice).phones).toHaveLength(2)
})
it('removes only the requesting account’s offline record and lets it return on the next heartbeat', () => {
  for (const user of [alice, bob, otherOrg]) service.touchPhone(user, { id, platform: 'android' })
  expect(() => service.removePhone(alice, id)).toThrow('仍在线')
  now += 90001
  service.removePhone(alice, id)
  expect(service.devices(alice).phones).toHaveLength(0)
  expect(service.devices(bob).phones).toHaveLength(1)
  expect(service.devices(otherOrg).phones).toHaveLength(1)
  service.touchPhone(alice, { id, platform: 'android' })
  expect(service.devices(alice).phones[0].online).toBe(true)
})
it('expires old phones, validates identifiers and rejects worker credentials', () => {
  service.touchPhone(alice, { id, platform: 'android' })
  now += 31 * 24 * 60 * 60 * 1000
  expect(service.devices(alice).phones).toHaveLength(0)
  expect(() => service.removePhone(alice, '../invalid')).toThrow('无效')
  expect(() => service.removePhone({ ...alice, token_use: 'worker' } as AuthUserRow, id)).toThrow('用户身份')
})
