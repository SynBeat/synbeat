import { Hono } from 'hono'
import { agents, getDatabase, HttpError, newId, nowIso, sessions, workAssistantDelegations, workItemAgentMembers } from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { authorizeWorkspace, organizationIdForUser, requireRunPermission, requireUser } from '../middleware/auth.js'
import { WorkItemService } from '../services/workItemService.js'
import { ChangeSetService } from '../services/changeSetService.js'
import { changeSetJson, requireChangeSetReviewPermission } from './changeSets.js'
import { wsHub } from '../ws/hub.js'
import { notifyChangeSetEvent } from '../notifications.js'
import { canUseAgent } from './agents.js'
import { WorkAssistantService } from '../services/workAssistantService.js'
import { privateConversationKind } from '@synbeat/types'

const router = new Hono()

function workItemService(): WorkItemService {
  return new WorkItemService()
}

router.post('/:id/assistant-delegations', async c => {
  const body = await c.req.json().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(422, '请选择私人助理和来源工作。')
  const result = await new WorkAssistantService().create(requireUser(c), c.req.param('id'), body)
  const row = result.delegation.session_id ? getDatabase().select().from(sessions).where(eq(sessions.id, result.delegation.session_id)).get() : null
  return c.json({ ...result, session: row ? { id: row.id, agent_id: row.agentId, title: row.title, workspace_id: row.workspaceId, room_id: null, work_item_id: null, task_id: null, scope: 'private', created_at: row.createdAt, closed_at: row.closedAt, execution_kind: privateConversationKind(row.runtimeSessionJson), shared: true, storage: 'hub', work_delegation: result.delegation } : null }, result.created ? 201 : 200)
})
router.get('/:id/assistant-delegations', c => {
  const user = requireUser(c), service = new WorkAssistantService()
  const rows = getDatabase().select().from(workAssistantDelegations).where(and(eq(workAssistantDelegations.organizationId, organizationIdForUser(user)), eq(workAssistantDelegations.workItemId, c.req.param('id')), eq(workAssistantDelegations.ownerUserId, user.id))).all()
  return c.json({ items: rows.filter(row => { try { service.source(user, row.workItemId, row.taskId, row.roomId, false); return true } catch { return false } }).map(row => service.view(row)) })
})
router.get('/:id/assistant-delegations/:delegationId', c => {
  const user = requireUser(c), service = new WorkAssistantService(), row = service.owned(user, c.req.param('delegationId'))
  if (row.workItemId !== c.req.param('id')) throw new HttpError(404, '私人助理记录不存在。')
  service.source(user, row.workItemId, row.taskId, row.roomId, false)
  return c.json(service.view(row))
})
router.get('/:id/assistant-delegations/:delegationId/active', c => {
  const user = requireUser(c), service = new WorkAssistantService(), row = service.owned(user, c.req.param('delegationId'))
  if (row.workItemId !== c.req.param('id')) throw new HttpError(404, '私人助理记录不存在。')
  service.assertActive(user, row)
  return c.json({ active: true })
})
router.get('/:id/assistant-delegations/:delegationId/files/:index', async c => {
  const user = requireUser(c), service = new WorkAssistantService(), row = service.owned(user, c.req.param('delegationId'))
  if (row.workItemId !== c.req.param('id')) throw new HttpError(404, '私人助理记录不存在。')
  const bytes = await service.file(user, row.id, Number(c.req.param('index')))
  return new Response(new Uint8Array(bytes), { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' } })
})

router.get('/', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const workspaceId = String(c.req.query('workspace_id') || '').trim()
  const mine = c.req.query('mine') !== 'false'
  const items = workItemService().list({
    organizationId,
    workspaceId: workspaceId || undefined,
    userId: user.id,
    username: user.username,
    include: (item) => {
      if (item.state === 'open') return false
      const authorization = authorizeWorkspace(user, item.workspaceId)
      if (!authorization) return false
      if (!mine || authorization.permission === 'manage' || item.creator === user.username) return true
      try { requireRunPermission(user, item.processRunId); return true } catch { return false }
    },
  })
  return c.json({ items })
})

router.get('/:id/agents', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const item = workItemService().find(organizationId, c.req.param('id'))
  if (!item) throw new HttpError(404, 'Work Item not found.')
  requireRunPermission(user, item.processRunId)
  const db = getDatabase()
  const memberships = db.select().from(workItemAgentMembers).where(and(
    eq(workItemAgentMembers.organizationId, organizationId),
    eq(workItemAgentMembers.workItemId, item.id),
    eq(workItemAgentMembers.status, 'active'),
  )).all()
  return c.json({ items: memberships.flatMap((membership) => {
    const agent = db.select().from(agents).where(and(
      eq(agents.organizationId, organizationId),
      eq(agents.id, membership.agentId),
    )).get()
    return agent ? [{
      id: membership.id,
      work_item_id: membership.workItemId,
      agent_id: membership.agentId,
      status: membership.status,
      added_by: membership.addedBy,
      joined_at: membership.joinedAt,
      agent,
    }] : []
  }) })
})

