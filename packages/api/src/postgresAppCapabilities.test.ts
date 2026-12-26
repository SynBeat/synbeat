import { describe, expect, it, vi } from 'vitest'
import { createAccessToken } from '@synbeat/core'
import type { PostgresDatabase, PostgresIdentityStore } from '@synbeat/core/postgres'
import type { BlobBackend } from './storage/blobStore.js'
import { createPostgresIdentityApp } from './postgresApp.js'
import { defaultHubCapabilities } from './routes/auth.js'

describe('PostgreSQL Hub hub_capabilities parity', () => {
  it('exposes every key from defaultHubCapabilities and ties device_file_access to blob transfer support', async () => {
    const token = await createAccessToken({ sub: 'user-1', username: 'alice', org_id: 'org-1', role: 'admin', token_version: 1 })
    const identity = {
      resolveIdentity: vi.fn(async () => ({
        user: { id: 1, publicId: 'user-1', username: 'alice', role: 'admin', status: 'active', avatarDataUrl: null, email: null },
        membership: { organizationId: 'org-1', role: 'owner' },
      })),
      identity: vi.fn(async () => ({ user_id: 'user-1', username: 'alice', role: 'admin', organization_id: 'org-1', membership_role: 'owner' })),
    } as unknown as PostgresIdentityStore
    const database = {} as PostgresDatabase

    const withTransfer = createPostgresIdentityApp(identity, database, { removeTransfer: vi.fn() } as unknown as BlobBackend)
    const resEnabled = await withTransfer.fetch(new Request('http://hub.test/api/hub/auth/me', {
      headers: { Authorization: `Bearer ${token}` },
    }))
    expect(resEnabled.status).toBe(200)
    const bodyEnabled = await resEnabled.json() as { hub_capabilities: Record<string, unknown> }
    for (const key of Object.keys(defaultHubCapabilities())) {
      expect(bodyEnabled.hub_capabilities, `missing hub_capabilities.${key}`).toHaveProperty(key)
    }
    expect(bodyEnabled.hub_capabilities.device_file_access).toBe(true)
    // Clients ask for the newest turns of a long chat only when the Hub says it serves them.
    expect(bodyEnabled.hub_capabilities.newest_private_history).toBe(true)
    // The list of rooms asks for every running task at once only where the task service answers.
    expect(bodyEnabled.hub_capabilities.room_activity).toBe(false)

    const withoutTransfer = createPostgresIdentityApp(identity, database, {} as unknown as BlobBackend)
    const resDisabled = await withoutTransfer.fetch(new Request('http://hub.test/api/hub/auth/me', {
      headers: { Authorization: `Bearer ${token}` },
    }))
    expect(resDisabled.status).toBe(200)
    const bodyDisabled = await resDisabled.json() as { hub_capabilities: Record<string, unknown> }
    expect(bodyDisabled.hub_capabilities.device_file_access).toBe(false)
  })
})
