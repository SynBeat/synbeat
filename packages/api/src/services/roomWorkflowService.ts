import { and, eq, inArray, isNull } from 'drizzle-orm'
import { advanceGraph, agents, getDatabase, HttpError, memberships, newId, nowIso, pipelineRuns, recordEvent, roomWorkflowRuns, runIsDone, startRun, tasks, teamRoomMembers, teamRoomMessages, teamRoomWorkItems, users, validateGraph, workItems, workspaceMembers, type AuthUserRow, type PipelineGraph } from '@synbeat/core'
import { isTeamRuntime } from '@synbeat/types'
import { requireRoomPermission, requireWorkspacePermission } from '../middleware/auth.js'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { WorkItemService } from './workItemService.js'
import { RoomWorkService } from './roomWorkService.js'
import { appendRoomEvent } from './roomEventService.js'
import { completeChat, LlmCallError, LlmUnavailableError } from './llmCompletion.js'
import { notifyTaskAssignment } from '../notifications.js'
import { workflowDraftPrompt } from './workflowDraftPrompt.js'

export function roomWorkflowRoster(user: AuthUserRow, roomId: string) {
  const { organizationId, room } = requireRoomPermission(user, roomId)
  if (room.status !== 'active') throw new HttpError(409, '群聊已归档。')
  requireWorkspacePermission(user, room.workspaceId, 'participate')
  const db = getDatabase()
  const humans = db.select({ user: users }).from(workspaceMembers).innerJoin(users, eq(users.id, workspaceMembers.userId))
    .innerJoin(memberships, and(eq(memberships.userId, users.id), eq(memberships.organizationId, organizationId), eq(memberships.status, 'active')))
    .where(and(eq(workspaceMembers.workspaceId, room.workspaceId), eq(workspaceMembers.organizationId, organizationId), eq(workspaceMembers.status, 'active'), inArray(workspaceMembers.role, ['owner', 'manager', 'member']), eq(users.status, 'active'))).all()
    .filter(({ user: person }) => { try { requireRoomPermission({ ...person, __jwtPayload: { org_id: organizationId } } as AuthUserRow, roomId); return true } catch { return false } })
    .map(({ user: person }) => ({ username: person.username }))
  const members = db.select({ agent: agents }).from(teamRoomMembers).innerJoin(agents, and(eq(agents.id, teamRoomMembers.subjectId), eq(agents.organizationId, organizationId)))
    .where(and(eq(teamRoomMembers.organizationId, organizationId), eq(teamRoomMembers.roomId, roomId), eq(teamRoomMembers.subjectType, 'agent'), eq(teamRoomMembers.status, 'active'))).all()
    .filter(({ agent }) => isTeamRuntime(agent.harnessKind)).map(({ agent }) => ({ id: agent.id, name: agent.name }))
  return { organizationId, room, humans, agents: members }
}

