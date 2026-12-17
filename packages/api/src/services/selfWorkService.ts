import { agents, createTask, getDatabase, getRawDatabase, HttpError, memberships, newId, nowIso, recordEvent, users } from '@synbeat/core'
import type { AuthUserRow } from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { requireWorkspacePermission } from '../middleware/auth.js'
import { canUseAgent } from '../routes/agents.js'
import { notifyTaskAssignment } from '../notifications.js'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { WorkItemService } from './workItemService.js'

/** Restore already-created human rework rounds that were left awaiting a workstation. */
export function recoverHumanSelfWorkRework() {
  return getRawDatabase().prepare(`
    UPDATE tasks AS task SET status='running', updated_at=?
    WHERE task.status='pending' AND task.round > 1
      AND COALESCE(task.to_agent, '')='' AND COALESCE(task.to_user, '')<>''
      AND EXISTS (
        SELECT 1 FROM work_items AS work JOIN pipeline_runs AS run
          ON run.id=work.process_run_id AND run.organization_id=work.organization_id
        WHERE work.process_run_id=task.run_id AND work.organization_id=task.organization_id
          AND work.source='self_created' AND work.archived_at IS NULL AND run.status='running'
      )
      AND EXISTS (
        SELECT 1 FROM task_transitions AS transition
        WHERE transition.organization_id=task.organization_id AND transition.run_id=task.run_id
          AND transition.to_task_id=task.id AND transition.kind='rework'
      )
  `).run(nowIso()).changes
}

export interface SelfWorkInput {
  organizationId: string
  workspaceId: string
  title: string
  description: string
  /** Requested assignee username; empty means the creating user. */
  actorUser?: string
  /** Requested assignee Agent id; empty means a human task. */
  actorAgent?: string
}

/**
 * Create the hidden start → task → end graph behind a "直接开始" work item.
 * Shared by the standalone task route and the room link route so that
 * creating-and-linking is one operation: permission failures must surface
 * before anything is written, never as an orphan work item the user cannot see.
 */
export function createSelfWork(input: SelfWorkInput, user: AuthUserRow) {
  const { organizationId, workspaceId } = input
  const title = String(input.title || '').trim().slice(0, 160)
  const description = String(input.description || '').trim().slice(0, 4000)
  const actorUser = String(input.actorUser || '').trim()
  const actorAgent = String(input.actorAgent || '').trim()
  if (!workspaceId || !title) throw new HttpError(422, 'workspace_id 和 title 不能为空')
  if (actorUser && actorAgent) throw new HttpError(422, '负责人只能是人或智能体之一')

  requireWorkspacePermission(user, workspaceId, 'participate')

  // "直接开始" defaults to the creator. Naming someone else must stay inside
  // the Workspace boundary, exactly like inviting them into the room.
  const db = getDatabase()
  let assigneeUsername = user.username
  let assigneeAgent = ''
  if (actorAgent) {
    const agent = db.select().from(agents).where(and(eq(agents.organizationId, organizationId), eq(agents.id, actorAgent))).get()
    if (!agent || !canUseAgent(agent, user)) throw new HttpError(404, '智能体不存在或不可用。')
    assigneeAgent = agent.id
  } else if (actorUser) {
    const person = db.select().from(users).where(and(eq(users.username, actorUser), eq(users.status, 'active'))).get()
    const membership = person ? db.select().from(memberships).where(and(eq(memberships.organizationId, organizationId), eq(memberships.userId, person.id), eq(memberships.status, 'active'))).get() : null
    if (!person || !membership) throw new HttpError(404, '负责人不是当前组织的有效成员。')
    requireWorkspacePermission({ ...person, __jwtPayload: { org_id: organizationId }, __membership: membership } as Parameters<typeof requireWorkspacePermission>[0], workspaceId, 'participate')
    assigneeUsername = person.username
  }

  const adapter = new HubDatabaseAdapter(db, organizationId)
  const graph = {
    stations: [
      { id: 'start', name: '开始', type: 'start' },
      assigneeAgent
        ? { id: 'self-work', name: title, type: 'agent_task', actor_agent: assigneeAgent, hint: description }
        : { id: 'self-work', name: title, type: 'human_task', actor_user: assigneeUsername, hint: description },
      { id: 'end', name: '结束', type: 'end' },
    ],
    edges: [{ from: 'start', to: 'self-work' }, { from: 'self-work', to: 'end' }],
  }
  const now = nowIso()
  const run = {
    id: newId(), def_id: `self:${newId()}`, workspace_id: workspaceId, def_version: 1,
    name: title, creator: user.username, status: 'running' as const,
    snapshot_json: JSON.stringify(graph), run_version: 1, variables_json: '{}',
    archived_at: null, deleted_at: null, created_at: now, updated_at: now,
  }
  adapter.insertRun(run)
  const workItem = new WorkItemService().create({ organizationId, workspaceId, processRunId: run.id, title, description, creator: user.username, creatorUserId: user.id, source: 'self_created' })
  const task = createTask(adapter, run, graph.stations[1] as any, 1)
  // Human self-work goes live immediately; an Agent task waits in pending for
  // the worker to claim it, matching any other pipeline Agent node.
  if (!assigneeAgent) {
    adapter.updateTask(task.id, { status: 'running', message: title, updated_at: now })
    task.status = 'running'
    task.message = title
    task.updated_at = now
  }
  recordEvent(adapter, user.username, '', 'self_task.created', 'task', task.id, { run_id: run.id, workspace_id: workspaceId, title, actor_user: assigneeUsername, actor_agent: assigneeAgent })
  if (!assigneeAgent && assigneeUsername !== user.username) notifyTaskAssignment(task, organizationId)
  return { run, task, workItem }
}
