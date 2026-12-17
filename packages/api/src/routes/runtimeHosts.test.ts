import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agents, AuthError, closeDatabase, getDatabase, HttpError, initDatabase } from '@synbeat/core'
import { Hono } from 'hono'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { createAuthRoutes, requireAuth } from './auth.js'
import { createOrganizationRoutes } from './organizations.js'
import rosterRoutes from './roster.js'
import runtimeRoutes from './runtime.js'

function buildApp(): Hono {
  const adapter = new HubDatabaseAdapter(getDatabase()) as any
  const app = new Hono()
  app.onError((error: any, c) => {
    if (error instanceof HttpError) return c.json({ detail: error.message }, error.statusCode as 403)
    if (error instanceof AuthError) return c.json({ detail: error.message }, error.status as 403)
    throw error
  })
  app.route('/api/hub/auth', createAuthRoutes(adapter))
  app.use('/api/hub/organizations/*', requireAuth(adapter))
  app.route('/api/hub/organizations', createOrganizationRoutes(adapter))
  app.use('/api/hub/roster/*', requireAuth(adapter, { allowWorker: true }))
  app.route('/api/hub/roster', rosterRoutes)
  app.use('/api/hub/runtime/*', requireAuth(adapter, { allowWorker: true }))
  app.route('/api/hub/runtime', runtimeRoutes)
  return app
}

async function registerAndLogin(app: Hono, username: string): Promise<string> {
  expect((await app.request('/api/hub/auth/register', {
    method: 'POST',
    body: JSON.stringify({ username, password: 'secret123' }),
    headers: { 'Content-Type': 'application/json' },
  })).status).toBe(201)
  const response = await app.request('/api/hub/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password: 'secret123' }),
    headers: { 'Content-Type': 'application/json' },
  })
  return ((await response.json()) as { access_token: string }).access_token
}

describe('Runtime Host control plane', () => {
  beforeEach(async () => { await initDatabase(':memory:') })
  afterEach(() => closeDatabase())

  it('requires both private Agent and Workspace permission, and rejects a worker-only context probe', async () => {
    const app = buildApp()
    const alice = await registerAndLogin(app, 'alice'), bob = await registerAndLogin(app, 'bob')
    const identity = await (await app.request('/api/hub/auth/me', { headers: { Authorization: `Bearer ${alice}` } })).json() as { organization_id: string }
    getDatabase().insert(agents).values({ id: 'alice-agent', organizationId: identity.organization_id, name: 'Alice', harnessKind: 'pi', createdBy: 'alice' }).run()
    const createWorkspace = async (token: string, slug: string) => (await (await app.request('/api/hub/organizations/current/workspaces', {
      method: 'POST', body: JSON.stringify({ slug, name: slug }), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    })).json() as { id: string }).id
    const own = await createWorkspace(alice, 'own'), other = await createWorkspace(bob, 'other')
    const probe = (token: string, workspaceId: string, access = 'write') => app.request(`/api/hub/runtime/directory-context?kind=agent&id=alice-agent&workspace_id=${workspaceId}&access=${access}`, { headers: { Authorization: `Bearer ${token}` } })
    expect((await probe(alice, own)).status).toBe(200)
    expect((await probe(alice, other)).status).toBe(403)
    expect((await probe(bob, own)).status).toBe(404)
    expect((await probe(alice, own, 'root')).status).toBe(422)
    const registration = await app.request('/api/hub/roster/workstations', { method: 'POST', headers: { Authorization: `Bearer ${alice}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ workstation_id: 'private-device', name: 'Private device' }) })
    const worker = await registration.json() as { worker_access_token: string }
    expect((await probe(worker.worker_access_token, own)).status).toBe(403)
  })

  it('registers an opaque Workspace mount and exposes no local filesystem path', async () => {
    const app = buildApp()
    const userToken = await registerAndLogin(app, 'alice')
    const workspaceResponse = await app.request('/api/hub/organizations/current/workspaces', {
      method: 'POST',
      body: JSON.stringify({ slug: 'alpha', name: 'Alpha' }),
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
    })
    const workspaceId = ((await workspaceResponse.json()) as { id: string }).id
    const registration = await app.request('/api/hub/roster/workstations', {
      method: 'POST',
      body: JSON.stringify({ workstation_id: 'desktop-alice', name: 'Alice Mac', capabilities: ['agent.execute', 'workspace.local'] }),
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
    })
    expect(registration.status).toBe(201)
    const workerToken = ((await registration.json()) as { worker_access_token: string }).worker_access_token

    const mounted = await app.request('/api/hub/runtime/hosts/desktop-alice/mounts', {
      method: 'POST',
      body: JSON.stringify({ workspace_id: workspaceId, mount_key: 'project-alpha', label: 'Alpha 本地目录', kind: 'local', access_mode: 'write', root_fingerprint: 'sha256:opaque' }),
      headers: { Authorization: `Bearer ${workerToken}`, 'Content-Type': 'application/json' },
    })
    expect(mounted.status).toBe(201)
    const mount = await mounted.json() as Record<string, unknown>
    expect(mount).toMatchObject({ workspace_id: workspaceId, runtime_host_id: 'desktop-alice', mount_key: 'project-alpha', online: true })
    expect(JSON.stringify(mount)).not.toContain('/Users/')

    const hostsResponse = await app.request(`/api/hub/runtime/hosts?workspace_id=${workspaceId}`, { headers: { Authorization: `Bearer ${userToken}` } })
    expect(hostsResponse.status).toBe(200)
    const hosts = (await hostsResponse.json()) as { items: Array<{ runtime_host_id: string; mounts: unknown[] }> }
    expect(hosts.items).toHaveLength(1)
    expect(hosts.items[0]).toMatchObject({ runtime_host_id: 'desktop-alice' })
    expect(hosts.items[0].mounts).toHaveLength(1)

    const heartbeat = await app.request('/api/hub/runtime/hosts/desktop-alice/heartbeat', {
      method: 'POST',
      body: JSON.stringify({ mount_keys: ['project-alpha'] }),
      headers: { Authorization: `Bearer ${workerToken}`, 'Content-Type': 'application/json' },
    })
    expect(heartbeat.status).toBe(200)
  })

  it('does not reveal a private project Host to an unrelated organization member', async () => {
    const app = buildApp()
    const aliceToken = await registerAndLogin(app, 'alice')
    const bobToken = await registerAndLogin(app, 'bob')
    const workspace = await app.request('/api/hub/organizations/current/workspaces', {
      method: 'POST', body: JSON.stringify({ slug: 'private-alpha', name: 'Private Alpha' }),
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
    })
    const workspaceId = ((await workspace.json()) as { id: string }).id
    const response = await app.request(`/api/hub/runtime/hosts?workspace_id=${workspaceId}`, { headers: { Authorization: `Bearer ${bobToken}` } })
    expect(response.status).toBe(403)
  })
})
