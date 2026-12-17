import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { agents, artifacts, closeDatabase, getDatabase, HttpError, initDatabase, llmProviders, memberships, pipelineRuns, runs, runGrants, teamRoomAgentJobs, teamRoomMembers, teamRoomMessages, teamRooms, tasks, users, workItems, workspaceMembers, workspaces, workstations } from '@synbeat/core'
import { remoteToolCallJson, type RemoteToolCall, type RemoteToolResult } from '@synbeat/types'
import { encodeRunGrantCapability } from '@synbeat/security'
import roomRouter from './rooms.js'
import taskRouter from './tasks.js'
import { createEgressRoutes } from './egress.js'
import { createSessionRoutes } from './sessions.js'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { sweepRoomAgentJobs } from '../roomAgentRunner.js'
import { RoomWorkService } from '../services/roomWorkService.js'
import { relayToAgent } from '../services/roomRelayService.js'
import { getBlobBackend } from '../storage/blobStore.js'
import * as execution from '../services/agentExecutionService.js'
import { roomAgentDir, roomSharedDir, workspaceDir } from '../workspacePaths.js'
import { publishWorkDelivery } from '../services/workDeliveryService.js'
import { recoverHumanSelfWorkRework } from '../services/selfWorkService.js'
import { CloudSandboxService } from '../services/cloudSandboxService.js'
import { MockSandboxProvider } from '../worker/mockSandboxProvider.js'
import { SandboxOrchestratorService } from '../services/sandboxOrchestratorService.js'
import type { SandboxLaunchSpec } from '../worker/sandboxProvider.js'
import { teamRoomMemoryProposals, getRawDatabase } from '@synbeat/core'
import { schedules, scheduleRuns } from '@synbeat/core'
import { fireSchedule } from '../scheduleRunner.js'

let root = ''
const user = (id = 1) => ({ id, publicId: `u${id}`, username: id === 1 ? 'alice' : 'bob', role: 'user', __jwtPayload: { org_id: 'org' }, __membership: { organizationId: 'org', role: 'member' } } as any)
function app(id = 1, sandbox?: CloudSandboxService) {
  const a = new Hono()
  a.onError((error, c) => c.json({ detail: error.message }, error instanceof HttpError ? error.statusCode as 400 : 500))
  a.use('*', async(c, next) => { c.set('user', user(id)); await next() })
  a.route('/api/hub/rooms', roomRouter); a.route('/api/hub/tasks', taskRouter)
  a.route('/api/agents', createSessionRoutes(new HubDatabaseAdapter(getDatabase(), 'org'), sandbox))
  return a
}
const post = (a: Hono, path: string, body: unknown) => a.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const create = (actor = 'chief') => post(app(), '/api/hub/rooms/room/work-items', { create: { title: '会议记录模版', description: '整理讨论，给出可定期更新的模版。', actor_agent: actor } })
const loopback = (a = app()) => ({ baseUrl: 'http://test', fetchImpl: (async(input: RequestInfo | URL, init?: RequestInit) => a.request(new URL(String(input)).pathname + new URL(String(input)).search, init)) as typeof fetch })
function model(text = '# 会议记录模版\n\n日期、议题、决定、负责人、下一步。') {
  return vi.spyOn(execution, 'prepareAgentExecution').mockResolvedValue({ session: { type: 'pi', id: 'fixture' }, source: 'pi', submit: () => ({ runId: 'fixture', events: (async function* () { yield { type: 'text_delta', source: 'pi', runId: 'fixture', delta: text }; yield { type: 'run.completed', source: 'pi', runId: 'fixture' } })(), result: Promise.resolve({ outputText: text }), cancel: vi.fn() }) } as any)
}

