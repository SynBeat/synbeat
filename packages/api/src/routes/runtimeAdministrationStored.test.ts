import { describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { AuthError, createAccessToken, type IdentityStore } from '@synbeat/core'
import { ExecutionStoreError, type PostgresDatabase } from '@synbeat/core/postgres'
import { createStoredRuntimeAdministrationRoutes } from './runtimeAdministrationStored.js'

function createApp(opts: { isAdmin?: boolean; modelRequests?: unknown[] | null } = {}) {
  const identity = {
    resolveIdentity: vi.fn(async () => ({
      user: { id: 7, publicId: 'user-7', username: 'alice', role: opts.isAdmin ? 'admin' : 'member', status: 'active' },
      membership: { organizationId: 'org-1', role: opts.isAdmin ? 'owner' : 'member' },
    })),
  } as unknown as IdentityStore
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('synbeat_runtime_admin')) return { rows: [{ allowed: Boolean(opts.isAdmin) }] }
    if (sql.includes('synbeat_runtime_operations')) return { rows: [{ result: opts.modelRequests ?? [] }] }
    return { rows: [] }
  })
  const database = {
    withScope: vi.fn(async (_scope: unknown, work: (c: { query: typeof query }) => Promise<unknown>) => work({ query })),
  } as unknown as PostgresDatabase
  const router = createStoredRuntimeAdministrationRoutes(identity, database)
  const app = new Hono()
  app.onError((error, c) => {
    if (error instanceof AuthError) return c.json({ detail: error.message }, error.status as 401 | 403)
    if (error instanceof ExecutionStoreError) return c.json({ detail: error.message }, error.statusCode as 404 | 409 | 422)
    return c.json({ detail: error.message }, 500)
  })
  app.route('/api', router)
  app.get('/api/public-probe', c => c.json({ ok: true }))
  return { app, router, database, query }
}

describe('runtimeAdministrationStored authentication', () => {
  it('requires authentication on every registered route and never intercepts sibling /api routes', async () => {
    const { app, router, database } = createApp()
    const uniqueRoutes = new Map<string, { method: string; path: string }>()
    for (const route of router.routes) {
      if (route.method === 'ALL') continue
      uniqueRoutes.set(`${route.method} ${route.path}`, { method: route.method, path: route.path })
    }
    expect(uniqueRoutes.size).toBeGreaterThanOrEqual(16)
    expect(uniqueRoutes.has('GET /hub/runtime/runs/:id/model-requests')).toBe(true)

    for (const { method, path } of uniqueRoutes.values()) {
      const concrete = '/api' + path.replaceAll(':id', '11111111-1111-4111-8111-111111111111')
      const response = await app.fetch(new Request(`http://hub.test${concrete}`, { method }))
      expect(response.status, `${method} ${concrete} should reject unauthenticated requests with 401`).toBe(401)
    }
    expect(database.withScope).not.toHaveBeenCalled()

    // Mounted at /api alongside other routers; sibling public routes must stay unaffected.
    const probe = await app.fetch(new Request('http://hub.test/api/public-probe'))
    expect(probe.status).toBe(200)
  })

  it('enforces admin authorization on GET /api/hub/runtime/runs/:id/model-requests', async () => {
    const token = await createAccessToken({ sub: 'user-7', username: 'alice', org_id: 'org-1', role: 'member', token_version: 1 })
    const nonAdmin = createApp({ isAdmin: false })
    const denied = await nonAdmin.app.fetch(new Request('http://hub.test/api/hub/runtime/runs/job-1/model-requests', {
      headers: { Authorization: `Bearer ${token}` },
    }))
    expect(denied.status).toBe(403)

    const entries = [{ attempt: 1, seq: 1, http_status: 429, error_code: 'official_daily_limit', error_message: '今日内测模型额度已用完。', created_at: '2026-12-12T00:00:00Z' }]
    const admin = createApp({ isAdmin: true, modelRequests: entries })
    const allowed = await admin.app.fetch(new Request('http://hub.test/api/hub/runtime/runs/job-1/model-requests', {
      headers: { Authorization: `Bearer ${token}` },
    }))
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toEqual({ run_id: 'job-1', items: entries })
  })
})