router.post('/:id/agents', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const item = workItemService().find(organizationId, c.req.param('id'))
  if (!item) throw new HttpError(404, 'Work Item not found.')
  requireRunPermission(user, item.processRunId, 'manage')
  const body = await c.req.json<{ agent_id?: string }>().catch(() => ({} as { agent_id?: string }))
  const agentId = String(body.agent_id || '').trim()
  if (!agentId) throw new HttpError(422, 'agent_id 不能为空')
  const db = getDatabase()
  const agent = db.select().from(agents).where(and(eq(agents.organizationId, organizationId), eq(agents.id, agentId))).get()
  if (!agent || !canUseAgent(agent, user)) throw new HttpError(404, 'Agent not found')
  const now = nowIso()
  const existing = db.select().from(workItemAgentMembers).where(and(
    eq(workItemAgentMembers.organizationId, organizationId),
    eq(workItemAgentMembers.workItemId, item.id),
    eq(workItemAgentMembers.agentId, agentId),
  )).get()
  if (existing) {
    db.update(workItemAgentMembers).set({ status: 'active', addedByUserId: user.id, addedBy: user.username, joinedAt: now, updatedAt: now }).where(eq(workItemAgentMembers.id, existing.id)).run()
  } else {
    db.insert(workItemAgentMembers).values({ id: newId(), organizationId, workItemId: item.id, runId: item.processRunId, workspaceId: item.workspaceId, agentId, status: 'active', addedByUserId: user.id, addedBy: user.username, joinedAt: now, updatedAt: now }).run()
  }
  return c.json({ work_item_id: item.id, agent_id: agentId, status: 'active', added_by: user.username, joined_at: now, agent }, existing ? 200 : 201)
})

router.delete('/:id/agents/:agentId', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const item = workItemService().find(organizationId, c.req.param('id'))
  if (!item) throw new HttpError(404, 'Work Item not found.')
  requireRunPermission(user, item.processRunId, 'manage')
  const membership = getDatabase().select().from(workItemAgentMembers).where(and(
    eq(workItemAgentMembers.organizationId, organizationId),
    eq(workItemAgentMembers.workItemId, item.id),
    eq(workItemAgentMembers.agentId, c.req.param('agentId')),
    eq(workItemAgentMembers.status, 'active'),
  )).get()
  if (!membership) throw new HttpError(404, '群聊中没有这个智能体')
  getDatabase().update(workItemAgentMembers).set({ status: 'removed', updatedAt: nowIso() }).where(eq(workItemAgentMembers.id, membership.id)).run()
  return c.json({ ok: true })
})

router.get('/:id', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const item = workItemService().find(organizationId, c.req.param('id'))
  if (!item) throw new HttpError(404, 'Work Item not found.')
  requireRunPermission(user, item.processRunId)
  return c.json(workItemService().getProjection(organizationId, item.id, user.username))
})

router.post('/:id/cancel', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const item = workItemService().find(organizationId, c.req.param('id'))
  if (!item) throw new HttpError(404, 'Work Item not found.')
  requireRunPermission(user, item.processRunId, 'manage')
  return c.json(await workItemService().cancel({ organizationId, itemId: item.id, actorUser: user.username }))
})

// ---------------------------------------------------------------------------
// Change sets — reviewable snapshots of complete Agent Working Copy diffs
// ---------------------------------------------------------------------------

router.get('/:id/change-sets', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const item = workItemService().find(organizationId, c.req.param('id'))
  if (!item) throw new HttpError(404, 'Work Item not found.')
  requireRunPermission(user, item.processRunId)
  const rows = new ChangeSetService().listForWorkItem(organizationId, item.id)
  return c.json({ items: rows.map((row) => changeSetJson(organizationId, row)) })
})

/** Re-collect the agents' complete Working Copy diffs into pending change sets. A
 * fresh collect per agent supersedes that agent's previous pending set. */
router.post('/:id/change-sets/collect', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const item = workItemService().find(organizationId, c.req.param('id'))
  if (!item) throw new HttpError(404, 'Work Item not found.')
  requireChangeSetReviewPermission(user, item.workspaceId, item)
  const body = await c.req.json<{ agent_id?: string; summary?: string }>().catch((): { agent_id?: string; summary?: string } => ({}))

  const service = new ChangeSetService()
  const members = getDatabase().select({ agentId: workItemAgentMembers.agentId }).from(workItemAgentMembers).where(and(
    eq(workItemAgentMembers.organizationId, organizationId),
    eq(workItemAgentMembers.workItemId, item.id),
    eq(workItemAgentMembers.status, 'active'),
  )).all()
  const agentIds = body.agent_id
    ? [String(body.agent_id)]
    : members.map((member) => member.agentId)
  if (agentIds.length === 0) return c.json({ collected: false, reason: '该工作还没有参与的智能体' }, 200)

  const collected: string[] = []
  for (const agentId of agentIds) {
    const created = await service.collect({
      organizationId,
      workspaceId: item.workspaceId,
      workItemId: item.id,
      agentId,
      summary: body.summary ? String(body.summary) : undefined,
      actorUser: user.username,
      trigger: 'manual',
    })
    if (created) {
      collected.push(created.id)
      await wsHub.broadcastGlobal(organizationId, {
        type: 'change_set.collected',
        change_set_id: created.id,
        work_item_id: created.workItemId,
        run_id: item.processRunId,
        workspace_id: created.workspaceId,
        status: created.status,
      })
      notifyChangeSetEvent(created, organizationId, 'pending')
    }
  }
  if (collected.length === 0) return c.json({ collected: false, reason: '工作区没有变化' }, 200)
  return c.json({ collected: true, change_set_ids: collected }, 201)
})

export default router
