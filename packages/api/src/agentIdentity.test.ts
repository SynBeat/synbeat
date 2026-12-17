import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import {
  agentMemoryVersions,
  agents,
  closeDatabase,
  getDatabase,
  initDatabase,
  users,
} from '@synbeat/core'
import { HubDatabaseAdapter } from './db/adapter.js'
import { createAgentRoutes } from './routes/agents.js'
import { createAgentIdentityRoutes } from './routes/agentIdentity.js'

function json(method: string, body: unknown): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
}

function appFor() {
  const app = new Hono()
  const adapter = new HubDatabaseAdapter(getDatabase())
  app.use('*', async (c, next) => {
    c.set('user', {
      id: 1, publicId: 'pub-alice', username: 'alice', role: 'user',
      __jwtPayload: { org_id: 'org-a' }, __membership: { organizationId: 'org-a', role: 'owner' },
    } as any)
    await next()
  })
  app.route('/api/agents', createAgentRoutes(adapter as any))
  app.route('/api/agents', createAgentIdentityRoutes(adapter as any))
  return app
}

beforeEach(async () => {
  await initDatabase(':memory:')
  const now = new Date().toISOString()
  getDatabase().insert(users).values({ id: 1, publicId: 'pub-alice', username: 'alice', role: 'user', status: 'active', passwordHash: 'x', createdAt: now }).run()
  getDatabase().insert(agents).values({ id: 'agent-a', organizationId: 'org-a', name: 'A', harnessKind: 'pi', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
})

afterEach(() => closeDatabase())

describe('Agent professional memory', () => {
  it('does not expose the retired Home or Routine endpoints',async()=>{
    const app=appFor()
    for(const path of ['home','routines'])expect((await app.request('/api/agents/agent-a/'+path)).status).toBe(404)
    expect((await app.request('/api/agents/agent-a/home/sleep',json('POST',{}))).status).toBe(404)
  })
  it('keeps immutable memory versions and restores by creating a new version', async () => {
    const app = appFor()
    await app.request('/api/agents/agent-a/memory', json('PUT', { content: 'first', expected_version: 0, change_summary: 'seed' }))
    await app.request('/api/agents/agent-a/memory', json('PUT', { content: 'second', expected_version: 1, change_summary: 'refine' }))
    const restored = await (await app.request('/api/agents/agent-a/memory/restore/1', json('POST', {}))).json() as any
    expect(restored).toMatchObject({ content: 'first', version: 3 })
    const versions = getDatabase().select().from(agentMemoryVersions).where(eq(agentMemoryVersions.agentId, 'agent-a')).all()
    expect(versions.map((row) => row.version)).toEqual([1, 2, 3])
    expect(versions[2]!.changeSummary).toBe('Restored from version 1')
  })
})
