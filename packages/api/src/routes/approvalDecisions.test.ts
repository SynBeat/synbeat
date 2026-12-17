import { agents, approvalRequests, closeDatabase, events, getDatabase, HttpError, initDatabase, memberships, sessions, teamRoomAgentJobs, teamRoomMembers, teamRooms, users, workspaces } from '@synbeat/core'
import { getApprovalService, setApprovalService } from '@synbeat/harness'
import type { ApprovalService } from '@synbeat/types'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { PersistentApprovalService } from '../services/persistentApprovalService.js'
import roomRouter from './rooms.js'
import { createSessionRoutes } from './sessions.js'

describe.each(['private', 'group'] as const)('%s approval decisions', scope => {
  let previous: ApprovalService
  let service: PersistentApprovalService
  beforeEach(() => {
    closeDatabase(); const db = initDatabase(':memory:')
    const now = new Date().toISOString()
    previous = getApprovalService(); service = new PersistentApprovalService(); setApprovalService(service)
    db.insert(users).values([{ id: 1, publicId: 'user-alice', username: 'alice', passwordHash: 'x' }, { id: 2, publicId: 'user-bob', username: 'bob', passwordHash: 'x' }]).run()
    db.insert(memberships).values([{ id: 'm1', organizationId: 'org', userId: 1 }, { id: 'm2', organizationId: 'org', userId: 2 }]).run()
    db.insert(workspaces).values({ id: 'workspace', organizationId: 'org', slug: 'workspace', name: 'Workspace', visibility: 'organization', createdBy: 'alice' }).run()
    db.insert(agents).values({ id: 'agent', organizationId: 'org', name: 'Agent', harnessKind: 'pi', createdBy: 'alice' }).run()
    db.insert(sessions).values({ id: 'session', organizationId: 'org', agentId: 'agent', userId: 1, scope, workspaceId: scope === 'group' ? 'workspace' : null, roomId: scope === 'group' ? 'room' : null }).run()
    if (scope === 'group') {
      db.insert(teamRooms).values({ id: 'room', organizationId: 'org', workspaceId: 'workspace', name: 'Room', createdByUserId: 1, createdBy: 'alice' }).run()
      db.insert(teamRoomMembers).values({ id: 'owner', organizationId: 'org', roomId: 'room', subjectType: 'user', subjectId: '1', role: 'owner', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }).run()
      db.insert(teamRoomAgentJobs).values({ id: 'job', organizationId: 'org', roomId: 'room', messageId: 'message', agentId: 'agent', requestedByUserId: 1, status: 'running', sessionId: 'session', createdAt: now }).run()
    }
  })
  afterEach(() => { vi.restoreAllMocks(); setApprovalService(previous); closeDatabase() })

  function app(userId = 1) {
    const app = new Hono()
    app.onError((error, c) => c.json({ detail: error.message }, error instanceof HttpError ? error.statusCode as 409 : 500))
    app.use('*', async (c, next) => {
      c.set('user', { id: userId, username: userId === 1 ? 'alice' : 'bob', role: 'user', __jwtPayload: { org_id: 'org' }, __membership: { organizationId: 'org', role: 'member' } } as any)
      await next()
    })
    app.route('/api/agents', createSessionRoutes(new HubDatabaseAdapter(getDatabase())))
    app.route('/api/hub/rooms', roomRouter)
    return app
  }
  const create = () => service.createRequest({ sessionId: 'session', toolName: 'network_connection', toolInput: { target: 'public.example:443' }, severity: 'high', summary: 'Connect', timeoutMs: 300_000 })
  const path = (id: string) => scope === 'private' ? `/api/agents/agent/sessions/session/approvals/${id}` : `/api/hub/rooms/room/approvals/${id}`
  const post = (id: string, decision = 'approved', userId = 1) => app(userId).request(path(id), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision, reason: 'Review', decided_by: 'spoofed-user', user_id: 2 }) })
  const row = (id: string) => getDatabase().select().from(approvalRequests).where(eq(approvalRequests.id, id)).get()!
  const audit = () => getDatabase().select().from(events).where(eq(events.action, 'runtime.tool_approval_decided')).all()

  it.each(['approved', 'rejected'])('records the authenticated actor for %s, ignoring a body-supplied actor', async decision => {
    const request = await create()
    expect((await post(request.id, decision)).status).toBe(200)
    expect(row(request.id)).toMatchObject({ status: decision, decidedBy: '1', decidedAt: expect.any(Number) })
    expect(audit()).toHaveLength(1)
    expect(audit()[0]).toMatchObject({ actorUser: 'alice' })
    expect(JSON.parse(audit()[0]!.payloadJson!)).toMatchObject({ approval_id: request.id, decision, decided_by: '1' })
  })

  it('returns a conflict instead of success or an audit decision when the request disappears after listing', async () => {
    const request = await create(), list = service.getPendingRequests.bind(service)
    vi.spyOn(service, 'getPendingRequests').mockImplementationOnce(async sessionId => {
      const snapshot = await list(sessionId)
      await service.cancelRequest(request.id, 'Client disconnected')
      return snapshot
    })
    const response = await post(request.id)
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ detail: expect.stringContaining('本次点击未生效') })
    expect(row(request.id)).toMatchObject({ status: 'cancelled', decidedBy: null })
    expect(audit()).toEqual([])
  })

  it('rejects an already expired click and does not remove or authorize a new operation', async () => {
    const expired = await create(), current = await create()
    getDatabase().update(approvalRequests).set({ expiresAt: Date.now() - 1 }).where(eq(approvalRequests.id, expired.id)).run()
    const response = await post(expired.id)
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ detail: expect.stringContaining('本次点击未生效') })
    expect(row(expired.id)).toMatchObject({ status: 'timed_out', decidedBy: null })
    expect(row(current.id)).toMatchObject({ status: 'pending', decidedBy: null })
    expect(audit()).toEqual([])
  })

  it('prevents another private user or room outsider from becoming the approver', async () => {
    const request = await create()
    expect((await post(request.id, 'approved', 2)).status).toBe(403)
    expect(row(request.id)).toMatchObject({ status: 'pending', decidedBy: null })
    expect(audit()).toEqual([])
  })

  it('allows only one of two competing decisions to win and create an audit event', async () => {
    const request = await create()
    const responses = await Promise.all([post(request.id, 'approved'), post(request.id, 'rejected')])
    expect(responses.filter(response => response.status === 200)).toHaveLength(1)
    expect(responses.filter(response => [404, 409].includes(response.status))).toHaveLength(1)
    expect(audit()).toHaveLength(1)
    expect(JSON.parse(audit()[0]!.payloadJson!).decision).toBe(row(request.id).status)
    expect(row(request.id).decidedBy).toBe('1')
  })
})
