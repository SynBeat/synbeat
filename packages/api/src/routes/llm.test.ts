import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { createLlmProviderRoutes } from './llm.js'

interface ProviderRow {
  id: string
  organizationId: string
  userId: number | null
  kind: string
  name: string
  apiKey: string
  baseUrl: string
  modelsJson: string
  enabled: boolean
  createdAt: string
}

function providerDb() {
  const rows: ProviderRow[] = []
  const db = {
    rows,
    forOrganization: () => db,
    listLlmProviders: () => rows,
    getLlmProvider: (id: string) => rows.find((row) => row.id === id) || null,
    createLlmProvider: (input: Omit<ProviderRow, 'organizationId' | 'createdAt'>) => {
      const row = { ...input, organizationId: 'org-a', createdAt: new Date(0).toISOString() } as ProviderRow
      rows.push(row)
      return row
    },
    updateLlmProvider: (id: string, patch: Partial<ProviderRow>) => {
      const row = rows.find((item) => item.id === id)
      if (!row) return null
      Object.assign(row, patch)
      return row
    },
    deleteLlmProvider: (id: string) => {
      const index = rows.findIndex((row) => row.id === id)
      if (index < 0) return false
      rows.splice(index, 1)
      return true
    },
  }
  return db
}

function appFor(db: ReturnType<typeof providerDb>, id: number, username: string, role: 'owner' | 'admin' | 'member' = 'member') {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('user', { id, username, role: 'user', __jwtPayload: { org_id: 'org-a' }, __membership: { organizationId: 'org-a', role } } as any)
    await next()
  })
  app.route('/api/llm/providers', createLlmProviderRoutes(db as any))
  return app
}

const json = (body: unknown, method = 'POST') => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

describe('LLM provider privacy', () => {
  it('isolates private providers and never returns API keys', async () => {
    const db = providerDb()
    const alice = appFor(db, 1, 'alice')
    const bob = appFor(db, 2, 'bob')
    const owner = appFor(db, 3, 'owner', 'owner')

    const created = await alice.request('/api/llm/providers', json({ name: 'Alice key', api_key: 'alice-secret', models: ['model-a'] }))
    expect(created.status).toBe(201)
    const aliceProvider = await created.json() as any
    expect(aliceProvider).toMatchObject({ shared: false, can_manage: true, user_id: 1, api_key_set: true, models: ['model-a'] })
    expect(JSON.stringify(aliceProvider)).not.toContain('alice-secret')

    expect((await bob.request('/api/llm/providers')).status).toBe(200)
    expect((await (await bob.request('/api/llm/providers')).json() as any).items).toEqual([])
    expect((await bob.request(`/api/llm/providers/${aliceProvider.id}`)).status).toBe(404)
    expect((await bob.request(`/api/llm/providers/${aliceProvider.id}`, json({ name: 'stolen' }, 'PATCH'))).status).toBe(404)
    expect((await owner.request(`/api/llm/providers/${aliceProvider.id}`, { method: 'DELETE' })).status).toBe(404)
  })

  it('allows only organization admins to publish and manage shared providers', async () => {
    const db = providerDb()
    const member = appFor(db, 1, 'member')
    const owner = appFor(db, 2, 'owner', 'owner')

    expect((await member.request('/api/llm/providers', json({ name: 'Forbidden', shared: true }))).status).toBe(403)
    const created = await owner.request('/api/llm/providers', json({ name: 'Shared', shared: true, api_key: 'shared-secret', models: ['shared-model'] }))
    expect(created.status).toBe(201)
    const provider = await created.json() as any
    expect(provider).toMatchObject({ shared: true, can_manage: true, user_id: null, api_key_set: true })

    const memberList = await (await member.request('/api/llm/providers')).json() as any
    expect(memberList.items).toContainEqual(expect.objectContaining({ id: provider.id, shared: true, can_manage: false }))
    expect(JSON.stringify(memberList)).not.toContain('shared-secret')
    expect((await member.request(`/api/llm/providers/${provider.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Nope' }) })).status).toBe(404)
    expect((await member.request(`/api/llm/providers/${provider.id}`, { method: 'DELETE' })).status).toBe(404)
    expect(db.rows[0]?.name).toBe('Shared')
    expect((await owner.request(`/api/llm/providers/${provider.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Updated', api_key: '' }) })).status).toBe(200)
    expect(db.rows[0]?.apiKey).toBe('shared-secret')
  })
})

it('round trips per-model image capability without disclosing credentials',async()=>{
 const app=appFor(providerDb(),1,'alice')
 const row=await(await app.request('/api/llm/providers',json({name:'Vision',models:['text','vision'],api_key:'secret',model_capabilities:{text:{imageInput:false},vision:{imageInput:true}}}))).json()
 expect(row.modelCapabilities).toEqual({text:{imageInput:false},vision:{imageInput:true}})
 const updated=await(await app.request(`/api/llm/providers/${row.id}`,json({model_capabilities:{vision:{imageInput:false}}},'PATCH'))).json()
 expect(updated.modelCapabilities.vision.imageInput).toBe(false)
 expect(updated.apiKey).toBeUndefined()
})
