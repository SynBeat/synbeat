import { officialAvatars } from '../assets/officialAvatars.js'
import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { createAgentRoutes } from './agents.js'

function agentDb() {
  const rows = [
    { id: 'alice-agent', name: 'Alice', createdBy: 'alice', harnessKind: 'pi', harnessConfigJson: '{}', capabilitiesJson: '[]' },
    { id: 'bob-agent', name: 'Bob', createdBy: 'bob', harnessKind: 'pi', harnessConfigJson: '{}', capabilitiesJson: '[]' },
    { id: 'legacy-agent', name: 'Legacy', createdBy: null, harnessKind: 'pi', harnessConfigJson: '{}', capabilitiesJson: '[]' },
  ]
  const db = {
    rows,
    forOrganization: () => db,
    listAgents: () => rows,
    getAgent: (id: string) => rows.find((row) => row.id === id) || null,
    getLlmProvider: (id: string) => id === 'bob-provider' ? { id, userId: 2 } : null,
    createAgent: (row: any) => { rows.push(row); return row },
    updateAgent: (id: string, patch: Record<string, unknown>) => {
      const row = rows.find((item) => item.id === id)
      if (!row) return null
      Object.assign(row, patch)
      return row
    },
    deleteAgent: (id: string) => {
      const index = rows.findIndex((row) => row.id === id)
      if (index < 0) return false
      rows.splice(index, 1)
      return true
    },
  }
  return db
}

function appFor(db: ReturnType<typeof agentDb>, id: number, username: string, role: 'owner' | 'admin' | 'member' = 'member') {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('user', { id, username, role: 'user', __jwtPayload: { org_id: 'org-a' }, __membership: { organizationId: 'org-a', role } } as any)
    await next()
  })
  app.route('/api/agents', createAgentRoutes(db as any, () => 'test-project'))
  return app
}

describe('agent privacy', () => {
  it('omits large prompts from summaries without changing editable details or permission defaults', async () => {
    const db = agentDb()
    db.rows[0].harnessConfigJson = JSON.stringify({ systemPrompt: 'instructions'.repeat(10000), permissionMode: 'explore', custom: 'preserve me' })
    Object.assign(db.rows[0], { avatarDataUrl: officialAvatars.assistant })
    const app = appFor(db, 1, 'alice')
    const summary = await (await app.request('/api/agents?view=summary')).json() as any
    expect(summary.items).toHaveLength(1)
    expect(summary.items[0].summary).toBe(true)
    expect(summary.items[0].avatarAsset).toBe('assistant')
    expect(summary.items[0].avatarDataUrl).toBeNull()
    expect(JSON.parse(summary.items[0].harnessConfigJson)).toEqual({ permissionMode: 'explore' })
    expect(JSON.stringify(summary).length).toBeLessThan(1000)
    const full = await (await app.request('/api/agents/alice-agent')).json() as any
    expect(full.harnessConfigJson).toBe(db.rows[0].harnessConfigJson)
    expect(full.avatarDataUrl).toBe(officialAvatars.assistant)
  })

  it.each(['opencode', 'hermes'])('creates a registered %s member and rejects unknown harnesses', async (kind) => {
    const app = appFor(agentDb(), 1, 'alice')
    const headers = { 'Content-Type': 'application/json' }
    const created = await app.request('/api/agents', { method: 'POST', headers, body: JSON.stringify({ name: `${kind} member`, harness_kind: kind }) })
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({ harnessKind: kind, createdBy: 'alice' })
    const unknown = await app.request('/api/agents', { method: 'POST', headers, body: JSON.stringify({ name: 'Unknown', harness_kind: 'unknown' }) })
    expect(unknown.status).toBe(400)
    const invalidUpdate = await app.request('/api/agents/alice-agent', { method: 'PATCH', headers, body: JSON.stringify({ harness_kind: 'unknown' }) })
    expect(invalidUpdate.status).toBe(400)
  })

  it('stores a safe custom avatar and rejects active image formats', async () => {
    const alice = appFor(agentDb(), 1, 'alice')
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XZZkAAAAASUVORK5CYII='
    const headers = { 'Content-Type': 'application/json' }
    const created = await alice.request('/api/agents', { method: 'POST', headers, body: JSON.stringify({ name: 'New Agent', avatar_data_url: png }) })
    expect(created.status).toBe(201)
    expect((await created.json() as any).avatarDataUrl).toBe(png)
    const unsafe = await alice.request('/api/agents/alice-agent', { method: 'PATCH', headers, body: JSON.stringify({ avatar_data_url: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }) })
    expect(unsafe.status).toBe(422)
    const cleared = await alice.request('/api/agents/alice-agent', { method: 'PATCH', headers, body: JSON.stringify({ avatar_data_url: null }) })
    expect(cleared.status).toBe(200)
  })

  it('lists only the current user agents and hides foreign identifiers on CRUD routes', async () => {
    const db = agentDb()
    const alice = appFor(db, 1, 'alice')
    const owner = appFor(db, 2, 'owner', 'owner')

    const aliceList = await (await alice.request('/api/agents')).json() as any
    expect(aliceList.items.map((row: any) => row.id)).toEqual(['alice-agent'])
    expect((await alice.request('/api/agents/bob-agent')).status).toBe(404)
    expect((await alice.request('/api/agents/bob-agent', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Nope' }) })).status).toBe(404)
    expect((await alice.request('/api/agents/bob-agent', { method: 'DELETE' })).status).toBe(404)
    expect((await alice.request('/api/agents', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Bypass', llm_provider: 'bob-provider' }) })).status).toBe(403)
    expect((await alice.request('/api/agents/alice-agent', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ llm_provider: 'bob-provider' }) })).status).toBe(403)

    // Organization ownership does not pierce private agents, but it can recover legacy ownerless rows.
    expect((await owner.request('/api/agents/alice-agent')).status).toBe(404)
    const ownerList = await (await owner.request('/api/agents')).json() as any
    expect(ownerList.items.map((row: any) => row.id)).toEqual(['legacy-agent'])
    expect((await owner.request('/api/agents/legacy-agent')).status).toBe(200)
  })

  it('clears the llm binding when PATCH sends empty strings', async () => {
    const db = agentDb()
    const bound = db.getAgent('alice-agent') as any
    bound.llmProvider = 'bob-provider'
    bound.llmModel = 'deepseek-chat'
    const alice = appFor(db, 1, 'alice')

    const res = await alice.request('/api/agents/alice-agent', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ llm_provider: '', llm_model: '' }) })
    expect(res.status).toBe(200)
    const row = await res.json() as any
    expect(row.llmProvider).toBe('')
    expect(row.llmModel).toBe('')
  })

  it('rejects duplicate agent names within the organization on create and rename', async () => {
    const db = agentDb()
    const alice = appFor(db, 1, 'alice')

    const created = await alice.request('/api/agents', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Bob' }) })
    expect(created.status).toBe(422)
    expect(((await created.json()) as any).detail).toContain('不能重复')

    const renamed = await alice.request('/api/agents/alice-agent', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Bob' }) })
    expect(renamed.status).toBe(422)

    // Renaming to its own current name (with padding) stays valid and trims.
    const keep = await alice.request('/api/agents/alice-agent', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: ' Alice ' }) })
    expect(keep.status).toBe(200)
    expect(((await keep.json()) as any).name).toBe('Alice')

    expect((await alice.request('/api/agents', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '' }) })).status).toBe(400)
  })
})