/** Small, explicit Team subset. Remote endpoints, code and runtime policies are never model-authored. */
export function validateRoomWorkflow(user: AuthUserRow, roomId: string, value: unknown): PipelineGraph {
  const roster = roomWorkflowRoster(user, roomId)
  if (!value || typeof value !== 'object') throw new HttpError(422, '请提供有效流程。')
  const raw = value as PipelineGraph
  if (!Array.isArray(raw.stations) || raw.stations.length > 24 || !Array.isArray(raw.edges) || raw.edges.length > 48) throw new HttpError(422, '流程最多包含 24 个节点、48 条连线。')
  const graph: PipelineGraph = { stations: raw.stations.map(station => {
    if (!station || !['start', 'end', 'agent_task', 'human_task', 'approval_task', 'parallel_gateway'].includes(String(station.type))) throw new HttpError(422, 'Team 流程首版支持串行、并行、智能体、人工及验收节点。')
    if (Object.keys(station).some(key => !['id', 'name', 'type', 'hint', 'actor_agent', 'actor_user', 'layout'].includes(key))) throw new HttpError(422, '该节点包含首版暂不支持的执行配置。')
    if (typeof station.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(station.id) || typeof station.name !== 'string' || !station.name.trim() || station.name.length > 160) throw new HttpError(422, '节点标识或名称无效。')
    const task = ['agent_task', 'human_task', 'approval_task'].includes(station.type!)
    if (task && (typeof station.hint !== 'string' || !station.hint.trim() || station.hint.length > 4000)) throw new HttpError(422, '每个工作节点都需要任务说明和交付要求，最多 4000 字。')
    if (station.type === 'agent_task' && !roster.agents.some(agent => agent.id === station.actor_agent)) throw new HttpError(422, '请将负责的智能体加入本群，并选择支持团队协作的运行方式。')
    if (['human_task', 'approval_task'].includes(station.type!) && !roster.humans.some(person => person.username === station.actor_user)) throw new HttpError(422, '人工任务及验收人必须是本群可参与工作的成员。')
    const layout = station.layout as { x?: unknown; y?: unknown } | undefined
    return { id: station.id, name: station.name.trim(), type: station.type, ...(task ? { hint: station.hint } : {}),
      ...(station.type === 'agent_task' ? { actor_agent: station.actor_agent, actor_user: user.username } : task ? { actor_user: station.actor_user } : {}),
      ...(layout && typeof layout.x === 'number' && typeof layout.y === 'number' && Number.isFinite(layout.x) && Number.isFinite(layout.y) ? { layout: { x: layout.x, y: layout.y } } : {}) }
  }), edges: raw.edges.map(edge => {
    if (!edge || Object.keys(edge).some(key => !['from', 'to'].includes(key)) || typeof edge.from !== 'string' || typeof edge.to !== 'string') throw new HttpError(422, '首版仅支持无条件的串行和并行连线。')
    return { from: edge.from, to: edge.to }
  }) }
  validateGraph(graph)
  const visiting = new Set<string>(), visited = new Set<string>()
  const visit = (id: string) => { if (visiting.has(id)) throw new HttpError(422, '首版流程不支持循环，请删除回连。'); if (visited.has(id)) return; visiting.add(id); graph.edges!.filter(edge => edge.from === id).forEach(edge => visit(edge.to)); visiting.delete(id); visited.add(id) }
  graph.stations.forEach(station => visit(station.id))
  const types = new Map(graph.stations.map(station => [station.id, station.type]))
  for (const approval of graph.stations.filter(station => station.type === 'approval_task')) {
    const incoming = graph.edges!.filter(edge => edge.to === approval.id)
    if (incoming.length !== 1 || !['agent_task', 'human_task'].includes(String(types.get(incoming[0].from))) || graph.edges!.filter(edge => edge.from === incoming[0].from).length !== 1) throw new HttpError(422, '验收前请安排一个独立的成果汇总节点；退回时将由该节点修改后重新送审。')
  }
  if (graph.edges!.some(edge => types.get(edge.to) === 'end' && !['human_task', 'approval_task'].includes(String(types.get(edge.from))))) throw new HttpError(422, '流程结束前必须经过人工任务或验收节点。')
  return graph
}

