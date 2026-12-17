import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { closeDatabase, getDatabase, HttpError, initDatabase, memberships, notifications, users } from '@synbeat/core'
import runtimeRouter from './runtime.js'
import directRouter from './direct.js'
import { notifyTaskAssignment } from '../notifications.js'

const now = '2026-11-19T00:00:00.000Z'
const inboxPath = '/api/hub/runtime/notifications'
function appFor(userId = 1, org = 'org-a') {
  const app = new Hono()
  app.onError((error, c) => c.json({ detail: error.message }, error instanceof HttpError ? error.statusCode as 404 : 500))
  app.use('*', async (c, next) => {
    if (userId) c.set('user', { id: userId, username: userId === 1 ? 'alice' : 'bob', role: 'user', __jwtPayload: { org_id: org }, __membership: { organizationId: org, role: 'member' } } as any)
    await next()
  })
  app.route('/api/hub/runtime', runtimeRouter)
  app.route('/api/hub/direct', directRouter)
  return app
}
const clear = (scope: unknown, app = appFor()) => app.request(inboxPath + '/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope }) })
const row = (id: string, readAt: string | null = null, userId = 1, organizationId = 'org-a') => ({ id, organizationId, userId, kind: 'task_assigned', title: id, body: 'Body', sourceType: 'task', sourceId: id, readAt, createdAt: now })

describe('notification clearing', () => {
  beforeEach(() => {
    initDatabase(':memory:')
    const db = getDatabase()
    db.insert(users).values([
      { id: 1, publicId: 'alice', username: 'alice', role: 'user', status: 'active', passwordHash: 'x', createdAt: now },
      { id: 2, publicId: 'bob', username: 'bob', role: 'user', status: 'active', passwordHash: 'x', createdAt: now },
    ]).run()
    db.insert(memberships).values([
      { id: 'alice-a', organizationId: 'org-a', userId: 1, role: 'member', status: 'active', createdAt: now },
      { id: 'bob-a', organizationId: 'org-a', userId: 2, role: 'member', status: 'active', createdAt: now },
      { id: 'alice-b', organizationId: 'org-b', userId: 1, role: 'member', status: 'active', createdAt: now },
    ]).run()
    db.insert(notifications).values([row('unread'), row('read', now), row('bob', null, 2), row('other-org', now, 1, 'org-b')]).run()
  })
  afterEach(closeDatabase)

  it('clears one notification persistently, updates unread counts and retains producer deduplication', async () => {
    const app = appFor()
    expect((await app.request(inboxPath + '/unread', { method: 'DELETE' })).status).toBe(200)
    expect((await app.request(inboxPath + '/unread', { method: 'DELETE' })).status).toBe(200)
    expect(await (await app.request(inboxPath)).json()).toMatchObject({ unread_count: 0, items: [{ id: 'read' }] })
    expect(await (await app.request(inboxPath + '?unread_only=true')).json()).toEqual({ items: [], unread_count: 0 })
    expect((await app.request(inboxPath + '/unread/read', { method: 'POST' })).status).toBe(404)
    notifyTaskAssignment({ id: 'unread', to_user: 'alice', message: 'Again' }, 'org-a')
    const saved = getDatabase().select().from(notifications).where(eq(notifications.sourceId, 'unread')).all()
    expect(saved).toHaveLength(1)
    expect(saved[0].dismissedAt).toBeTruthy()
    expect(saved[0].readAt).toBeNull()
  })

  it('clears all read history beyond the display limit while retaining unread and other owners', async () => {
    getDatabase().insert(notifications).values(Array.from({ length: 40 }, (_, index) => row(`old-${index}`, now))).run()
    const result = await (await clear('read')).json()
    expect(result.cleared_ids).toHaveLength(41)
    const remaining = await (await appFor().request(inboxPath)).json()
    expect(remaining.items.map((item: any) => item.id)).toEqual(['unread'])
    expect(remaining.unread_count).toBe(1)
    expect(await (await clear('read')).json()).toEqual({ cleared_ids: [] })
    expect(getDatabase().select().from(notifications).where(eq(notifications.id, 'bob')).get()?.dismissedAt).toBeNull()
    expect(getDatabase().select().from(notifications).where(eq(notifications.id, 'other-org')).get()?.dismissedAt).toBeNull()
  })

  it('clears only the current inbox and still delivers subsequently created notifications', async () => {
    expect((await (await clear('all')).json()).cleared_ids.sort()).toEqual(['read', 'unread'])
    expect(await (await appFor().request(inboxPath)).json()).toEqual({ items: [], unread_count: 0 })
    getDatabase().insert(notifications).values(row('new')).run()
    expect(await (await appFor().request(inboxPath)).json()).toMatchObject({ items: [{ id: 'new' }], unread_count: 1 })
    expect((await (await appFor(2).request(inboxPath)).json()).items.map((item: any) => item.id)).toEqual(['bob'])
    expect((await (await appFor(1, 'org-b').request(inboxPath)).json()).items.map((item: any) => item.id)).toEqual(['other-org'])
  })

  it('requires an authenticated active member and prevents cross-user or cross-organization clearing', async () => {
    for (const id of ['bob', 'other-org', 'missing']) expect((await appFor().request(inboxPath + '/' + id, { method: 'DELETE' })).status).toBe(404)
    expect((await clear('all', appFor(0))).status).toBe(401)
    getDatabase().update(memberships).set({ status: 'removed' }).where(eq(memberships.id, 'alice-a')).run()
    expect((await clear('all')).status).toBe(403)
    expect((await appFor().request(inboxPath + '/unread', { method: 'DELETE' })).status).toBe(403)
    expect(getDatabase().select().from(notifications).all().every(item => !item.dismissedAt)).toBe(true)
  })

  it('keeps unread conversation counts independent from clearing the bell', async () => {
    getDatabase().insert(notifications).values({ ...row('direct'), kind: 'direct_message', sourceType: 'direct', sourceId: 'bob' }).run()
    await clear('all')
    expect(await (await appFor().request('/api/hub/direct/unreads')).json()).toEqual({ items: [{ sender_user_id: 'bob', count: 1 }] })
    expect(await (await appFor().request(inboxPath)).json()).toEqual({ items: [], unread_count: 0 })
  })

  it('rejects missing or malformed bulk scope without clearing anything', async () => {
    for (const scope of [undefined, '', 'unread', {}, null]) expect((await clear(scope)).status).toBe(422)
    expect((await appFor().request(inboxPath + '/clear', { method: 'POST', body: '{' })).status).toBe(422)
    expect(getDatabase().select().from(notifications).all().every(item => !item.dismissedAt)).toBe(true)
  })
})
