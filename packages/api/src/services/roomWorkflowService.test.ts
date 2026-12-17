import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { agents, closeDatabase, getDatabase, initDatabase, llmProviders, memberships, modelUsage, organizations, pipelineRuns, roomWorkflowRuns, runs, sessions, tasks, teamRoomAgentJobs, teamRoomMembers, teamRoomMessages, teamRooms, users, workItems, workspaceMembers, workspaces, type AuthUserRow } from '@synbeat/core'
import { createRoomWorkflow, draftRoomWorkflow, reconcileRoomWorkflows, validateRoomWorkflow } from './roomWorkflowService.js'
import { setLlmFetchImpl } from './llmCompletion.js'
import { getRawDatabase } from '@synbeat/core'

const org = 'workflow-org', room = 'workflow-room'
const user = () => ({ ...getDatabase().select().from(users).where(eq(users.id, 1)).get()!, __jwtPayload: { org_id: org } } as AuthUserRow)
const graph = () => ({ stations: [
  { id: 'start', type: 'start', name: '开始' },
  { id: 'split', type: 'parallel_gateway', name: '并行研究' },
  { id: 'a', type: 'agent_task', name: '资料', actor_agent: 'agent-a', hint: '研究资料并交付引用' },
  { id: 'b', type: 'agent_task', name: '风险', actor_agent: 'agent-b', hint: '评估风险并交付清单' },
  { id: 'merge', type: 'parallel_gateway', name: '汇合' },
  { id: 'summary', type: 'agent_task', name: '汇总', actor_agent: 'agent-a', hint: '合并两份成果生成报告' },
  { id: 'review', type: 'human_task', name: '人工验收', actor_user: 'owner', hint: '阅读最终报告并验收' },
  { id: 'end', type: 'end', name: '完成' },
], edges: [['start', 'split'], ['split', 'a'], ['split', 'b'], ['a', 'merge'], ['b', 'merge'], ['merge', 'summary'], ['summary', 'review'], ['review', 'end']].map(([from, to]) => ({ from, to })) })
const create = (request = 'test-request-000001', value = graph()) => createRoomWorkflow(user(), room, { request_id: request, title: '测试报告', graph: value })

beforeEach(() => {
  initDatabase(':memory:')
  const db = getDatabase(), now = new Date().toISOString()
  db.insert(organizations).values({ id: org, slug: org, name: '流程测试' }).run()
  db.insert(users).values({ id: 1, publicId: 'workflow-owner', username: 'owner', passwordHash: 'x', status: 'active' }).run()
  db.insert(memberships).values({ id: 'workflow-member', organizationId: org, userId: 1, role: 'owner' }).run()
  db.insert(workspaces).values({ id: 'workflow-space', organizationId: org, slug: 'workflow-space', name: '群空间', kind: 'project', visibility: 'members', createdBy: 'owner', createdAt: now, updatedAt: now }).run()
  db.insert(workspaceMembers).values({ id: 'workflow-owner', organizationId: org, workspaceId: 'workflow-space', userId: 1, role: 'owner', status: 'active', createdBy: 'owner', createdAt: now, updatedAt: now }).run()
  db.insert(teamRooms).values({ id: room, organizationId: org, workspaceId: 'workflow-space', spaceMode: 'dedicated', conversationKind: 'collaboration', name: '流程群', createdByUserId: 1, createdBy: 'owner', createdAt: now, updatedAt: now }).run()
  for (const id of ['agent-a', 'agent-b']) {
    db.insert(agents).values({ id, organizationId: org, name: id, harnessKind: 'pi', createdBy: 'owner' }).run()
    db.insert(teamRoomMembers).values({ id, organizationId: org, roomId: room, subjectType: 'agent', subjectId: id, addedByUserId: 1, addedBy: 'owner', joinedAt: now, updatedAt: now }).run()
  }
})
afterEach(() => { setLlmFetchImpl(null); closeDatabase() })

function deliver(stationId: string) {
  const db = getDatabase(), task = db.select().from(tasks).where(eq(tasks.stationId, stationId)).get()!
  const job = db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.taskId, task.id)).get()!
  db.insert(sessions).values({ id: `session-${task.id}`, organizationId: org, agentId: task.toAgent!, userId: 1, scope: 'group', roomId: room }).run()
  db.insert(runs).values({ id: `runtime-${task.id}`, organizationId: org, sessionId: `session-${task.id}`, state: 'completed' }).run()
  db.update(teamRoomAgentJobs).set({ status: 'completed', runId: `runtime-${task.id}` }).where(eq(teamRoomAgentJobs.id, job.id)).run()
  db.update(tasks).set({ status: 'submitted', message: `${stationId} 的成果` }).where(eq(tasks.id, task.id)).run()
  reconcileRoomWorkflows()
}

