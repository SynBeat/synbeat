import { randomUUID } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { and, desc, eq, max } from 'drizzle-orm'
import {
  agentMemories,
  agentMemoryVersions,
  getDatabase,
  recordEvent,
} from '@synbeat/core'
import { organizationIdForUser, requireUser } from '../middleware/auth.js'
import { canUseAgent } from './agents.js'

function scopedAgent(c: Context, db: any) {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const scopedDb = db.forOrganization?.(organizationId) || db
  const agent = scopedDb.getAgent(c.req.param('id'))
  return { user, organizationId, scopedDb, agent: agent && canUseAgent(agent, user) ? agent : null }
}

export function createAgentIdentityRoutes(db: any): Hono {
  const router = new Hono()

  router.get('/:id/memory/versions', (c) => {
    const { organizationId, agent } = scopedAgent(c, db)
    if (!agent) return c.json({ detail: 'Agent not found' }, 404)
    const rows = getDatabase().select().from(agentMemoryVersions).where(and(
      eq(agentMemoryVersions.organizationId, organizationId), eq(agentMemoryVersions.agentId, agent.id),
    )).orderBy(desc(agentMemoryVersions.version)).limit(100).all()
    return c.json({ items: rows.map((row) => ({
      id: row.id, version: row.version, content: row.content, change_summary: row.changeSummary,
      created_by: row.createdBy, created_at: row.createdAt,
    })) })
  })

  router.post('/:id/memory/restore/:version', (c) => {
    const { user, organizationId, scopedDb, agent } = scopedAgent(c, db)
    if (!agent) return c.json({ detail: 'Agent not found' }, 404)
    const sourceVersion = Number(c.req.param('version'))
    const source = getDatabase().select().from(agentMemoryVersions).where(and(
      eq(agentMemoryVersions.organizationId, organizationId), eq(agentMemoryVersions.agentId, agent.id), eq(agentMemoryVersions.version, sourceVersion),
    )).get()
    if (!source) return c.json({ detail: 'Memory version not found' }, 404)
    const current = getDatabase().select().from(agentMemories).where(and(
      eq(agentMemories.organizationId, organizationId), eq(agentMemories.agentId, agent.id),
    )).get()
    const now = new Date().toISOString()
    const version = Number(current?.version || 0) + 1
    getDatabase().transaction((tx) => {
      if (current) tx.update(agentMemories).set({ content: source.content, version, updatedBy: user.username, updatedAt: now }).where(and(
        eq(agentMemories.organizationId, organizationId), eq(agentMemories.agentId, agent.id), eq(agentMemories.version, current.version),
      )).run()
      else tx.insert(agentMemories).values({ organizationId, agentId: agent.id, content: source.content, version, updatedBy: user.username, updatedAt: now }).run()
      tx.insert(agentMemoryVersions).values({
        id: randomUUID(), organizationId, agentId: agent.id, version, content: source.content,
        changeSummary: `Restored from version ${source.version}`, createdBy: user.username, createdAt: now,
      }).run()
    })
    recordEvent(scopedDb, user.username, '', 'agent.memory.restored', 'agent', agent.id, { source_version: source.version, version })
    return c.json({ agentId: agent.id, organizationId, content: source.content, version, updatedBy: user.username, updatedAt: now })
  })

  return router
}