async function roomHubFixture(steps: Array<{name: string; input: Record<string, unknown>} | string | (() => void)>, publicNetwork = false, harnessKind = 'pi') {
  const db = getDatabase(), image = `fixture@sha256:${'a'.repeat(64)}`
  vi.stubEnv('SYNBEAT_RUNTIME_EXECUTION_MODE', 'sandbox'); vi.stubEnv('SYNBEAT_RUNTIME_IMAGE', image)
  vi.stubEnv('SYNBEAT_SANDBOX_MODEL_NETWORK', 'fixture'); vi.stubEnv('SYNBEAT_MODEL_GATEWAY_URL', 'http://127.0.0.1')
  if (publicNetwork) {
    vi.stubEnv('SYNBEAT_SANDBOX_PUBLIC_NETWORK','true'); vi.stubEnv('SYNBEAT_SANDBOX_GATEWAY_CONTAINER','gateway')
    vi.stubEnv('SYNBEAT_MODEL_GATEWAY_URL','https://gateway.example'); vi.stubEnv('SYNBEAT_MODEL_GATEWAY_CA_CERT','/fixture/ca.pem')
  }
  const requests: string[] = []
  const server = createServer(async (request, response) => {
    let body = ''; for await (const bytes of request) body += bytes
    const step = steps[requests.length]; requests.push(body)
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (typeof step === 'function') { response.flushHeaders(); step(); return }
    const tool = typeof step === 'object' ? step : undefined
    const send = (type: string, fields: Record<string, unknown>) => response.write(`event: ${type}\ndata: ${JSON.stringify({type, ...fields})}\n\n`)
    send('message_start', { message:{id:`msg-${requests.length}`,type:'message',role:'assistant',model:'fixture',content:[],stop_reason:null,usage:{input_tokens:1,output_tokens:0}} })
    send('content_block_start', { index:0, content_block:tool ? { type:'tool_use', id:`tool-${requests.length}`, name:tool.name, input:{} } : { type:'text', text:'' } })
    send('content_block_delta', { index:0, delta:tool ? { type:'input_json_delta', partial_json:JSON.stringify(tool.input) } : {type:'text_delta',text:step || 'Fixture complete.'} })
    send('content_block_stop', {index:0}); send('message_delta', {delta:{stop_reason:tool ? 'tool_use' : 'end_turn'},usage:{output_tokens:1}}); send('message_stop', {}); response.end()
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  db.insert(llmProviders).values({ id:'fixture',organizationId:'org',userId:2,name:'Fixture',kind:'anthropic',apiKey:'test-only',
    baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}`, modelsJson:'["fixture"]', enabled:true }).run()
  db.update(agents).set({harnessKind,llmProvider:'fixture',llmModel:'fixture',harnessConfigJson:'{"permissionMode":"accept_edits"}'}).run()
  const launches: SandboxLaunchSpec[] = []
  const provider = new class extends MockSandboxProvider {
    override async launch(id: string, spec: SandboxLaunchSpec) {
      launches.push(spec)
      const handle = await super.launch(id, spec)
      return {...handle,connectTools:async () => ({authorize:async () => {},deauthorize:async () => {},close:async () => {}, execute:async (call: RemoteToolCall): Promise<RemoteToolResult> => {
        const op = call.operation
        const receipt = { version:1 as const, id:call.id, digest:createHash('sha256').update(remoteToolCallJson(call)).digest('hex') }
        if (op.operation === 'read' && op.path === '/team/source.txt') return {...receipt,status:'completed',output:readFileSync(join(spec.teamWorkspaceSource!,'source.txt'),'utf8')}
        if (op.operation === 'write' && op.path === 'report.txt') {
          writeFileSync(join(spec.workspaceSource, 'report.txt'), op.content)
          return {...receipt,status:'completed',output:'Saved report.txt'}
        }
        return {...receipt,status:'denied',error:'Unexpected operation'}
      }})}
    }
  }
  const manager = new SandboxOrchestratorService(provider, db, {env:{}})
  const sandbox = new CloudSandboxService({enabled:true,manager,image})
  const a = app(1,sandbox)
  a.route('/test/egress',createEgressRoutes())
  return { a, requests, launches, sweep:async () => { const sweep = await sweepRoomAgentJobs(loopback(a)); await Promise.all(sweep.settled) },
    close:async () => { await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }) } }
}
beforeEach(() => {
  closeDatabase(); const db = initDatabase(':memory:'); root = mkdtempSync(join(tmpdir(), 'ax-room-work-'))
  vi.stubEnv('SYNBEAT_WORKSPACE_DIR', join(root, 'workspaces')); vi.stubEnv('HUB_STORAGE_DIR', join(root, 'blobs')); vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', 'true')
  db.insert(users).values([1, 2].map(id => ({ id, publicId: `u${id}`, username: id === 1 ? 'alice' : 'bob', passwordHash: 'x' }))).run()
  db.insert(memberships).values([1, 2].map(id => ({ id: `m${id}`, organizationId: 'org', userId: id, role: 'member' as const }))).run()
  db.insert(workspaces).values({ id: 'ws', organizationId: 'org', slug: 'room', name: 'Room', visibility: 'organization', createdBy: 'alice' }).run()
  db.insert(agents).values(['chief', 'reviewer'].map(id => ({ id, organizationId: 'org', name: id, harnessKind: 'pi', createdBy: 'alice' }))).run()
  db.insert(teamRooms).values({ id: 'room', organizationId: 'org', workspaceId: 'ws', name: '循环', createdByUserId: 1, createdBy: 'alice', agentRelayEnabled: 1 }).run()
  const now = new Date().toISOString()
  db.insert(teamRoomMembers).values([{ id: 'owner', organizationId: 'org', roomId: 'room', subjectType: 'user', subjectId: '1', role: 'owner', addedBy: 'alice', joinedAt: now, updatedAt: now }, ...['chief', 'reviewer'].map(id => ({ id: `member-${id}`, organizationId: 'org', roomId: 'room', subjectType: 'agent' as const, subjectId: id, role: 'member' as const, addedBy: 'alice', joinedAt: now, updatedAt: now }))]).run()
})
afterEach(() => { vi.restoreAllMocks(); closeDatabase(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }) })

describe('explicit group assignment automatically executes', () => {
  it.each(['pi','dsh'])('%s creates a recurring schedule and completes a silent scheduled relay chain', async harness=>{
    const db=getDatabase()
    db.update(teamRooms).set({conversationKind:'agent_team',stewardAgentId:'chief',permissionMode:'accept_edits'}).run()
    const fixture=await roomHubFixture([
      {name:'manage_schedule',input:{action:'create',name:'Daily materials',instructions:'Check materials with the reviewer; notify only when something needs attention.',cron:'0 9 * * *',timezone:'Asia/Shanghai',ends_at:null,notification:'changes',reason:'The user requested a daily material check.'}},
      'Daily check scheduled.',
      {name:'send_to_agent',input:{to:'reviewer',intent:'request',content:'Review current materials and report the changes to me.'}},
      'Review requested.',
      {name:'send_to_agent',input:{to:'chief',intent:'result',content:'No changes or items needing attention.'}},
      'Review complete.',
      {name:'manage_schedule',input:{action:'complete',notify:false,summary:'No changes or items needing attention.'}},
      'Check completed silently.',
      {name:'manage_schedule',input:{action:'complete',notify:true,summary:'New material requires review.',message:'New material is available; please review it.'}},
      'This fallback must not replace the confirmed notification.',
    ],false,harness)
    try {
      expect((await post(fixture.a,'/api/hub/rooms/room/work-items',{create:{title:'Please check materials every day at 09:00 Shanghai time',actor_agent:'chief'}})).status).toBe(201)
      await fixture.sweep()
      const plan=db.select().from(schedules).get()!
      expect(plan).toMatchObject({agentId:'chief',roomId:'room',notificationMode:'changes',timezone:'Asia/Shanghai'})
      expect(fixture.requests[1]).toContain(plan.id)
      const before=db.select().from(teamRoomMessages).all().filter(row=>row.senderType==='agent' && JSON.parse(row.metadataJson||'{}').event!=='agent_relay').length
      const roomBefore=await (await fixture.a.request('/api/hub/rooms/room')).json() as any
      await fireSchedule(plan.id,{triggerKey:'fixture-time'})
      await fireSchedule(plan.id,{triggerKey:'fixture-time'})
      for(let step=0;step<3;step++) await fixture.sweep()
      expect(db.select().from(scheduleRuns).all()).toMatchObject([{status:'completed',resultText:'No changes or items needing attention.',roomJobId:expect.any(String)}])
      expect(db.select().from(teamRoomAgentJobs).all().map(job=>job.status)).toEqual(['completed','completed','completed','completed'])
      expect(db.select().from(teamRoomMessages).all().filter(row=>row.senderType==='agent' && JSON.parse(row.metadataJson||'{}').event!=='agent_relay')).toHaveLength(before)
      expect(fixture.requests[2]).toContain('这是用户安排的周期任务')
      expect(fixture.requests[6]).toContain('notify=true')
      const roomAfter=await (await fixture.a.request('/api/hub/rooms/room')).json() as any
      expect(roomAfter.unread_count).toBe(roomBefore.unread_count)
      expect(roomAfter.latest_message?.id).toBe(roomBefore.latest_message?.id)
      const relays=db.select().from(teamRoomMessages).all().filter(row=>JSON.parse(row.metadataJson||'{}').event==='agent_relay')
      expect(relays).toHaveLength(2)
      expect(relays.every(row=>JSON.parse(row.metadataJson||'{}').notification_mode==='changes')).toBe(true)
      await fireSchedule(plan.id,{triggerKey:'fixture-change'})
      await fixture.sweep()
      expect(db.select().from(scheduleRuns).all().map(run=>run.status)).toEqual(['completed','completed'])
      const replies=db.select().from(teamRoomMessages).all().filter(row=>row.senderType==='agent' && JSON.parse(row.metadataJson||'{}').event!=='agent_relay')
      expect(replies).toHaveLength(before+1)
      expect(replies.at(-1)?.body).toBe('New material is available; please review it.')
    } finally { await fixture.close() }
  },180_000)

  it('shows waiting for the provider instead of preparing while the first model request is pending', async () => {
    let reached!: () => void
    const modelReached = new Promise<void>(resolve => { reached = resolve })
    const fixture = await roomHubFixture([() => reached()])
    try {
      expect((await post(fixture.a,'/api/hub/rooms/room/work-items',{create:{title:'Check report',actor_agent:'chief'}})).status).toBe(201)
      const running = fixture.sweep()
      try {
        await Promise.race([modelReached,running.then(()=>{throw new Error('Run ended before the model request')})])
        await vi.waitFor(()=>expect(JSON.parse(getDatabase().select().from(teamRoomAgentJobs).get()!.progressJson).startup?.phase).toBe('waiting'))
      } finally {
        getDatabase().update(teamRoomMembers).set({status:'removed'}).where(eq(teamRoomMembers.id,'member-chief')).run()
        await fixture.close()
        await running
      }
    } finally { await fixture.close() }
  },60_000)

  it.each(['pi','dsh'])('%s shares reviewed space memory, schedules a follow-up and quotes the handoff sender', async harness => {
    const db = getDatabase()
    db.update(teamRooms).set({conversationKind:'agent_team',stewardAgentId:'chief',permissionMode:'accept_edits'}).run()
    writeFileSync(join(workspaceDir('ws'),'AGENTS.md'),'# Shared memory\n\nTeam reports use Chinese.\n')
    const fixture = await roomHubFixture([
      {name:'memory',input:{action:'recall',scope:'space'}},
      {name:'memory',input:{action:'remember',scope:'space',content:'review-approved-shared-rule',evidence:'The owner requested this convention.'}},
      {name:'manage_followup',input:{action:'create',title:'Check tomorrow',instructions:'Check the user-assigned report; notify if it needs attention.',due_at:new Date(Date.now()+86_400_000).toISOString()}},
      {name:'send_to_agent',input:{to:'reviewer',intent:'request',content:'Check the report and shared memory.'}},
      'Sent to the reviewer.',
      {name:'memory',input:{action:'recall',scope:'space'}},
      'Review complete.',
    ],false,harness)
    try {
      expect((await post(fixture.a,'/api/hub/rooms/room/work-items',{create:{title:'Review the report and check again tomorrow',actor_agent:'chief'}})).status).toBe(201)
      await fixture.sweep()
      expect(db.select().from(teamRoomAgentJobs).all().map(job=>job.status)).toEqual(['completed','queued'])
      expect(fixture.requests[0]).toContain('Team reports use Chinese.')
      expect(fixture.requests[1]).toContain('Team reports use Chinese.')
      expect(fixture.requests[0]).not.toContain('AGENTS.md')
      expect(fixture.requests[0]).toContain('host manages memory storage')
      const proposal = db.select().from(teamRoomMemoryProposals).get()!
      expect(proposal, JSON.stringify(JSON.parse(fixture.requests[2]).messages.at(-1))).toMatchObject({status:'draft',workspaceId:'ws'})
      expect(proposal.proposedContent).toContain('review-approved-shared-rule')
      expect(readFileSync(join(workspaceDir('ws'),'AGENTS.md'),'utf8')).not.toContain('review-approved-shared-rule')
      expect(getRawDatabase().prepare('SELECT agent_id,status FROM room_followups').get()).toMatchObject({agent_id:'chief',status:'pending'})
      expect((await post(fixture.a,`/api/hub/rooms/room/memory-proposals/${proposal.id}/apply`,{})).status).toBe(200)
      await fixture.sweep()
      expect(fixture.requests[5]).toContain('review-approved-shared-rule')
      expect(fixture.requests[6]).toContain('review-approved-shared-rule')
      const reviewer = db.select().from(teamRoomAgentJobs).all().find(job=>job.agentId==='reviewer')!
      const reply = db.select().from(teamRoomMessages).all().find(message=>message.senderId==='reviewer' && message.senderType==='agent')!
      expect(reviewer.status).toBe('completed')
      expect(reply.replyToMessageId).toBe(reviewer.messageId)
      const handoff = db.select().from(teamRoomMessages).where(eq(teamRoomMessages.id,reply.replyToMessageId!)).get()!
      expect(JSON.parse(handoff.metadataJson)).toMatchObject({event:'agent_relay',from_agent_id:'chief'})
    } finally { await fixture.close() }
  },120_000)

  it('executes a Team workflow through the room runtime and finishes only after human approval', async () => {
    const db = getDatabase(), now = new Date().toISOString()
    db.insert(workspaceMembers).values({ id: 'workflow-human', organizationId: 'org', workspaceId: 'ws', userId: 1, role: 'owner', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    const fixture = await roomHubFixture(['Research output.', 'Review output.', 'Combined report.', 'Revised report.'])
    try {
      const response = await post(fixture.a, '/api/hub/rooms/room/workflows', { title: 'Team workflow', request_id: 'integration-workflow-0001', graph: {
        stations: [
          { id: 'start', type: 'start', name: '开始' },
          { id: 'research', type: 'agent_task', name: '研究', actor_agent: 'chief', hint: '整理研究结果。' },
          { id: 'review', type: 'agent_task', name: '复核', actor_agent: 'reviewer', hint: '复核研究结果。' },
          { id: 'summary', type: 'agent_task', name: '汇总', actor_agent: 'chief', hint: '汇总研究与复核结论。' },
          { id: 'approval', type: 'approval_task', name: '人工验收', actor_user: 'alice', hint: '确认最终成果。' },
          { id: 'end', type: 'end', name: '完成' },
        ], edges: [['start','research'],['research','review'],['review','summary'],['summary','approval'],['approval','end']].map(([from,to]) => ({from,to})),
      } })
      expect(response.status, await response.clone().text()).toBe(201)
      await fixture.sweep(); await fixture.sweep(); await fixture.sweep(); await fixture.sweep()
      expect(db.select().from(teamRoomAgentJobs).all().map(job => job.status)).toEqual(['completed', 'completed', 'completed'])
      expect(fixture.requests[1]).toContain('Research output.')
      expect(fixture.requests[2]).toContain('Review output.')
      const approval = db.select().from(tasks).where(eq(tasks.stationId, 'approval')).get()!
      expect(approval.status).toBe('submitted')
      expect(db.select().from(pipelineRuns).get()?.status).toBe('running')
      const rejected = await post(fixture.a, `/api/hub/tasks/${approval.id}/reject`, { message: 'Add source references.' })
      expect(rejected.status, await rejected.clone().text()).toBe(200)
      const revision = (await rejected.json()).rework_task
      expect(revision.station_id).toBe('summary')
      expect(revision.round).toBe(2)
      expect((await post(fixture.a, `/api/hub/tasks/${revision.id}/claim`, { workstation_id: 'legacy-worker' })).status).toBe(409)
      await fixture.sweep(); await fixture.sweep()
      expect(fixture.requests[3]).toContain('Add source references.')
      const finalApproval = db.select().from(tasks).where(eq(tasks.stationId, 'approval')).all().find(item => item.round === 2)!
      expect(finalApproval.status).toBe('submitted')
      expect(finalApproval.message).toContain('Revised report.')
      const accepted = await post(fixture.a, `/api/hub/tasks/${finalApproval.id}/acknowledge`, {})
      expect(accepted.status, await accepted.clone().text()).toBe(200)
      expect(db.select().from(pipelineRuns).get()?.status).toBe('done')
      expect(db.select().from(artifacts).all()).toHaveLength(4)
      await fixture.sweep()
      expect(fixture.requests).toHaveLength(4)
    } finally { await fixture.close() }
  }, 45_000)

  it.each(['collaboration', 'agent_team'] as const)('runs a %s work assignment on Hub and publishes files to the group root', async kind => {
    const db = getDatabase()
    db.update(teamRooms).set({conversationKind:kind, stewardAgentId:kind === 'agent_team' ? 'chief' : null, permissionMode:'accept_edits'}).run()
    writeFileSync(join(roomSharedDir('ws'), 'source.txt'), 'Original group material')
    const fixture = await roomHubFixture([
      {name:'read',input:{path:'/team/source.txt'}},
      ...(kind === 'agent_team' ? [
        {name:'send_to_agent',input:{to:'reviewer',intent:'request',content:'Check the group proposal'}}, 'Sent for review.',
        {name:'send_to_agent',input:{to:'chief',intent:'result',content:'Review complete'}}, 'Returned to steward.',
      ] : []),
      {name:'write',input:{path:'report.txt',content:'Final group report'}}, 'The report is ready.',
    ])
    try {
      expect((await post(fixture.a, '/api/hub/rooms/room/work-items', {create:{title:'Group report',actor_agent:'chief'}})).status).toBe(201)
      await fixture.sweep()
      if (kind === 'agent_team') {
        expect(db.select().from(tasks).get()?.status).toBe('running')
        await fixture.sweep(); await fixture.sweep()
      }
      const jobs = db.select().from(teamRoomAgentJobs).all()
      expect(jobs.map(job => [job.agentId,job.status,JSON.parse(job.progressJson).execution_backend])).toEqual(
        (kind === 'agent_team' ? ['chief','reviewer','chief'] : ['chief']).map(agent => [agent,'completed','room-hub-loop']))
      expect(fixture.requests[1]).toContain('Original group material')
      const exposed = (index: number) => JSON.parse(fixture.requests[index]).tools.map(({name}: {name:string}) => name)
      expect(exposed(0)).not.toContain('delegate_tasks')
      expect(exposed(0)).toContain('memory')
      if (kind === 'agent_team') {
        expect(exposed(0)).toContain('manage_team')
        expect(exposed(3)).not.toContain('manage_team')
        expect(fixture.requests[5]).toContain('Review complete')
      }
      expect(db.select().from(tasks).get()?.status).toBe('submitted')
      const artifact = db.select().from(artifacts).get()!
      expect(JSON.parse(artifact.metadataJson).room_files.room.path).toBe('shared/report.txt')
      expect(readFileSync(join(roomSharedDir('ws'), 'report.txt'), 'utf8')).toBe('Final group report')
      expect(fixture.launches).toHaveLength(kind === 'agent_team' ? 2 : 1)
      for (const launch of fixture.launches) {
        expect(launch.workspaceSource).toBe(roomAgentDir('ws','chief'))
        expect(launch.teamWorkspaceSource).toBe(roomSharedDir('ws'))
        expect(launch.grant.payload).toMatchObject({harness:'tools-only',teamWorkspace:{mountPath:'/team'},toolExecution:{room:{roomId:'room'}}})
      }
      expect(db.select().from(runGrants).all().every(grant => grant.status === 'revoked')).toBe(true)
    } finally { await fixture.close() }
  }, 20_000)

  it('stops the Hub turn when its agent loses room membership before delivery', async () => {
    const db = getDatabase()
    let notifyModel: () => void
    const modelReached = new Promise<void>(resolve => { notifyModel = resolve })
    const fixture = await roomHubFixture([
      {name:'read',input:{path:'/team/source.txt'}},
      () => notifyModel(),
    ],true)
    try {
      writeFileSync(join(roomSharedDir('ws'), 'source.txt'), 'Original group material')
      expect((await post(fixture.a, '/api/hub/rooms/room/work-items', {create:{title:'Group report',actor_agent:'chief'}})).status).toBe(201)
      const running = fixture.sweep()
      try {
        await Promise.race([modelReached, running.then(() => { throw new Error('Room job ended before checking network authority.') })])
        const check = () => fixture.a.request('/test/egress/check',{method:'POST',headers:{Authorization:`Bearer ${encodeRunGrantCapability(fixture.launches[0]!.grant)}`}})
        expect((await check()).status).toBe(200)
        db.update(teamRoomMembers).set({status:'removed'}).where(eq(teamRoomMembers.id, 'member-chief')).run()
        expect((await check()).status).toBe(403)
      } finally {
        db.update(teamRoomMembers).set({status:'removed'}).where(eq(teamRoomMembers.id, 'member-chief')).run()
        await running
      }
      expect(db.select().from(teamRoomAgentJobs).get()?.status).toBe('cancelled')
      expect(db.select().from(runs).get()?.state).toBe('cancelled')
      expect(db.select().from(runGrants).get()?.status).toBe('revoked')
      expect(db.select().from(artifacts).all()).toHaveLength(0)
    } finally { await fixture.close() }
  }, 15_000)

  it('retains a successful delivery and durable notice when group file publication needs a retry', async () => {
    const a = app(), db = getDatabase()
    db.update(workspaces).set({ visibility: 'members' }).where(eq(workspaces.id, 'ws')).run()
    db.insert(workspaceMembers).values({ id: 'workspace-owner', organizationId: 'org', workspaceId: 'ws', userId: 1, role: 'owner', status: 'active', createdBy: 'alice' }).run()
    expect((await post(a, '/api/hub/rooms/room/work-items', { create: { title: '交付失败重试', actor_user: 'alice' } })).status).toBe(201)
    const task = db.select().from(tasks).get()!
    const shared = join(workspaceDir('ws'), 'shared')
    mkdirSync(shared, { recursive: true })
    symlinkSync(root, join(shared, 'report.md'), process.platform === 'win32' ? 'junction' : 'dir')
    const form = new FormData(); form.set('message', '成果已完成'); form.append('files', new File(['report'], 'report.md'))
    const response = await a.request(`/api/hub/tasks/${task.id}/submit`, { method: 'POST', body: form })
    expect(response.status).toBe(201)
    expect((await response.json()).publication_errors).toHaveLength(1)
    expect(db.select().from(tasks).get()!.status).toBe('submitted')
    const file = db.select().from(artifacts).get()!
    expect((await getBlobBackend().get(file.blobRef))?.toString()).toBe('report')
    expect(JSON.parse(file.metadataJson).room_files).toBeUndefined()
    const notice = db.select().from(teamRoomMessages).all().find(row => JSON.parse(row.metadataJson).event === 'work_delivered')!
    expect(notice.body).toContain('成果已完成'); expect(notice.body).toContain('部分成果尚未同步到群文件')
    unlinkSync(join(shared, 'report.md'))
    const retry = () => post(a, `/api/hub/rooms/room/artifacts/${file.id}/save`, {})
    const replies = await Promise.all([retry(), retry()])
    expect(replies.map(reply => reply.status).sort()).toEqual([200, 201])
    expect(await Promise.all(replies.map(reply => reply.json()))).toEqual([
      expect.objectContaining({ path: 'shared/report.md' }),
      expect.objectContaining({ path: 'shared/report.md' }),
    ])
    expect(readFileSync(join(shared, 'report.md'), 'utf8')).toBe('report')
    const notices = db.select().from(teamRoomMessages).all().filter(row => JSON.parse(row.metadataJson).event === 'work_delivered')
    expect(notices.map(row => row.id)).toEqual([notice.id])
    expect(notices[0].body).not.toContain('部分成果尚未同步到群文件')
    expect(JSON.parse(notices[0].metadataJson)).toMatchObject({ attachments: [{ path: 'shared/report.md' }], publication_errors: [] })
  })
  it('publishes multiple delivered files at the group files root once and keeps the group notice after acknowledgement', async () => {
    const a = app(), db = getDatabase()
    db.update(workspaces).set({ visibility: 'members' }).where(eq(workspaces.id, 'ws')).run()
    db.insert(workspaceMembers).values({ id: 'workspace-owner', organizationId: 'org', workspaceId: 'ws', userId: 1, role: 'owner', status: 'active', createdBy: 'alice' }).run()
    const created = await post(a, '/api/hub/rooms/room/work-items', { create: { title: '文件夹交付', actor_user: 'alice' } })
    expect(created.status).toBe(201)
    const task = db.select().from(tasks).get()!
    const invalid = new FormData()
    invalid.append('files', new File(['bad'], 'bad.txt')); invalid.set('paths', JSON.stringify(['../bad.txt']))
    expect((await a.request(`/api/hub/tasks/${task.id}/submit`, { method: 'POST', body: invalid })).status).toBe(422)
    expect(db.select().from(artifacts).all()).toHaveLength(0)
    const form = new FormData()
    form.set('message', '两份成果，请查收')
    form.append('files', new File(['# report'], 'report.md'))
    form.append('files', new File(['a,b'], 'report.md'))
    form.set('paths', JSON.stringify(['成果/report.md', '成果/data/report.md']))
    const response = await a.request(`/api/hub/tasks/${task.id}/submit`, { method: 'POST', body: form })
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({ status: 'submitted', publication_errors: [] })
    const delivered = db.select().from(artifacts).all()
    expect(delivered.map(file => file.name)).toEqual(['成果/report.md', '成果/data/report.md'])
    for (const [index, file] of delivered.entries()) {
      const saved = JSON.parse(file.metadataJson).room_files.room
      expect(saved.path).toBe(index === 0 ? 'shared/report.md' : 'shared/report-2.md')
      expect(readFileSync(join(workspaceDir(saved.workspace_id), saved.path), 'utf8')).toBe(index === 0 ? '# report' : 'a,b')
      const again = await post(a, `/api/hub/rooms/room/artifacts/${file.id}/save`, {})
      expect(again.status, await again.clone().text()).toBe(200)
      expect(await again.json()).toMatchObject({ path: saved.path })
    }
    await publishWorkDelivery('org', task.runId!, task.id, 'alice', '两份成果，请查收')
    const notices = db.select().from(teamRoomMessages).all().filter(row => JSON.parse(row.metadataJson).event === 'work_delivered')
    expect(notices).toHaveLength(1)
    expect(notices[0].body).toContain('两份成果，请查收')
    expect(JSON.parse(notices[0].metadataJson).attachments).toHaveLength(2)

    const rejected = await post(a, `/api/hub/tasks/${task.id}/reject`, { message: '请提交修订版' })
    expect(rejected.status).toBe(200)
    const { rework_task: rework } = await rejected.json()
    expect(rework).toMatchObject({ round: 2, status: 'running', to_user: 'alice', message: '请提交修订版' })
    expect((await post(a, `/api/hub/tasks/${task.id}/reject`, { message: '重复请求' })).status).toBe(409)
    // Simulate a round saved by the previous Hub version before this fix.
    db.update(tasks).set({ status: 'pending' }).where(eq(tasks.id, rework.id)).run()
    expect(recoverHumanSelfWorkRework()).toBe(1)
    expect(recoverHumanSelfWorkRework()).toBe(0)
    const revision = new FormData()
    revision.append('files', new File(['updated'], 'report.md'))
    expect((await a.request(`/api/hub/tasks/${rework.id}/submit`, { method: 'POST', body: revision })).status).toBe(201)
    expect(readFileSync(join(workspaceDir('ws'), 'shared', 'report-3.md'), 'utf8')).toBe('updated')
    expect((await post(a, `/api/hub/tasks/${rework.id}/acknowledge`, {})).status).toBe(200)
    expect(db.select().from(workItems).get()?.state).toBe('completed')
  })
  it('dispatches a reviewed rework round once with the modification reason', async () => {
    await create(); model('first delivery')
    const sweep = await sweepRoomAgentJobs(loopback()); await Promise.all(sweep.settled)
    const db = getDatabase(), original = db.select().from(tasks).get()!
    expect(original.status).toBe('submitted')
    expect((await post(app(2), `/api/hub/tasks/${original.id}/reject`, {message:'unauthorized'})).status).toBe(403)
    const response = await post(app(), `/api/hub/tasks/${original.id}/reject`, {message:'乙组改为7项，合计75%'})
    expect(response.status).toBe(200)
    const next = db.select().from(tasks).all().find(task => task.round === 2)!
    expect(next).toMatchObject({status:'pending',toAgent:'chief',message:'乙组改为7项，合计75%'})
    const job = db.select().from(teamRoomAgentJobs).all().find(job => job.taskId === next.id)!
    expect(job.status).toBe('queued')
    const prompt = db.select().from(teamRoomMessages).where(eq(teamRoomMessages.id,job.messageId)).get()!.metadataJson
    expect(prompt).toContain('乙组改为7项')
    expect((await post(app(), `/api/hub/tasks/${original.id}/reject`, {message:'repeat'})).status).toBe(409)
    expect(db.select().from(teamRoomAgentJobs).all()).toHaveLength(2)
    const again = await sweepRoomAgentJobs(loopback()); await Promise.all(again.settled)
    expect(db.select().from(tasks).where(eq(tasks.id,next.id)).get()!.status).toBe('submitted')
  })

  it.each(['completed', 'failed', 'empty'])('does not deliver an opening remark after tools (%s)', async outcome => {
    await create()
    const workspace = roomAgentDir('ws', 'chief')
    writeFileSync(join(workspace, 'previous.txt'), 'another task')
    vi.spyOn(execution, 'prepareAgentExecution').mockResolvedValue({ session: { type: 'pi', id: 'fixture' }, source: 'pi', submit: () => ({
      runId: 'fixture', events: (async function* () {
        yield { type: 'text_delta', source: 'pi', runId: 'fixture', delta: '我先开始处理。' }
        yield { type: 'tool_call', source: 'pi', runId: 'fixture', toolName: 'write', toolCallId: 'write1', arguments: '{}' }
        writeFileSync(join(workspace, 'result.py'), 'print(42)')
        yield { type: 'tool_result', source: 'pi', runId: 'fixture', toolName: 'write', toolCallId: 'write1', content: 'ok' }
        if (outcome === 'completed') yield { type: 'text_delta', source: 'pi', runId: 'fixture', delta: '最终结果已经生成。' }
        yield outcome === 'failed' ? { type: 'run.failed', source: 'pi', runId: 'fixture', message: 'output_truncated: incomplete' } : { type: 'run.completed', source: 'pi', runId: 'fixture' }
      })(), result: Promise.resolve(outcome === 'failed' ? { error: 'output_truncated: incomplete' } : {}), cancel: vi.fn(),
    }) } as any)
    const sweep = await sweepRoomAgentJobs(loopback()); await Promise.all(sweep.settled)
    const db = getDatabase(), task = db.select().from(tasks).get()!
    const replies = db.select().from(teamRoomMessages).where(eq(teamRoomMessages.senderType, 'agent')).all()
    if (outcome === 'completed') {
      expect(task.status).toBe('submitted'); expect(task.message).toBe('最终结果已经生成。')
      expect(replies[0].body).toBe('最终结果已经生成。')
      expect(db.select().from(artifacts).all().map(file => file.name)).toEqual(expect.arrayContaining(['result.py']))
      expect(db.select().from(artifacts).all().map(file => file.name)).not.toContain('previous.txt')
      expect((await getBlobBackend().get(task.deliverableRef!))?.toString()).toBe('print(42)')
    } else {
      expect(task.status).not.toBe('submitted'); expect(replies).toHaveLength(0)
      expect(db.select().from(artifacts).all()).toHaveLength(0)
      expect(db.select().from(runs).get()!.state).toBe('failed')
    }
  })
  it('enqueues immediately without a human receive or a Worker; the assigned requirement becomes a reviewable deliverable', async () => {
    const result = await create(); expect(result.status).toBe(201)
    const db = getDatabase(), task = db.select().from(tasks).get()!, job = db.select().from(teamRoomAgentJobs).get()!
    expect(task).toMatchObject({ status: 'pending', acceptedBy: 'alice', toAgent: 'chief' }); expect(job).toMatchObject({ taskId: task.id, status: 'queued', attempt: 0 })
    const prepared = model(), sweep = await sweepRoomAgentJobs(loopback()); await Promise.all(sweep.settled)
    expect(prepared).toHaveBeenCalledOnce()
    expect(db.select().from(tasks).get()).toMatchObject({ status: 'submitted', toAgent: 'chief', toUser: 'alice', message: expect.stringContaining('会议记录模版') })
    expect(db.select().from(pipelineRuns).get()!.status).toBe('running') // Human review is still required.
    expect(db.select().from(teamRoomAgentJobs).get()!.status).toBe('completed')
    expect(db.select().from(runs).get()!.taskId).toBe(task.id)
    expect(JSON.parse(db.select().from(runGrants).get()!.payloadJson).taskId).toBe(task.id)
    const artifact = db.select().from(artifacts).get()!
    expect((await getBlobBackend().get(artifact.blobRef))?.toString()).toContain('日期、议题、决定')
    const input = db.select().from(teamRoomMessages).where(eq(teamRoomMessages.id, job.messageId)).get()!
    expect(input.metadataJson).toContain('可定期更新')
    const reply = db.select().from(teamRoomMessages).where(eq(teamRoomMessages.senderType, 'agent')).get()!
    const notice = db.select().from(teamRoomMessages).all().find(row => JSON.parse(row.metadataJson).event === 'work_delivered')!
    expect(notice.body.replace(/\r\n?/g, '\n')).not.toContain(reply.body.trim())
    expect(notice.body).toContain('交付了工作')
    expect(JSON.parse(notice.metadataJson)).toMatchObject({ source_message_id: reply.id, attachments: [{ path: expect.stringContaining('shared/') }] })
  })
  it('rejects an out-of-room Agent before creating any work', async () => {
    getDatabase().insert(agents).values({ id: 'outside', organizationId: 'org', name: 'outside', harnessKind: 'pi', createdBy: 'alice' }).run()
    expect((await create('outside')).status).toBe(403)
    expect(getDatabase().select().from(workItems).all()).toHaveLength(0)
  })
  it('reuses a queued assignment on repeated start and never starts another member’s task', async () => {
    await create(); const db = getDatabase(), work = db.select().from(workItems).get()!
    expect((await post(app(), `/api/hub/rooms/room/work-items/${work.id}/execute`, {})).status).toBe(200)
    expect(db.select().from(teamRoomAgentJobs).all()).toHaveLength(1)
    expect((await post(app(2), `/api/hub/rooms/room/work-items/${work.id}/execute`, {})).status).toBe(403)
  })
  it('excludes automatically dispatched room work from independent Worker polling and claiming', async () => {
    await create(); const db = getDatabase(), task = db.select().from(tasks).get()!
    db.insert(workstations).values({ publicId: 'worker-public', workstationId: 'worker', organizationId: 'org', ownerUser: 'alice', ownerMembershipId: 'm1', approved: true, remoteDispatchEnabled: true, capabilitiesJson: '["agent.execute"]', createdAt: new Date().toISOString() }).run()
    const response = await app().request('/api/hub/tasks?workstation_id=worker')
    expect(response.status).toBe(200); expect((await response.json()).items).toHaveLength(0)
    expect((await post(app(), `/api/hub/tasks/${task.id}/claim`, { workstation_id: 'worker' })).status).toBe(409)
    expect(db.select().from(tasks).get()!.status).toBe('pending')
  })
  it('reports an unconfigured executor without a model call or a running task', async () => {
    vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', 'false'); await create(); const prepared = model()
    const sweep = await sweepRoomAgentJobs(loopback()); await Promise.all(sweep.settled)
    expect(prepared).not.toHaveBeenCalled()
    expect(getDatabase().select().from(tasks).get()!.status).toBe('pending')
    expect(getDatabase().select().from(teamRoomAgentJobs).get()).toMatchObject({ status: 'interrupted', attempt: 0, error: expect.stringContaining('受保护的执行环境') })
  })
  it('drops cancelled queued work without allocations', async () => {
    await create(); getDatabase().update(pipelineRuns).set({ status: 'cancelled' }).run()
    const prepared = model(), sweep = await sweepRoomAgentJobs(loopback()); await Promise.all(sweep.settled)
    expect(prepared).not.toHaveBeenCalled(); expect(getDatabase().select().from(teamRoomAgentJobs).get()!.status).toBe('cancelled')
  })
  it.each(['room-archived', 'agent-removed', 'assignee-changed', 'run-archived'])('revokes queued execution when %s', async kind => {
    await create(); const db = getDatabase()
    if (kind === 'room-archived') db.update(teamRooms).set({ status: 'archived' }).run()
    if (kind === 'agent-removed') db.update(teamRoomMembers).set({ status: 'removed' }).where(eq(teamRoomMembers.subjectId, 'chief')).run()
    if (kind === 'assignee-changed') db.update(tasks).set({ toUser: 'bob' }).run()
    if (kind === 'run-archived') db.update(pipelineRuns).set({ archivedAt: new Date().toISOString() }).run()
    const prepared = model(), sweep = await sweepRoomAgentJobs(loopback()); await Promise.all(sweep.settled)
    expect(prepared).not.toHaveBeenCalled(); expect(db.select().from(teamRoomAgentJobs).get()!.status).toBe('cancelled')
  })
  it('inherits the same task through relay; collaborators cannot submit intermediate work', async () => {
    await create(); const db = getDatabase(), job = db.select().from(teamRoomAgentJobs).get()!
    await new RoomWorkService().start(job)
    const next = await relayToAgent({ organizationId: 'org', roomId: 'room', fromAgentId: 'chief', requesterUserId: 1, toAgentRef: 'reviewer', intent: 'request', content: '检查模版', sourceMessageId: job.messageId, chainId: job.chainId!, hop: 0 })
    expect(next.ok).toBe(true); if (!next.ok) throw new Error(next.error)
    const reviewer = db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id, next.jobId!)).get()!
    expect(reviewer.taskId).toBe(job.taskId); expect(new RoomWorkService().canDeliver(job)).toBe(false); expect(new RoomWorkService().canDeliver(reviewer)).toBe(false)
    db.update(pipelineRuns).set({ status: 'cancelled' }).run()
    expect((await relayToAgent({ organizationId: 'org', roomId: 'room', fromAgentId: 'reviewer', requesterUserId: 1, toAgentRef: 'chief', intent: 'result', content: '旧结果不能再启动', sourceMessageId: next.messageId, chainId: job.chainId!, hop: 1 })).ok).toBe(false)
  })
  it('settles a fast root result after a slower collaborator closes, without publishing the initial request', async () => {
    await create(); const db = getDatabase(), first = db.select().from(teamRoomAgentJobs).get()!
    await new RoomWorkService().start(first)
    db.update(teamRoomAgentJobs).set({ status: 'completed' }).where(eq(teamRoomAgentJobs.id, first.id)).run()
    const now = new Date().toISOString()
    db.insert(teamRoomAgentJobs).values([{ ...first, id: 'review-job', agentId: 'reviewer', messageId: 'review-message', hop: 1, status: 'running', createdAt: now }, { ...first, id: 'final-job', messageId: 'final-message', hop: 2, status: 'completed', createdAt: now }]).run()
    expect(new RoomWorkService().deliveryCandidate(first)).toBeNull()
    db.update(teamRoomAgentJobs).set({ status: 'completed' }).where(eq(teamRoomAgentJobs.id, 'review-job')).run()
    expect(new RoomWorkService().deliveryCandidate(first)?.id).toBe('final-job')
    db.delete(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id, 'final-job')).run()
    expect(new RoomWorkService().deliveryCandidate(first)).toBeNull()
  })
  it('retries delivery after a connection failure without replaying the completed model or tools', async () => {
    await create(); const prepared = model(), real = loopback(), broken = { ...real, fetchImpl: (async(input: RequestInfo | URL, init?: RequestInit) => String(input).includes('/api/hub/tasks/') ? new Response('temporary', { status: 503 }) : real.fetchImpl(input, init)) as typeof fetch }
    const first = await sweepRoomAgentJobs(broken); await Promise.all(first.settled)
    const db = getDatabase(), job = db.select().from(teamRoomAgentJobs).get()!
    expect(job).toMatchObject({ status: 'interrupted', error: expect.stringContaining('已有结果') })
    expect((await post(app(), `/api/hub/rooms/room/agent-jobs/${job.id}/retry`, {})).status).toBe(202)
    const retry = await sweepRoomAgentJobs(real); await Promise.all(retry.settled)
    expect(prepared).toHaveBeenCalledOnce(); expect(db.select().from(tasks).get()!.status).toBe('submitted'); expect(db.select().from(artifacts).all()).toHaveLength(1)
  })
  it('stops a running assignment when its source work is cancelled', async () => {
    await create(); let finish!: () => void, started = false
    const done = new Promise<void>(resolve => { finish = resolve }), cancel = vi.fn(async() => { finish() })
    vi.spyOn(execution, 'prepareAgentExecution').mockResolvedValue({ session: { type: 'pi', id: 'fixture' }, source: 'pi', submit: () => { started = true; return { runId: 'fixture', events: (async function* () { await done; yield { type: 'run.cancelled', source: 'pi', runId: 'fixture' } })(), result: done.then(() => ({ error: 'cancelled' })), cancel } } } as any)
    const sweep = await sweepRoomAgentJobs(loopback()); await vi.waitFor(() => expect(started).toBe(true))
    getDatabase().update(pipelineRuns).set({ status: 'cancelled' }).run(); await Promise.all(sweep.settled)
    expect(cancel).toHaveBeenCalledOnce(); expect(getDatabase().select().from(artifacts).all()).toHaveLength(0)
    expect(getDatabase().select().from(teamRoomAgentJobs).get()!.status).toBe('cancelled')
  }, 5000)
})