describe('Team workflow execution', () => {
  it('keeps official draft requests within the output and daily budget', async () => {
    const db = getDatabase(), raw = getRawDatabase()
    db.insert(llmProviders).values({ id: 'official-draft', organizationId: org, name: 'Official', kind: 'openai', modelsJson: '["fixture"]', baseUrl: 'https://fixture.invalid', enabled: true }).run()
    raw.prepare('INSERT INTO official_model_settings VALUES (?,?,?,?,?,?,?,?)').run(org, 'official-draft', 'fixture', 1, 10, 1, 10, new Date().toISOString())
    raw.prepare('INSERT INTO official_model_models VALUES (?,?,?)').run(org, 'official-draft', 'fixture')
    let calls = 0
    setLlmFetchImpl(async (_input, init) => {
      calls++
      expect(JSON.parse(String(init?.body)).max_tokens).toBe(4096)
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(graph()) } }] }))
    })
    await draftRoomWorkflow(user(), room, '生成报告流程')
    await expect(draftRoomWorkflow(user(), room, '再次生成')).rejects.toThrow('额度已用完')
    expect(calls).toBe(1)
  })
  it('starts two branches once, waits for both, passes results to summary, and stops for human acceptance', () => {
    const created = create(), db = getDatabase()
    expect(create()).toEqual(created)
    reconcileRoomWorkflows(); reconcileRoomWorkflows()
    expect(db.select().from(teamRoomAgentJobs).all()).toHaveLength(2)
    deliver('a')
    expect(db.select().from(tasks).where(eq(tasks.stationId, 'summary')).get()).toBeUndefined()
    deliver('b')
    expect(db.select().from(teamRoomAgentJobs).all()).toHaveLength(3)
    const summary = db.select().from(tasks).where(eq(tasks.stationId, 'summary')).get()!
    const job = db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.taskId, summary.id)).get()!
    const message = db.select().from(teamRoomMessages).where(eq(teamRoomMessages.id, job.messageId)).get()!
    expect(JSON.parse(message.metadataJson).content).toContain('a 的成果')
    expect(JSON.parse(message.metadataJson).content).toContain('b 的成果')
    deliver('summary')
    expect(db.select().from(tasks).where(eq(tasks.stationId, 'review')).get()).toMatchObject({ status: 'running', toUser: 'owner' })
    expect(db.select().from(pipelineRuns).get()?.status).toBe('running')
    expect(db.select().from(teamRoomAgentJobs).all()).toHaveLength(3)
  })
  it('rejects outsiders, hidden execution fields, missing human review and cycles without writing work', () => {
    const outsider = graph(); outsider.stations[2].actor_agent = 'external-agent'
    expect(() => create('outsider-request-001', outsider)).toThrow('加入本群')
    const executable = graph(); Object.assign(executable.stations[2], { target_agent_endpoint_id: 'remote' })
    expect(() => create('hidden-fields-00001', executable)).toThrow('执行配置')
    const noReview = graph(); noReview.stations[6] = { id: 'review', type: 'agent_task', name: '自动验收', actor_agent: 'agent-a', hint: 'review' }
    expect(() => create('no-human-review-001', noReview)).toThrow('人工')
    const cyclic = graph(); cyclic.edges.push({ from: 'summary', to: 'split' })
    expect(() => validateRoomWorkflow(user(), room, cyclic)).toThrow()
    expect(getDatabase().select().from(workItems).all()).toHaveLength(0)
  })
  it('pauses when an assigned member is removed and does not dispatch cancelled runs', () => {
    create()
    const db = getDatabase()
    db.update(teamRoomMembers).set({ status: 'removed' }).where(eq(teamRoomMembers.subjectId, 'agent-a')).run()
    reconcileRoomWorkflows()
    expect(db.select().from(pipelineRuns).get()?.status).toBe('paused')
    db.update(pipelineRuns).set({ status: 'cancelled' }).run()
    reconcileRoomWorkflows()
    expect(db.select().from(teamRoomAgentJobs).all()).toHaveLength(2)
    expect(db.select().from(pipelineRuns).get()?.status).toBe('cancelled')
  })
  it('does not advance a manually submitted agent node without a completed Team runtime', () => {
    create(); const db = getDatabase()
    db.update(tasks).set({ status: 'submitted', message: 'unverified' }).where(eq(tasks.stationId, 'a')).run()
    reconcileRoomWorkflows()
    expect(db.select().from(tasks).where(eq(tasks.stationId, 'a')).get()?.status).toBe('submitted')
  })
  it('checks the source message before writing a run', () => {
    expect(() => createRoomWorkflow(user(), room, { request_id: 'source-check-000001', title: '报告', graph: graph(), source_message_id: 'other-room-message' })).toThrow('来源消息')
    expect(getDatabase().select().from(roomWorkflowRuns).all()).toHaveLength(0)
  })
  it('generates a metered draft without starting work, then rechecks the roster after generation', async () => {
    const db = getDatabase()
    db.insert(llmProviders).values({ id: 'draft-model', organizationId: org, name: 'Fixture', kind: 'openai', modelsJson: '["fixture"]', baseUrl: 'https://fixture.invalid', enabled: true }).run()
    setLlmFetchImpl(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(graph()) } }], usage: { prompt_tokens: 10, completion_tokens: 20 } }), { status: 200 }))
    expect((await draftRoomWorkflow(user(), room, '并行研究资料和风险，汇总后由我验收')).graph.stations).toHaveLength(8)
    expect(db.select().from(workItems).all()).toHaveLength(0)
    expect(db.select().from(modelUsage).get()).toMatchObject({ userId: 1, status: 'completed', inputTokens: 10, outputTokens: 20 })
    setLlmFetchImpl(async () => { db.update(teamRoomMembers).set({ status: 'removed' }).where(and(eq(teamRoomMembers.roomId, room), eq(teamRoomMembers.subjectId, 'agent-a'))).run(); return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(graph()) } }] }), { status: 200 }) })
    await expect(draftRoomWorkflow(user(), room, '生成流程')).rejects.toThrow('加入本群')
  })
})
