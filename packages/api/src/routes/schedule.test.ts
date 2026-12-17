import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDatabase, events, getDatabase, initDatabase, memberships, messages, runs, scheduleRuns, schedules, teamRoomAgentJobs, teamRoomMessages, teamRoomMembers, teamRooms, users, workspaces } from '@synbeat/core'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createScheduleRoutes } from './schedule.js'
import { computeNextRun, fireSchedule, recoverScheduleRuns, sweepOnce } from '../scheduleRunner.js'

let storageDir: string

function fakeAuthDb() {
  const agentRows = [{ id: 'alice-agent', name: 'Alice', createdBy: 'alice', userId: 1 }]
  const db = {
    getAgent: (id: string) => agentRows.find((row) => row.id === id) || null,
    forOrganization: () => db,
  }
  return db
}

function appFor(username: string, organizationId = 'org-a'): Hono {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('user', {
      id: username === 'alice' ? 1 : 2, publicId: `pub-${username}`, username, role: 'user',
      __jwtPayload: { org_id: organizationId },
      __membership: { organizationId, role: 'owner' },
    } as any)
    await next()
  })
  app.route('/api/schedules', createScheduleRoutes(fakeAuthDb() as any))
  return app
}

function jsonInit(body: unknown): RequestInit {
  return { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }
}

async function seedUser(): Promise<void> {
  const now = new Date().toISOString()
  const db = getDatabase()
  db.insert(users).values({
    id: 1, publicId: 'pub-alice', username: 'alice', email: 'alice@local.synbeat',
    role: 'user', status: 'active', passwordHash: 'x', createdAt: now,
  }).run()
  db.insert(memberships).values({ id: 'membership-alice', organizationId: 'org-a', userId: 1, role: 'member', status: 'active', createdAt: now }).run()
}

function seedSchedule(patch: Partial<typeof schedules.$inferInsert> = {}): typeof schedules.$inferSelect {
  const row = {
    id: 'sched-1', organizationId: 'org-a', userId: 1, name: '每日汇报',
    description: '', cronExpression: '0 9 * * *', timezone: 'UTC', enabled: true,
    agentId: 'alice-agent', roomId: null, prompt: '请汇总今天的工作进展。',
    lastRunAt: null, nextRunAt: null, createdAt: new Date().toISOString(),
    ...patch,
  }
  getDatabase().insert(schedules).values(row).run()
  return getDatabase().select().from(schedules).where(eq(schedules.id, row.id)).get()!
}

function seedRoom() {
  const db=getDatabase(),now=new Date().toISOString()
  db.insert(workspaces).values({id:'ws-room',organizationId:'org-a',slug:'room',name:'Room',visibility:'organization',createdBy:'alice'}).run()
  db.insert(teamRooms).values({id:'room-1',organizationId:'org-a',workspaceId:'ws-room',name:'Room',createdByUserId:1,createdBy:'alice'}).run()
  db.insert(teamRoomMembers).values([{id:'human',organizationId:'org-a',roomId:'room-1',subjectType:'user',subjectId:'1',role:'owner',addedBy:'alice',joinedAt:now,updatedAt:now},{id:'agent',organizationId:'org-a',roomId:'room-1',subjectType:'agent',subjectId:'alice-agent',role:'member',addedBy:'alice',joinedAt:now,updatedAt:now}]).run()
}

/** Scripted loopback responses for fireSchedule; records every request. */
function fakeFetch(script: Array<(url: string, init?: RequestInit) => Response | null>) {
  const calls: Array<{ url: string; method: string; body?: string }> = []
  const fetchImpl = (async (input: any, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, method: init?.method || 'GET', body: typeof init?.body === 'string' ? init.body : undefined })
    for (const handler of script) {
      const response = handler(url, init)
      if (response) return response
    }
    throw new Error(`unexpected request: ${init?.method || 'GET'} ${url}`)
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

const jsonResponse = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json' },
})

