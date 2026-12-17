import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agents, closeDatabase, eventOutbox, events, getDatabase, initDatabase, memberships, pipelineRuns, workItemAgentMembers, workItems, workspaces } from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import workItemRouter from './workItems.js'

const now = '2026-08-30T00:00:00.000Z'

describe('Work Item lifecycle', () => {
  beforeEach(async () => {
    await initDatabase(':memory:')
    const db = getDatabase()
    db.insert(memberships).values({ id: 'membership-owner', organizationId: 'org-a', userId: 1, role: 'owner', status: 'active', createdAt: now }).run()
    db.insert(workspaces).values({ id: 'ws-a', organizationId: 'org-a', slug: 'a', name: 'A', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(pipelineRuns).values({ id: 'run-a', organizationId: 'org-a', workspaceId: 'ws-a', defId: 'def-a', defVersion: 1, name: 'Run A', creator: 'alice', status: 'running', snapshotJson: '{}', runVersion: 1, variablesJson: '{}', archivedAt: null, deletedAt: null, createdAt: now, updatedAt: now }).run()
    db.insert(workItems).values({ id: 'work-a', organizationId: 'org-a', workspaceId: 'ws-a', processRunId: 'run-a', source: 'process', title: 'Work A', description: '', state: 'active', creatorUserId: 1, creator: 'alice', archivedAt: null, createdAt: now, updatedAt: now }).run()
  })
  afterEach(() => closeDatabase())

  it('excludes unstarted draft work items from the inbox list', async () => {
    const db = getDatabase()
    db.insert(pipelineRuns).values({ id: 'run-b', organizationId: 'org-a', workspaceId: 'ws-a', defId: 'def-a', defVersion: 1, name: 'Run B', creator: 'alice', status: 'open', snapshotJson: '{}', runVersion: 1, variablesJson: '{}', archivedAt: null, deletedAt: null, createdAt: now, updatedAt: now }).run()
    db.insert(workItems).values({ id: 'work-b', organizationId: 'org-a', workspaceId: 'ws-a', processRunId: 'run-b', source: 'process', title: 'Draft B', description: '', state: 'open', creatorUserId: 1, creator: 'alice', archivedAt: null, createdAt: now, updatedAt: now }).run()
    const app = new Hono()
    app.use('*', async (c, next) => {
      c.set('user', { id: 1, publicId: 'user-alice', username: 'alice', role: 'user', __jwtPayload: { org_id: 'org-a' }, __membership: { organizationId: 'org-a', role: 'owner' } } as any)
      await next()
    })
    app.route('/api/hub/work-items', workItemRouter)
    const response = await app.request('/api/hub/work-items')
    expect(response.status).toBe(200)
    const items = (await response.json()).items as Array<{ id: string; state: string }>
    expect(items.some((item) => item.id === 'work-a')).toBe(true)
    expect(items.some((item) => item.id === 'work-b')).toBe(false)
  })

  it('cancels the aggregate and writes audit/outbox atomically', async () => {
    const app = new Hono()
    app.use('*', async (c, next) => {
      c.set('user', { id: 1, publicId: 'user-alice', username: 'alice', role: 'user', __jwtPayload: { org_id: 'org-a' }, __membership: { organizationId: 'org-a', role: 'owner' } } as any)
      await next()
    })
    app.route('/api/hub/work-items', workItemRouter)
    const response = await app.request('/api/hub/work-items/work-a/cancel', { method: 'POST' })
    expect(response.status).toBe(200)
    const db = getDatabase()
    expect(db.select().from(workItems).where(eq(workItems.id, 'work-a')).get()?.state).toBe('cancelled')
    expect(db.select().from(pipelineRuns).where(eq(pipelineRuns.id, 'run-a')).get()?.status).toBe('cancelled')
    expect(db.select().from(events).where(and(eq(events.organizationId, 'org-a'), eq(events.objectId, 'work-a'))).get()?.action).toBe('work_item.cancelled')
    expect(db.select().from(eventOutbox).where(and(eq(eventOutbox.organizationId, 'org-a'), eq(eventOutbox.objectId, 'work-a'))).get()?.action).toBe('work_item.cancelled')
  })

  it('persists Team room Agent membership and allows removal', async () => {
    const db = getDatabase()
    db.insert(agents).values({ id: 'agent-aero', organizationId: 'org-a', name: 'aero', harnessKind: 'pi', harnessConfigJson: '{}', llmProvider: null, llmModel: '', capabilitiesJson: '[]', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    const app = new Hono()
    app.use('*', async (c, next) => {
      c.set('user', { id: 1, publicId: 'user-alice', username: 'alice', role: 'user', __jwtPayload: { org_id: 'org-a' }, __membership: { organizationId: 'org-a', role: 'owner' } } as any)
      await next()
    })
    app.route('/api/hub/work-items', workItemRouter)
    const add = await app.request('/api/hub/work-items/work-a/agents', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agent_id: 'agent-aero' }) })
    expect(add.status).toBe(201)
    expect(db.select().from(workItemAgentMembers).all()).toHaveLength(1)
    const list = await app.request('/api/hub/work-items/work-a/agents')
    expect((await list.json()).items[0].agent.name).toBe('aero')
    const remove = await app.request('/api/hub/work-items/work-a/agents/agent-aero', { method: 'DELETE' })
    expect(remove.status).toBe(200)
    expect(db.select().from(workItemAgentMembers).all()[0].status).toBe('removed')
  })
})