export async function draftRoomWorkflow(user: AuthUserRow, roomId: string, instruction: unknown) {
  if (typeof instruction !== 'string' || !instruction.trim() || instruction.length > 8000) throw new HttpError(422, '请填写目标和交付要求，最多 8000 字。')
  const roster = roomWorkflowRoster(user, roomId)
  try {
    const result = await completeChat(roster.organizationId, { userId: user.id, json: true, maxTokens: 5000,
      ...workflowDraftPrompt(instruction, {...roster, requester:user.username}) })
    let parsed: unknown
    try { parsed = JSON.parse(result.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')) } catch { throw new HttpError(422, '模型未返回有效流程，请调整描述后重试。') }
    // Membership is checked again after the potentially long model call.
    return { graph: validateRoomWorkflow(user, roomId, parsed) }
  } catch (error) {
    if (error instanceof LlmUnavailableError) throw new HttpError(409, error.message)
    if (error instanceof LlmCallError) throw new HttpError(502, '流程生成失败，请检查组织模型服务后重试。')
    throw error
  }
}

export function createRoomWorkflow(user: AuthUserRow, roomId: string, input: { title?: unknown; description?: unknown; graph?: unknown; request_id?: unknown; source_message_id?: unknown }) {
  const roster = roomWorkflowRoster(user, roomId), db = getDatabase()
  if (typeof input.request_id !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(input.request_id)) throw new HttpError(422, '缺少有效创建请求标识。')
  const requestId = `${user.id}:${input.request_id}`
  return db.transaction(tx => {
    const existing = tx.select().from(roomWorkflowRuns).where(eq(roomWorkflowRuns.requestId, requestId)).get()
    if (existing) {
      if (existing.roomId !== roomId || existing.organizationId !== roster.organizationId) throw new HttpError(409, '创建请求已用于其他群。')
      return { run_id: existing.runId, work_item_id: tx.select().from(workItems).where(eq(workItems.processRunId, existing.runId)).get()!.id }
    }
    const graph = validateRoomWorkflow(user, roomId, input.graph)
    if (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 160) throw new HttpError(422, '请填写工作标题，最多 160 字。')
    const sourceId = typeof input.source_message_id === 'string' ? input.source_message_id : null
    if (sourceId && !tx.select().from(teamRoomMessages).where(and(eq(teamRoomMessages.id, sourceId), eq(teamRoomMessages.roomId, roomId), eq(teamRoomMessages.organizationId, roster.organizationId))).get()) throw new HttpError(403, '来源消息不属于本群。')
    const now = nowIso(), adapter = new HubDatabaseAdapter(db, roster.organizationId)
    const run = { id: newId(), def_id: `team:${newId()}`, workspace_id: roster.room.workspaceId, def_version: 1, name: input.title.trim(), creator: user.username, status: 'running' as const, snapshot_json: JSON.stringify(graph), run_version: 1, variables_json: '{}', archived_at: null, deleted_at: null, created_at: now, updated_at: now }
    adapter.insertRun(run)
    const work = new WorkItemService().create({ organizationId: roster.organizationId, workspaceId: roster.room.workspaceId, processRunId: run.id, title: run.name, description: typeof input.description === 'string' ? input.description.slice(0, 8000) : '', creator: user.username, creatorUserId: user.id })
    tx.insert(roomWorkflowRuns).values({ runId: run.id, organizationId: roster.organizationId, roomId, requesterUserId: user.id, requestId, sourceMessageId: sourceId, createdAt: now }).run()
    tx.insert(teamRoomWorkItems).values({ id: newId(), organizationId: roster.organizationId, roomId, workItemId: work.id, linkedByUserId: user.id, linkedBy: user.username, linkedAt: now }).run()
    startRun(adapter, run)
    appendRoomEvent(tx, roster.organizationId, roomId, user.username, `${user.username} 启动了流程工作「${run.name}」`, { event: 'work_linked', work_item_id: work.id, source_message_id: sourceId })
    recordEvent(adapter, user.username, '', 'team.workflow_started', 'pipeline_run', run.id, { room_id: roomId, source_message_id: sourceId }, tx)
    dispatchRoomWorkflowTasks(user, roomId, run.id)
    return { run_id: run.id, work_item_id: work.id }
  })
}

export function dispatchRoomWorkflowTasks(user: AuthUserRow, roomId: string, runId: string) {
  const db = getDatabase(), adapter = new HubDatabaseAdapter(db, requireRoomPermission(user, roomId).organizationId)
  const run = adapter.getRun(runId)!
  const graph = JSON.parse(run.snapshot_json) as PipelineGraph
  for (const task of adapter.queryTasks({ runId, status: 'pending' })) {
    if (task.to_agent) new RoomWorkService().enqueue(user, roomId, task.id)
    else {
      const approval = graph.stations.find(station => station.id === task.station_id)?.type === 'approval_task'
      const producerId = graph.edges.find(edge => edge.to === task.station_id)?.from
      const latest = adapter.queryTasks({ runId, stationId: producerId, status: 'acknowledged' }).sort((a, b) => b.round - a.round)[0]
      const results = latest ? `${latest.station_id}（第 ${latest.round} 轮）：${latest.message}`.slice(-24000) : ''
      const changed = db.update(tasks).set({ status: approval ? 'submitted' : 'running', message: approval ? `请审核上游成果并确认或退回：\n${results}` : task.message, updatedAt: nowIso() }).where(and(eq(tasks.id, task.id), eq(tasks.status, 'pending'))).run()
      if (changed.changes) notifyTaskAssignment(adapter.getTask(task.id)!, adapter.organizationId!)
    }
  }
}

/** Recovery also discovers nodes activated by human acknowledgement and rework. */
export function reconcileRoomWorkflows() {
  const db = getDatabase()
  const changedRooms = new Map<string, { organizationId: string; roomId: string }>()
  const active = db.select({ link: roomWorkflowRuns }).from(roomWorkflowRuns).innerJoin(pipelineRuns, and(eq(pipelineRuns.id, roomWorkflowRuns.runId), eq(pipelineRuns.status, 'running'), isNull(pipelineRuns.archivedAt), isNull(pipelineRuns.deletedAt))).all()
  for (const { link } of active) {
    try {
      const person = db.select().from(users).where(eq(users.id, link.requesterUserId)).get()
      const membership = person && db.select().from(memberships).where(and(eq(memberships.organizationId, link.organizationId), eq(memberships.userId, person.id), eq(memberships.status, 'active'))).get()
      if (!person || person.status !== 'active' || !membership) throw new HttpError(403, '流程发起人已退出组织。')
      const user = { ...person, __jwtPayload: { org_id: link.organizationId }, __membership: membership } as AuthUserRow
      validateRoomWorkflow(user, link.roomId, JSON.parse(db.select().from(pipelineRuns).where(eq(pipelineRuns.id, link.runId)).get()!.snapshotJson))
      const adapter = new HubDatabaseAdapter(db, link.organizationId)
      for (const task of adapter.queryTasks({ runId: link.runId, status: 'submitted' }).filter(task => task.to_agent)) {
        db.transaction(tx => {
          // Only Team-owned completed runtime deliveries may advance automatically.
          const jobs = new RoomWorkService().completedWorkflowDelivery(link.runId, task.id)
          if (!jobs) return
          const changed = tx.update(tasks).set({ status: 'acknowledged', updatedAt: nowIso() }).where(and(eq(tasks.id, task.id), eq(tasks.status, 'submitted'))).run()
          if (!changed.changes) return
          const run = adapter.getRun(link.runId)!
          const activated = advanceGraph(adapter, run, adapter.getTask(task.id)!, task.route)
          const done = runIsDone(adapter, run)
          tx.update(pipelineRuns).set({ status: done ? 'done' : 'running', updatedAt: nowIso() }).where(eq(pipelineRuns.id, run.id)).run()
          recordEvent(adapter, user.username, '', 'team.workflow_node_completed', 'task', task.id, { activated: activated.map(next => next.id), room_id: link.roomId }, tx)
          changedRooms.set(link.roomId, { organizationId: link.organizationId, roomId: link.roomId })
        })
      }
      dispatchRoomWorkflowTasks(user, link.roomId, link.runId)
    } catch (error) {
      db.update(pipelineRuns).set({ status: 'paused', updatedAt: nowIso() }).where(and(eq(pipelineRuns.id, link.runId), eq(pipelineRuns.status, 'running'))).run()
      appendRoomEvent(db, link.organizationId, link.roomId, 'system', `流程已暂停：${error instanceof Error ? error.message : '请检查成员和执行权限。'}`, { event: 'workflow_blocked', run_id: link.runId })
      changedRooms.set(link.roomId, { organizationId: link.organizationId, roomId: link.roomId })
    }
  }
  return [...changedRooms.values()]
}
