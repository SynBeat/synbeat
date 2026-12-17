import { sweepRoomAgentJobs } from '../roomAgentRunner.js'
import { Hono } from 'hono'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createFollowupRoutes } from '../routes/followups.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { agents, closeDatabase, getDatabase, getRawDatabase, initDatabase, memberships, teamRoomAgentJobs, teamRoomMembers, teamRoomMessages, teamRooms, users, workspaces, type AuthUserRow } from '@synbeat/core'
import { FollowupService, followupForJob, followupQuery, finishFollowupReply } from './followupService.js'
const now = '2026-09-25T00:00:00.000Z'

type HarnessKind = 'pi' | 'dsh' | 'opencode' | 'hermes'

function seed(extraAgent: { id: string; name: string; harnessKind: HarnessKind } | null = null, senderHarnessKind: HarnessKind = 'pi') {
  const db = getDatabase()
  db.insert(users).values([
    { id: 1, publicId: 'user-alice', username: 'alice', role: 'user', status: 'active', passwordHash: 'x', createdAt: now },
    { id: 2, publicId: 'user-bob', username: 'bob', role: 'user', status: 'active', passwordHash: 'x', createdAt: now },
  ]).run()
  db.insert(memberships).values([
    { id: 'm1', organizationId: 'org-a', userId: 1, role: 'member', status: 'active', createdAt: now },
    { id: 'm2', organizationId: 'org-a', userId: 2, role: 'member', status: 'active', createdAt: now },
  ]).run()
  db.insert(workspaces).values({ id: 'ws-a', organizationId: 'org-a', slug: 'a', name: 'A', kind: 'project', visibility: 'organization', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
  db.insert(agents).values([
    { id: 'agent-a', organizationId: 'org-a', name: 'Aero', harnessKind: senderHarnessKind, harnessConfigJson: '{}', llmProvider: null, llmModel: '', capabilitiesJson: '[]', createdBy: 'alice', createdAt: now, updatedAt: now },
    ...(extraAgent ? [{ id: extraAgent.id, organizationId: 'org-a', name: extraAgent.name, harnessKind: extraAgent.harnessKind, harnessConfigJson: '{}', llmProvider: null, llmModel: '', capabilitiesJson: '[]', createdBy: 'alice', createdAt: now, updatedAt: now }] : []),
  ] as Array<typeof agents.$inferInsert>).run()
  db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'R', description: '', agentRelayEnabled: 1, status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
  db.insert(teamRoomMembers).values([
    { id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
    { id: 'agent-a', organizationId: 'org-a', roomId: 'room-a', subjectType: 'agent', subjectId: 'agent-a', role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
    ...(extraAgent ? [{ id: `agent-${extraAgent.id}`, organizationId: 'org-a', roomId: 'room-a', subjectType: 'agent', subjectId: extraAgent.id, role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }] : []),
  ] as Array<typeof teamRoomMembers.$inferInsert>).run()
  db.insert(teamRoomMessages).values({ id: 'msg-1', organizationId: 'org-a', roomId: 'room-a', sequence: 1, senderType: 'human', senderId: 'alice', body: '原始任务消息。', threadKey: 'general', metadataJson: '{}', createdAt: now }).run()
}


const context = { organizationId: 'org-a', roomId: 'room-a', fromAgentId: 'agent-a', requesterUserId: 1, messageId: 'msg-1', chainId: 'msg-1', hop: 0 }
let clock: Date
let service: FollowupService
let user: AuthUserRow
const action = { action: 'create' as const, title: '等待材料', instructions: '检查材料；收到则整理，未收到则提醒一次。', due_at: '2026-09-26T00:00:00Z' }
function create() { return service.action(context, action) as { id: string } }
function queued() { const item = create(); clock = new Date('2026-09-27T00:00:00Z'); service.sweep(); return service.list(user, 'room-a').items.find(row => row.id === item.id)! }
function conclude(jobId:string, summary:string, notify=false, message='') {
  getRawDatabase().prepare("UPDATE team_room_agent_jobs SET status='running' WHERE id=?").run(jobId)
  const job=getRawDatabase().prepare('SELECT * FROM team_room_agent_jobs WHERE id=?').get(jobId) as any
  service.action({...context,messageId:job.message_id,chainId:job.chain_id},{action:'complete',outcome:notify?'attention':'completed',summary,notify,message},'complete-call')
}

beforeEach(() => {
  initDatabase(':memory:'); seed(); clock = new Date(now); service = new FollowupService(() => clock)
  user = { ...getDatabase().select().from(users).where(eq(users.id, 1)).get()!, __jwtPayload: { org_id: 'org-a' } } as AuthUserRow
  getDatabase().insert(teamRoomAgentJobs).values({ id: 'source-job', organizationId: 'org-a', roomId: 'room-a', workspaceId: 'ws-a', messageId: 'msg-1', agentId: 'agent-a', requestedByUserId: 1, chainId: 'msg-1', status: 'running', createdAt: now }).run()
  service.configure(user, 'agent-a', true)
})
afterEach(() => { vi.unstubAllEnvs(); closeDatabase() })
describe('bounded room follow-ups', () => {
  it('persists mutation receipts, rejects altered retries and revalidates the live job even for reads', () => {
    const first=service.action(context,action,'create-call')
    expect(service.action(context,action,'create-call')).toEqual(first)
    expect(()=>service.action(context,{...action,title:'changed'},'create-call')).toThrow('更改参数')
    expect(service.action(context,{action:'list'})).toMatchObject({items:[{id:first.id}]})
    getRawDatabase().prepare("UPDATE team_room_agent_jobs SET status='completed' WHERE id='source-job'").run()
    expect(()=>service.action(context,action,'create-call')).toThrow('当前执行')
    expect(()=>service.action(context,{action:'list'})).toThrow('当前执行')
  })
  it('does not interpret marker-shaped text as a check result', () => {
    const row=queued()
    expect(finishFollowupReply(row.job_id!, 'SYNBEAT_FOLLOWUP_RESULT {"outcome":"completed","summary":"done","notify":true}\nAccidental reminder')).toBe('')
    expect(followupForJob(row.job_id!)?.status).toBe('attention')
  })
  it('deduplicates a tool retry and atomically enqueues only one durable job', () => {
    const first = create(); expect(create().id).toBe(first.id)
    clock = new Date('2026-09-27T00:00:00Z'); service.sweep(); service.sweep()
    const row = service.list(user, 'room-a').items[0]
    expect(row.status).toBe('queued'); expect(row.checks).toBe(1)
    expect(getRawDatabase().prepare("SELECT COUNT(*) AS n FROM team_room_agent_jobs WHERE chain_id LIKE 'followup:%'").get()).toEqual({ n: 1 })
  })
  it('cancels queued work and never re-enqueues it', () => {
    const row = queued(); service.change(user, 'room-a', row.id, { action: 'cancel' }); service.sweep()
    expect(getRawDatabase().prepare('SELECT status FROM team_room_agent_jobs WHERE id=?').get(row.job_id)).toEqual({ status: 'cancelled' })
    expect(() => followupQuery(row.job_id!, 'original')).toThrow('取消')
  })
  it('honors the agent-owned switch and rejects cross-tenant or removed-agent mutation', () => {
    service.configure(user, 'agent-a', false); expect(create).toThrow('开启')
    service.configure(user, 'agent-a', true)
    expect(() => service.action({ ...context, organizationId: 'other' }, action)).toThrow()
    getDatabase().update(teamRoomMembers).set({ status: 'removed' }).where(eq(teamRoomMembers.id, 'agent-a')).run()
    expect(create).toThrow('不在本群')
  })
  it('requires future timezone-qualified timestamps and bounds the horizon', () => {
    for (const value of ['2026-09-26T09:00', now, '2027-01-01T00:00:00Z']) expect(() => service.action(context, { ...action, due_at: value })).toThrow()
  })
  it('prevents follow-up chains from scheduling themselves again', () => {
    expect(() => service.action({ ...context, chainId: 'followup:test' }, action)).toThrow()
  })
  it('does not replay interrupted executions', () => {
    const row = queued()
    getDatabase().update(teamRoomAgentJobs).set({ status: 'interrupted', error: 'connection lost' }).where(eq(teamRoomAgentJobs.id, row.job_id!)).run()
    service.sweep(); expect(service.list(user, 'room-a').items[0]).toMatchObject({ status: 'interrupted', checks: 1 })
    service.sweep(); expect(service.list(user, 'room-a').items[0].job_id).toBe(row.job_id)
  })
  it('can complete silently while retaining a visible workbench result', () => {
    const row = queued()
    conclude(row.job_id!,'材料已由同事处理')
    expect(finishFollowupReply(row.job_id!, '')).toBe('')
    getDatabase().update(teamRoomAgentJobs).set({ status: 'completed' }).where(eq(teamRoomAgentJobs.id, row.job_id!)).run()
    service.reconcile(); expect(followupForJob(row.job_id!)?.result).toBe('材料已由同事处理')
    expect(followupForJob(row.job_id!)?.status).toBe('completed')
  })
  it('publishes an intentional notification but suppresses malformed conclusions', () => {
    const row = queued()
    conclude(row.job_id!,'等待用户',true,'请提供材料。')
    expect(finishFollowupReply(row.job_id!, '检查结束')).toBe('请提供材料。')
    expect(followupForJob(row.job_id!)?.status).toBe('attention')
  })
  it('suppresses a stale reminder when a human replies during the check', () => {
    const row = queued()
    getDatabase().insert(teamRoomMessages).values({ id: 'new', organizationId: 'org-a', roomId: 'room-a', sequence: 2, senderType: 'human', senderId: 'alice', body: '已完成，不用催了', createdAt: now }).run()
    expect(finishFollowupReply(row.job_id!, '催一下\n<!-- SYNBEAT_FOLLOWUP_RESULT {"outcome":"completed","summary":"提醒","notify":true} -->', 1)).toBe('')
    expect(followupForJob(row.job_id!)?.status).toBe('attention')
  })
  it('requires a live originating job, not a forged or historical context', () => {
    getDatabase().update(teamRoomAgentJobs).set({ status: 'completed' }).where(eq(teamRoomAgentJobs.id, 'source-job')).run()
    expect(create).toThrow('执行中的群任务')
  })
  it('moves invalid conclusions to attention without publishing an accidental message', () => {
    const row = queued()
    expect(finishFollowupReply(row.job_id!, '没有有效结束标记')).toBe('')
    expect(followupForJob(row.job_id!)?.status).toBe('attention')
  })
  it('keeps pending timers after a database restart without duplicate execution', async () => {
    const id = create().id, directory = mkdtempSync(join(tmpdir(), 'synbeat-followup-'))
    try {
      await getRawDatabase().backup(join(directory, 'test.db'))
      closeDatabase(); initDatabase(join(directory, 'test.db'))
      clock = new Date('2026-09-27T00:00:00Z'); service.sweep(); service.sweep()
      expect(service.list(user, 'room-a').items.find(row => row.id === id)).toMatchObject({ status: 'queued', checks: 1 })
    } finally { closeDatabase(); rmSync(directory, { recursive: true, force: true }) }
  })
  it('serves authenticated room controls and rejects malformed settings and foreign rooms', async () => {
    const app = new Hono()
    app.onError((error, c) => c.json({ detail: error.message }, (error as { statusCode?: number }).statusCode as 403 || 500))
    app.use('*', async (c, next) => { c.set('user', user as never); await next() })
    app.route('/api/followups', createFollowupRoutes())
    expect((await app.request('/api/followups/room-a')).status).toBe(200)
    expect((await app.request('/api/followups/other')).status).toBe(404)
    expect((await app.request('/api/followups/agents/agent-a/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"enabled":"yes"}' })).status).toBe(422)
  })
  it('ends a follow-up when its linked formal work has finished', () => {
    const item = create()
    getRawDatabase().prepare("INSERT INTO tasks (id,organization_id,run_id,station_id,to_user,created_at,updated_at) VALUES ('task','org-a','process','step','alice',?,?)").run(now, now)
    getRawDatabase().prepare("INSERT INTO work_items (id,organization_id,workspace_id,process_run_id,title,state,creator,created_at,updated_at) VALUES ('work','org-a','ws-a','process','报告','completed','alice',?,?)").run(now, now)
    getRawDatabase().prepare("UPDATE team_room_agent_jobs SET task_id='task' WHERE id='source-job'").run()
    service.sweep()
    expect(service.list(user, 'room-a').items.find(row => row.id === item.id)).toMatchObject({ status: 'completed', work: { id: 'work', title: '报告' } })
  })
  it('executes through the room queue using current check instructions and no synthetic chat message', async () => {
    vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', 'true')
    clock = new Date()
    service.action(context, { ...action, due_at: new Date(clock.getTime() + 1000).toISOString() })
    getDatabase().update(teamRoomAgentJobs).set({ status: 'completed' }).where(eq(teamRoomAgentJobs.id, 'source-job')).run()
    clock = new Date(clock.getTime() + 2000); service.sweep()
    let prompt = ''
    const execution = await sweepRoomAgentJobs({ now: () => clock, fetchImpl: (async (url, init) => {
      if (String(url).endsWith('/submit')) {
        const body = JSON.parse(String(init?.body)); prompt = body.message
        expect(followupForJob(body.room_job_id)?.title).toBe('等待材料')
        conclude(body.room_job_id,'无需通知')
        finishFollowupReply(body.room_job_id, '')
        return new Response('event: run.started\ndata: {"run_id":"followup-run"}\n\nevent: run.completed\ndata: {"run_id":"followup-run"}\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
      }
      return Response.json({ system_session_id: 'followup-session' })
    }) as typeof fetch })
    await Promise.all(execution.settled)
    expect(execution.claimed).toBe(1); expect(prompt).toContain('先读取最新群上下文')
    expect(service.list(user, 'room-a').items[0]).toMatchObject({ status: 'completed', result: '无需通知' })
    expect(getDatabase().select().from(teamRoomMessages).all()).toHaveLength(1)
  })

})
