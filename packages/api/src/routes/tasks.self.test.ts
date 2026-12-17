import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agents, closeDatabase, getDatabase, HttpError, initDatabase, memberships, notifications, pipelineRuns, tasks as taskRows, users, workspaceMembers, workspaces } from '@synbeat/core'
import { Hono } from 'hono'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import taskRouter from './tasks.js'

const now = '2026-09-19T00:00:00.000Z'

function appFor(userId: number, username: string) {
  const app = new Hono()
  app.onError((error, c) => c.json({ detail: error.message }, error instanceof HttpError ? error.statusCode as 404 : 500))
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, publicId: `user-${username}`, username, role: 'user', __jwtPayload: { org_id: 'org-a' }, __membership: { organizationId: 'org-a', role: 'member' } } as any)
    await next()
  })
  app.route('/api/hub/tasks', taskRouter)
  return app
}

describe('Self work assignment and web delivery', () => {
  let root = ''
  beforeEach(async () => {
    await initDatabase(':memory:')
    root = mkdtempSync(join(tmpdir(), 'synbeat-self-work-'))
    process.env.SYNBEAT_WORKSPACE_DIR = root
    const db = getDatabase()
    db.insert(users).values([
      { id: 1, publicId: 'user-alice', username: 'alice', role: 'user', status: 'active', passwordHash: 'x', createdAt: now },
      { id: 2, publicId: 'user-bob', username: 'bob', role: 'user', status: 'active', passwordHash: 'x', createdAt: now },
    ]).run()
    db.insert(memberships).values([
      { id: 'membership-alice', organizationId: 'org-a', userId: 1, role: 'member', status: 'active', createdAt: now },
      { id: 'membership-bob', organizationId: 'org-a', userId: 2, role: 'member', status: 'active', createdAt: now },
    ]).run()
    db.insert(workspaces).values({ id: 'ws-a', organizationId: 'org-a', slug: 'a', name: 'A', kind: 'project', visibility: 'organization', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(agents).values({ id: 'agent-aero', organizationId: 'org-a', name: 'aero', harnessKind: 'pi', harnessConfigJson: '{}', capabilitiesJson: '[]', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
  })
  afterEach(() => {
    closeDatabase()
    if (root) rmSync(root, { recursive: true, force: true })
    delete process.env.SYNBEAT_WORKSPACE_DIR
  })

  it('assigns self work to another member and notifies only them', async () => {
    const response = await appFor(1, 'alice').request('/api/hub/tasks/self', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspace_id: 'ws-a', title: '整理发布方案', description: '附上清单', actor_user: 'bob' }) })
    expect(response.status).toBe(201)
    expect(await response.json() as { to_user: string; status: string }).toMatchObject({ to_user: 'bob', status: 'running' })
    expect(getDatabase().select().from(taskRows).get()).toMatchObject({ toUser: 'bob', status: 'running' })
    expect(getDatabase().select().from(notifications).all()).toMatchObject([{ userId: 2, kind: 'task_assigned' }])
  })

  it('keeps assignment inside the Workspace boundary', async () => {
    const db = getDatabase()
    db.insert(workspaces).values({ id: 'ws-private', organizationId: 'org-a', slug: 'private', name: 'Private', kind: 'project', visibility: 'members', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(workspaceMembers).values({ id: 'wm-alice', organizationId: 'org-a', workspaceId: 'ws-private', userId: 1, role: 'owner', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    const app = appFor(1, 'alice')
    const post = (body: Record<string, string>) => app.request('/api/hub/tasks/self', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    expect((await post({ workspace_id: 'ws-a', title: 'A', actor_user: 'stranger' })).status).toBe(404)
    expect((await post({ workspace_id: 'ws-a', title: 'A', actor_user: 'bob', actor_agent: 'agent-aero' })).status).toBe(422)
    expect((await post({ workspace_id: 'ws-private', title: 'A', actor_user: 'bob' })).status).toBe(403)
    expect((await post({ workspace_id: 'ws-a', title: 'A', actor_agent: 'agent-aero' })).status).toBe(201)
  })

  it('hands self work to an Agent as a pending agent task the worker can claim', async () => {
    const response = await appFor(1, 'alice').request('/api/hub/tasks/self', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspace_id: 'ws-a', title: '生成周报', actor_agent: 'agent-aero' }) })
    expect(response.status).toBe(201)
    expect(getDatabase().select().from(taskRows).get()).toMatchObject({ toAgent: 'agent-aero', status: 'pending' })
    const run = getDatabase().select().from(pipelineRuns).get()!
    expect(JSON.parse(run.snapshotJson).stations[1]).toMatchObject({ type: 'agent_task', actor_agent: 'agent-aero' })
    expect(getDatabase().select().from(notifications).all()).toHaveLength(0)
  })

  it('delivers and closes self work from the web without a workstation', async () => {
    const app = appFor(1, 'alice')
    const created = await (await app.request('/api/hub/tasks/self', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspace_id: 'ws-a', title: '写测试文件' }) })).json() as { id: string }
    const form = new FormData()
    form.set('message', '已完成，见 outputs')
    const submitted = await app.request(`/api/hub/tasks/${created.id}/submit`, { method: 'POST', body: form })
    expect(submitted.status).toBe(201)
    expect(getDatabase().select().from(taskRows).get()).toMatchObject({ status: 'submitted' })
    // Only the assignee may deliver; a bystander is rejected even without a workstation.
    const bobForm = new FormData()
    bobForm.set('message', '我也能交吗')
    expect((await appFor(2, 'bob').request(`/api/hub/tasks/${created.id}/submit`, { method: 'POST', body: bobForm })).status).toBe(403)
    const acknowledged = await app.request(`/api/hub/tasks/${created.id}/acknowledge`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: '验收通过' }) })
    expect(acknowledged.status).toBe(200)
    expect(getDatabase().select().from(taskRows).get()).toMatchObject({ status: 'acknowledged' })
    expect(getDatabase().select().from(pipelineRuns).get()).toMatchObject({ status: 'done' })
  })
})