const successStream = () => new Response('event: run.started\ndata: {"run_id":"runtime-1"}\n\nevent: text_delta\ndata: {"delta":"已整理日报。"}\n\nevent: run.completed\ndata: {"run_id":"runtime-1"}\n\n', { status: 200 })

beforeEach(async () => {
  storageDir = mkdtempSync(join(tmpdir(), 'synbeat-schedule-'))
  await initDatabase(':memory:')
  await seedUser()
})

afterEach(() => {
  closeDatabase()
  rmSync(storageDir, { recursive: true, force: true })
})

describe('schedule routes', () => {
  it('scopes private schedules to the requested agent and protects private execution records', async () => {
    seedSchedule()
    seedSchedule({ id: 'other-agent', agentId: 'other' })
    seedSchedule({ id: 'group-task', roomId: 'room-1' })
    const app = appFor('alice')
    const list = await (await app.request('/api/schedules?agent_id=alice-agent')).json() as any
    expect(list.items.map((item: any) => item.id)).toEqual(['sched-1'])
    expect(list.items[0].can_manage).toBe(true)
    expect((await appFor('bob').request('/api/schedules/sched-1/runs')).status).toBe(404)
    expect((await appFor('alice', 'org-other').request('/api/schedules/sched-1/runs')).status).toBe(404)
    expect((await app.request('/api/schedules?room_id=unknown')).status).toBe(403)
  })

  it('returns actual executions and refuses to delete an active run', async () => {
    seedSchedule()
    const db = getDatabase(), app = appFor('alice')
    db.insert(scheduleRuns).values({ id: 'execution', organizationId: 'org-a', scheduleId: 'sched-1', triggerKey: 'trigger', status: 'running', queuedAt: new Date().toISOString(), runtimeRunId: 'actual-run' }).run()
    const history = await (await app.request('/api/schedules/sched-1/runs')).json() as any
    expect(history.items).toMatchObject([{ status: 'running', runtime_run_id: 'actual-run' }])
    expect((await app.request('/api/schedules/sched-1', { ...jsonInit({ room_id: 'room-elsewhere' }), method: 'PATCH' })).status).toBe(403)
    expect((await app.request('/api/schedules/sched-1', { ...jsonInit({ agent_id: '' }), method: 'PATCH' })).status).toBe(409)
    expect((await app.request('/api/schedules/sched-1', { method: 'DELETE' })).status).toBe(409)
    db.update(scheduleRuns).set({ status: 'completed', resultText: '已完成。' }).run()
    expect((await app.request('/api/schedules/sched-1', { method: 'DELETE' })).status).toBe(200)
    expect(db.select().from(scheduleRuns).all()).toHaveLength(0)
  })
  it('validates cron expressions and timezones, and computes the first next_run_at', async () => {
    const app = appFor('alice')
    const badCron = await app.request('/api/schedules', jsonInit({ name: 'x', cron_expression: 'not cron' }))
    expect(badCron.status).toBe(422)
    const badTz = await app.request('/api/schedules', jsonInit({ name: 'x', cron_expression: '0 9 * * *', timezone: 'Mars/Olympus' }))
    expect(badTz.status).toBe(422)

    const created = await (await app.request('/api/schedules', jsonInit({
      name: '每日汇报', cron_expression: '0 9 * * *', timezone: 'Asia/Shanghai',
      agent_id: 'alice-agent', prompt: '汇总进展',
    }))).json() as any
    expect(created.id).toBeTruthy()
    expect(created.next_run_at).toBeTruthy()
    expect(created.timezone).toBe('Asia/Shanghai')
  })

  it('scopes lists to the owner and clears next_run_at when toggled off', async () => {
    const app = appFor('alice')
    await app.request('/api/schedules', jsonInit({ name: 'a', cron_expression: '0 9 * * *' }))
    const list = await (await app.request('/api/schedules')).json() as any
    expect(list.items).toHaveLength(1)

    const toggled = await (await app.request(`/api/schedules/${list.items[0].id}/toggle`, { method: 'POST' })).json() as any
    expect(toggled.enabled).toBe(false)
    expect(toggled.next_run_at).toBeNull()
  })

  it('rejects binding another user agent', async () => {
    const app = appFor('alice')
    const response = await app.request('/api/schedules', jsonInit({
      name: 'x', cron_expression: '0 9 * * *', agent_id: 'bob-agent',
    }))
    expect(response.status).toBe(403)
  })

  it('rejects rooms the user cannot access', async () => {
    const app = appFor('alice')
    const response = await app.request('/api/schedules', jsonInit({
      name: 'x', cron_expression: '0 9 * * *', agent_id: 'alice-agent', room_id: 'room-elsewhere',
    }))
    expect(response.status).toBe(403)
  })

  it('accepts rooms where the user is an active member', async () => {
    const now = new Date().toISOString()
    const db = getDatabase()
    db.insert(workspaces).values({ id: 'ws-1', organizationId: 'org-a', slug: 'ws1', name: 'WS', kind: 'project', visibility: 'organization', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRooms).values({ id: 'room-1', organizationId: 'org-a', workspaceId: 'ws-1', name: '项目群', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values({ id: 'm1', organizationId: 'org-a', roomId: 'room-1', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }).run()
    const app = appFor('alice')
    const response = await app.request('/api/schedules', jsonInit({
      name: 'x', cron_expression: '0 9 * * *', agent_id: 'alice-agent', room_id: 'room-1',
    }))
    expect(response.status).toBe(201)
    db.insert(teamRoomMembers).values({ id: 'bob-member', organizationId: 'org-a', roomId: 'room-1', subjectType: 'user', subjectId: '2', role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }).run()
    db.insert(users).values({ id: 2, publicId: 'pub-bob', username: 'bob', email: 'bob@local.synbeat', role: 'user', status: 'active', passwordHash: 'x', createdAt: now }).run()
    db.insert(memberships).values({ id: 'membership-bob', organizationId: 'org-a', userId: 2, role: 'member', status: 'active', createdAt: now }).run()
    const bob = appFor('bob'), created = await response.json() as any
    const shared = await (await bob.request('/api/schedules?room_id=room-1')).json() as any
    expect(shared.items).toMatchObject([{ id: created.id, can_manage: false }])
    expect((await bob.request(`/api/schedules/${created.id}/runs`)).status).toBe(200)
    expect((await bob.request(`/api/schedules/${created.id}/toggle`, { method: 'POST' })).status).toBe(404)
    db.delete(teamRoomMembers).where(eq(teamRoomMembers.id, 'bob-member')).run()
    expect((await bob.request(`/api/schedules/${created.id}/runs`)).status).toBe(404)
  })
})

describe('schedule runner', () => {
  it.each(['consent','mode'])('does not change the original private execution authorization (%s changed)',async(changed)=>{
    seedSchedule({sessionId:'original-chat',consentId:'original-consent',executionMode:'cloud_loop',createdByAgentId:'alice-agent'})
    const {fetchImpl,calls}=fakeFetch([
      url=>url.endsWith('/sessions')?jsonResponse({items:[{id:'original-chat',scope:'private',execution_kind:'hub-loop'}]}):null,
      url=>url.endsWith('/execution')?jsonResponse({binding:{enabled:true,consent_id:changed==='consent'?'replacement':'original-consent',execution_mode:changed==='mode'?'device_loop':'cloud_loop'}}):null,
    ])
    await fireSchedule('sched-1',{fetchImpl})
    expect(calls.some(call=>call.method==='POST')).toBe(false)
    expect(getDatabase().select().from(scheduleRuns).get()).toMatchObject({status:'failed',error:expect.stringContaining('原执行授权已变化')})
  })
  it('fires a private schedule in its bound Hub conversation and records the exact task outcome', async () => {
    seedSchedule({ sessionId: 'original-chat' })
    const { fetchImpl, calls } = fakeFetch([
      url => url.endsWith('/sessions') ? jsonResponse({ items: [
        { id: 'newer-chat', scope: 'private', execution_kind: 'hub-loop', created_at: '2026-11-02' },
        { id: 'original-chat', scope: 'private', execution_kind: 'hub-loop', created_at: '2026-11-01' },
      ] }) : null,
      url => url.endsWith('/original-chat/execution') ? jsonResponse({ binding: { enabled: true, consent_id: 'existing-consent' } }) : null,
      url => url.endsWith('/original-chat/execution/tasks') ? jsonResponse({ id: 'cloud-run', session_id: 'original-chat', state: 'running' }) : null,
      url => url.endsWith('/original-chat/execution/tasks/cloud-run/events')
        ? new Response('event: run.completed\ndata: {"id":"cloud-run","state":"completed","snapshot":{"output":"过程","final_text":"日报结果。"}}\n\n') : null,
    ])
    await fireSchedule('sched-1', { fetchImpl, triggerKey: 'once' })
    await fireSchedule('sched-1', { fetchImpl, triggerKey: 'once' })
    const submits = calls.filter(({ method }) => method === 'POST')
    expect(submits).toHaveLength(1)
    expect(JSON.parse(submits[0].body!)).toMatchObject({
      request_id: expect.stringMatching(/^schedule:/), expected_consent_id: 'existing-consent', message: '请汇总今天的工作进展。',
    })
    expect(getDatabase().select().from(scheduleRuns).all()).toMatchObject([
      { status: 'completed', runtimeRunId: 'cloud-run', sessionId: 'original-chat', resultText: '日报结果。' },
    ])
  })

  it('keeps a deleted target from falling back to another private conversation', async () => {
    seedSchedule({ sessionId: 'deleted-chat' })
    const { fetchImpl, calls } = fakeFetch([
      url => url.endsWith('/sessions') ? jsonResponse({ items: [{ id: 'newer-chat', scope: 'private', execution_kind: 'hub-loop' }] }) : null,
    ])
    await fireSchedule('sched-1', { fetchImpl })
    expect(calls).toHaveLength(1)
    expect(getDatabase().select().from(scheduleRuns).all()).toMatchObject([
      { status: 'failed', error: expect.stringContaining('绑定的私人会话不可用') },
    ])
  })

  it('recovers a known completed Runtime and only its organization-scoped reply', () => {
    seedSchedule()
    const db = getDatabase(), now = new Date().toISOString()
    db.insert(runs).values({ id: 'finished-runtime', organizationId: 'org-a', sessionId: 'session', state: 'completed', endedAt: now }).run()
    db.insert(messages).values([{ organizationId: 'org-a', runId: 'finished-runtime', role: 'assistant', content: '真实结果。' }, { organizationId: 'other-org', runId: 'finished-runtime', role: 'assistant', content: '不可读的结果。' }]).run()
    db.insert(scheduleRuns).values({ id: 'recoverable', organizationId: 'org-a', scheduleId: 'sched-1', triggerKey: 'trigger', status: 'running', runtimeRunId: 'finished-runtime', queuedAt: now }).run()
    recoverScheduleRuns()
    expect(db.select().from(scheduleRuns).get()).toMatchObject({ status: 'completed', resultText: '真实结果。', error: null, completedAt: now })
  })
  it('marks empty HTTP 200 streams interrupted instead of completed and recovers without replay', async () => {
    seedSchedule({sessionId:'session'})
    const { fetchImpl } = fakeFetch([
      url => url.endsWith('/sessions') ? jsonResponse({ items: [{id:'session',scope:'private',execution_kind:'hub-loop'}] }) : null,
      url => url.endsWith('/execution') ? jsonResponse({binding:{enabled:true,consent_id:'consent'}}) : null,
      url => url.endsWith('/execution/tasks') ? jsonResponse({id:'task',session_id:'session'}) : null,
      url => url.endsWith('/events') ? new Response('') : null,
    ])
    await fireSchedule('sched-1', { fetchImpl })
    const db = getDatabase()
    expect(db.select().from(scheduleRuns).all()).toMatchObject([{ status: 'interrupted' }])
    expect(db.select().from(events).where(eq(events.action, 'schedule.fired')).all()).toHaveLength(0)
    db.insert(scheduleRuns).values({ id: 'stale', organizationId: 'org-a', scheduleId: 'sched-1', triggerKey: 'next', status: 'running', queuedAt: new Date().toISOString() }).run()
    recoverScheduleRuns()
    expect(db.select().from(scheduleRuns).where(eq(scheduleRuns.id, 'stale')).get()).toMatchObject({ status: 'interrupted', error: expect.stringContaining('未自动重放') })
  })

  it('deduplicates a firing key and skips overlapping executions of the same schedule', async () => {
    seedSchedule({ roomId: 'room-1' })
    const db = getDatabase()
    db.insert(scheduleRuns).values({ id: 'active', organizationId: 'org-a', scheduleId: 'sched-1', triggerKey: 'previous', status: 'running', queuedAt: new Date().toISOString() }).run()
    const { fetchImpl, calls } = fakeFetch([])
    await fireSchedule('sched-1', { fetchImpl, triggerKey: 'current' })
    await fireSchedule('sched-1', { fetchImpl, triggerKey: 'current' })
    expect(calls).toHaveLength(0)
    expect(db.select().from(scheduleRuns).all().map(run => run.status)).toEqual(['running', 'skipped'])
  })
  it('restores one queued group firing without submitting a duplicate turn', async () => {
    seedRoom();seedSchedule({roomId:'room-1'})
    const db=getDatabase()
    db.insert(scheduleRuns).values({id:'queued-firing',organizationId:'org-a',scheduleId:'sched-1',triggerKey:'occurrence',status:'queued',queuedAt:new Date().toISOString()}).run()
    recoverScheduleRuns()
    await sweepOnce();await sweepOnce();recoverScheduleRuns()
    const firing=db.select().from(scheduleRuns).get()!
    expect(firing).toMatchObject({status:'queued',roomJobId:expect.any(String)})
    expect(db.select().from(teamRoomAgentJobs).all()).toHaveLength(1)
    db.update(teamRoomAgentJobs).set({status:'completed',startedAt:new Date().toISOString(),completedAt:new Date().toISOString()}).run()
    recoverScheduleRuns()
    expect(db.select().from(scheduleRuns).get()?.status).toBe('completed')
  })
  it('computes timezone-aware next runs', () => {
    const from = new Date('2026-09-17T00:00:00Z')
    expect(computeNextRun('0 9 * * *', 'Asia/Shanghai', from)).toBe('2026-09-17T01:00:00.000Z')
    expect(computeNextRun('not cron', 'UTC', from)).toBeNull()
  })

  it('claims due schedules once and does not refire immediately', async () => {
    seedSchedule({ nextRunAt: new Date(Date.now() - 60_000).toISOString() })
    const { fetchImpl } = fakeFetch([
      (url) => url.includes('/organizations/current/workspaces')
        ? jsonResponse({ items: [{ id: 'ws-personal', kind: 'personal', relationship: 'personal', status: 'active' }] }) : null,
      (url, init) => url.endsWith('/sessions') && (!init?.method || init?.method === 'GET')
        ? jsonResponse({ items: [] }) : null,
      (url) => url.includes('/tasks/self') ? jsonResponse({ id: 'task-1' }) : null,
      (url, init) => init?.method === 'POST' && /\/agents\/.+\/sessions$/.test(url)
        ? jsonResponse({ system_session_id: 'sess-1', workspace_id: 'ws-personal' }, 201) : null,
      (url, init) => init?.method === 'POST' && url.includes('/submit') ? successStream() : null,
    ])
    const first = await sweepOnce({ fetchImpl })
    expect(first.fired).toBe(1)
    await Promise.all(first.settled)

    const row = getDatabase().select().from(schedules).where(eq(schedules.id, 'sched-1')).get()!
    expect(getDatabase().select().from(scheduleRuns).all()).toMatchObject([{ status: 'completed', runtimeRunId: 'runtime-1', sessionId: 'sess-1', resultText: '已整理日报。' }])
    expect(row.lastRunAt).toBeTruthy()
    expect(Date.parse(row.nextRunAt!)).toBeGreaterThan(Date.now() - 1000)
    // The next occurrence is in the future, so a second sweep must not fire.
    const second = await sweepOnce({ fetchImpl })
    expect(second.fired).toBe(0)
    expect(getDatabase().select().from(events).where(eq(events.action, 'schedule.fired')).all()).toHaveLength(1)
  })

  it('puts room-bound schedules in the authorized room queue with their prompt snapshot', async () => {
    seedRoom();seedSchedule({roomId:'room-1'})
    const {fetchImpl,calls}=fakeFetch([])
    await fireSchedule('sched-1',{fetchImpl,triggerKey:'tick'})
    const db=getDatabase(),job=db.select().from(teamRoomAgentJobs).get()!
    expect(calls).toHaveLength(0)
    expect(job).toMatchObject({workspaceId:'ws-room',agentId:'alice-agent',requestedByUserId:1,status:'queued'})
    const trigger=db.select().from(teamRoomMessages).get()!
    expect(JSON.parse(trigger.metadataJson)).toMatchObject({event:'schedule_trigger',content:'请汇总今天的工作进展。'})
    expect(db.select().from(scheduleRuns).get()).toMatchObject({status:'queued',roomJobId:job.id})
  })

  it('creates a private session via self-task when none exists', async () => {
    seedSchedule({ nextRunAt: new Date(Date.now() - 60_000).toISOString() })
    const { fetchImpl, calls } = fakeFetch([
      (url) => url.includes('/organizations/current/workspaces')
        ? jsonResponse({ items: [{ id: 'ws-personal', kind: 'personal', relationship: 'personal', status: 'active' }] }) : null,
      (url, init) => url.endsWith('/sessions') && (!init?.method || init?.method === 'GET')
        ? jsonResponse({ items: [] }) : null,
      (url) => url.includes('/tasks/self') ? jsonResponse({ id: 'task-1' }) : null,
      (url, init) => init?.method === 'POST' && /\/agents\/.+\/sessions$/.test(url)
        ? jsonResponse({ system_session_id: 'sess-2', workspace_id: 'ws-personal' }, 201) : null,
      (url, init) => init?.method === 'POST' && url.includes('/submit') ? successStream() : null,
    ])
    await fireSchedule('sched-1', { fetchImpl, baseUrl: 'http://hub.test' })
    expect(calls.some((call) => call.url.includes('/tasks/self'))).toBe(true)
    const create = calls.find((call) => /\/agents\/.+\/sessions$/.test(call.url) && call.method === 'POST')!
    expect(JSON.parse(create.body!).task_id).toBe('task-1')
    expect(getDatabase().select().from(events).where(eq(events.action, 'schedule.fired')).all()).toHaveLength(1)
  })

  it('records a failure event when the submit pipeline rejects', async () => {
    seedSchedule({ nextRunAt: new Date(Date.now() - 60_000).toISOString() })
    const { fetchImpl } = fakeFetch([
      (url, init) => url.endsWith('/sessions') && (!init?.method || init?.method === 'GET')
        ? jsonResponse({ detail: 'boom' }, 401) : null,
    ])
    await fireSchedule('sched-1', { fetchImpl, baseUrl: 'http://hub.test' })
    const failed = getDatabase().select().from(events).where(eq(events.action, 'schedule.failed')).all()
    expect(failed).toHaveLength(1)
    expect(failed[0].payloadJson).toContain('401')
  })
})
