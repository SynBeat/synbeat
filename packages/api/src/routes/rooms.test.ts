import { officialAvatars } from '../assets/officialAvatars.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { agentPortableSkillBindings, agents, approvalRequests, artifacts, catalogItems, catalogVersions, closeDatabase, getDatabase, getRawDatabase, HttpError, initDatabase, llmProviders, memberships, messages as runtimeMessages, notifications, pipelineRuns, runGrants, runs as runtimeRuns, sessions, teamContacts, teamDirectMessages, teamRoomAgentJobs, teamRoomMembers, teamRoomMemoryProposals, teamRoomMessages, teamRoomWorkItems, teamRooms, users, workItems, workspaceMembers, workspaces } from '@synbeat/core'
import { Hono } from 'hono'
import { and, eq, sql } from 'drizzle-orm'
import { getApprovalService } from '@synbeat/harness'
import roomRouter from './rooms.js'
import directRouter from './direct.js'
import runtimeRouter from './runtime.js'
import { createSessionRoutes } from './sessions.js'
import { hasMention } from './rooms.js'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { setLlmFetchImpl } from '../services/llmCompletion.js'
import { wsHub } from '../ws/hub.js'
import { ExecutionNodeService } from '../services/executionNodeService.js'
import { reconcileRoomAgentJobs, sweepRoomAgentJobs } from '../roomAgentRunner.js'
import { requireRunPermission } from '../middleware/auth.js'
import { reapRunsOrphanedByRestart, runtimeLifecycle } from '../services/runtimeLifecycleService.js'
import { projectDirectory, roomAgentDir, workspaceDir } from '../workspacePaths.js'
import createWorkspaceRouter from './workspace.js'
import * as executionService from '../services/agentExecutionService.js'
import { CloudSandboxService } from '../services/cloudSandboxService.js'
import { RoomExecutionAdmission } from '../services/roomExecutionAdmission.js'

const now = '2026-09-10T00:00:00.000Z'

function appFor(userId: number, username: string) {
  const app = new Hono()
  app.onError((error, c) => c.json({ detail: error.message }, error instanceof HttpError ? error.statusCode as 404 : 500))
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, publicId: `user-${username}`, username, role: 'user', __jwtPayload: { org_id: 'org-a' }, __membership: { organizationId: 'org-a', role: 'member' } } as any)
    await next()
  })
  app.route('/api/hub/rooms', roomRouter)
  app.route('/api/hub/direct', directRouter)
  app.route('/api/hub/runtime', runtimeRouter)
  return app
}

describe('Team rooms', () => {
  let testDirectory = ''

  beforeEach(async () => {
    // Legacy native-backend scenarios opt in explicitly; production defaults do not.
    vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', 'true')
    testDirectory = mkdtempSync(join(tmpdir(), 'synbeat-room-test-'))
    process.env.SYNBEAT_WORKSPACE_DIR = testDirectory
    await initDatabase(':memory:')
    const db = getDatabase()
    db.insert(users).values([
      { id: 1, publicId: 'user-alice', username: 'alice', role: 'user', status: 'active', passwordHash: 'x', createdAt: now },
      { id: 2, publicId: 'user-bob', username: 'bob', role: 'user', status: 'active', passwordHash: 'x', createdAt: now },
    ]).run()
    db.insert(memberships).values([
      { id: 'membership-alice', organizationId: 'org-a', userId: 1, role: 'member', status: 'active', createdAt: now },
      { id: 'membership-bob', organizationId: 'org-a', userId: 2, role: 'member', status: 'active', createdAt: now },
    ]).run()
    db.insert(teamContacts).values({ id: 'contact-bob', organizationId: 'org-a', ownerUserId: 1, contactUserId: 2, createdAt: now }).run()
    db.insert(workspaces).values({ id: 'ws-a', organizationId: 'org-a', slug: 'a', name: 'A', kind: 'project', visibility: 'organization', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(agents).values({ id: 'agent-aero', organizationId: 'org-a', name: 'aero', harnessKind: 'pi', harnessConfigJson: '{}', llmProvider: null, llmModel: '', capabilitiesJson: '[]', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    closeDatabase()
    delete process.env.SYNBEAT_WORKSPACE_DIR
    if (testDirectory) rmSync(testDirectory, { recursive: true, force: true })
  })

  it('pages room history without gaps and reads only new messages after a cursor', async () => {
    nodeQueueFixture()
    const db = getDatabase()
    for(let sequence=2;sequence<=8;sequence++) db.insert(teamRoomMessages).values({id:`page-${sequence}`,organizationId:'org-a',roomId:'node-room',sequence,senderType:'human',senderId:'alice',body:`message ${sequence}`,metadataJson:'{}',createdAt:now}).run()
    const read = async(query:string) => {const response=await appFor(1,'alice').request(`/api/hub/rooms/node-room/messages${query}`);expect(response.status).toBe(200);return response.json()}
    const latest = await read('?limit=3')
    expect(latest.items.map((row:any)=>row.sequence)).toEqual([6,7,8]);expect(latest.has_more).toBe(true)
    const older = await read('?limit=3&before=6')
    expect(older.items.map((row:any)=>row.sequence)).toEqual([3,4,5])
    const delta = await read('?limit=2&after=5')
    expect(delta.items.map((row:any)=>row.sequence)).toEqual([6,7]);expect(delta.has_more).toBe(true)
    expect((await read('?limit=2&after=7')).items.map((row:any)=>row.sequence)).toEqual([8])
    expect((await read('')).items).toHaveLength(8)
    expect((await appFor(1,'alice').request('/api/hub/rooms/node-room/messages?limit=0')).status).toBe(422)
    expect((await appFor(1,'alice').request('/api/hub/rooms/node-room/messages?before=3&after=1')).status).toBe(422)
  })

  it('shows ownership and the real device, offline and server execution configuration to room members', async () => {
    const { node } = nodeQueueFixture()
    const read = async () => {
      const response = await appFor(1, 'alice').request('/api/hub/rooms/node-room/members')
      expect(response.status).toBe(200)
      return (await response.json()).items.find((item: any) => item.agent)?.agent
    }
    expect(await read()).toMatchObject({ createdBy: 'alice', roomExecution: { kind: 'desktop', location: 'Test device', state: 'online', configured: true } })
    getRawDatabase().prepare('UPDATE desktop_execution_nodes SET heartbeat_at=? WHERE id=?').run(now, node.id)
    expect((await read()).roomExecution).toMatchObject({ kind: 'desktop', state: 'offline' })
    getRawDatabase().prepare('UPDATE desktop_execution_bindings SET enabled=0').run()
    expect((await read()).roomExecution).toMatchObject({ kind: 'server', state: 'configured', configured: true })
    vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', 'false')
    expect((await read()).roomExecution).toMatchObject({ kind: 'unconfigured', configured: true })
    getRawDatabase().prepare('DELETE FROM desktop_execution_bindings').run()
    expect((await read()).roomExecution).toMatchObject({ kind: 'unconfigured', configured: false })
    const outsider = await appFor(2, 'bob').request('/api/hub/rooms/node-room/members')
    expect(outsider.status).toBe(403)
  })

  it('keeps explicit execution settings even when automatic binding arrives late', () => {
    const { service, node, user } = nodeQueueFixture()
    vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', 'false')
    service.bind(user, node, 'node-room', 'agent-aero', false)
    expect(service.bind(user, node, 'node-room', 'agent-aero', true, true)).toMatchObject({ skipped: true, enabled: false })
    expect(service.target('org-a', 'node-room', 'agent-aero')).toBeUndefined()
    getRawDatabase().prepare('DELETE FROM desktop_execution_bindings').run()
    vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', 'true')
    expect(service.bind(user, node, 'node-room', 'agent-aero', true, true)).toMatchObject({ skipped: true })
    expect(service.target('org-a', 'node-room', 'agent-aero')).toBeUndefined()
    vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', 'false')
    expect(service.bind(user, node, 'node-room', 'agent-aero', true, true)).toMatchObject({ enabled: true, node_id: node.id })
  })

  it('switches shared and owned cloud drafts without exposing other owners; saves text with conflict and active-run protection', async () => {
    const { db, queue } = nodeQueueFixture()
    db.update(workspaces).set({visibility:'members'}).where(eq(workspaces.id,'ws-a')).run()
    db.insert(workspaceMembers).values({id:'files-owner',organizationId:'org-a',workspaceId:'ws-a',userId:1,role:'owner',status:'active',createdBy:'alice',createdAt:now,updatedAt:now}).run()
    const app = appFor(1, 'alice'); app.route('/api/workspace', createWorkspaceRouter())
    const url = (id: string, suffix: string) => `/api/workspace/workspaces/${encodeURIComponent(id)}/files/${suffix}`
    const shared = 'group-shared:ws-a', draft = 'group-agent:ws-a:agent-aero'
    const options = async () => (await (await app.request('/api/workspace/rooms/node-room/file-spaces')).json()).items
    expect((await options()).map((item: any) => item.id)).toEqual([shared])
    expect(readdirSync(workspaceDir('ws-a')).some(name => name.includes('的工作区-'))).toBe(false)
    writeFileSync(join(roomAgentDir('ws-a', 'agent-aero'), 'draft.md'), 'original')
    expect((await options()).map((item: any) => item.id)).toEqual([shared, draft])
    const save = (id: string, content: string, expected_content = 'original') => app.request(url(id, 'content'), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'draft.md', content, expected_content }) })
    expect((await save(draft, 'edited')).status).toBe(200)
    expect(readFileSync(join(roomAgentDir('ws-a', 'agent-aero'), 'draft.md'), 'utf8')).toBe('edited')
    expect((await save(draft, 'stale')).status).toBe(409)
    expect((await app.request(url(shared, 'directory'))).status).toBe(200)
    expect((await app.request(url(shared, 'new'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'shared.md', content: 'shared' }) })).status).toBe(201)
    expect(existsSync(join(roomAgentDir('ws-a', 'agent-aero'), 'shared.md'))).toBe(false)
    const bob = appFor(2, 'bob'); bob.route('/api/workspace', createWorkspaceRouter())
    expect((await bob.request(url(shared, 'directory'))).status).toBe(403)
    db.insert(teamRoomMembers).values({ id:'bob-files',organizationId:'org-a',roomId:'node-room',subjectType:'user',subjectId:'2',role:'member',status:'active',addedByUserId:1,addedBy:'alice',joinedAt:now,updatedAt:now }).run()
    expect((await bob.request(url(draft, 'read')+'?path=draft.md')).status).toBe(403)
    queue('editing-run')
    db.update(teamRoomAgentJobs).set({ status:'running' }).where(eq(teamRoomAgentJobs.id,'editing-run')).run()
    expect((await options()).find((item:any)=>item.id===draft)).toMatchObject({ read_only:true,busy:true })
    expect((await save(draft, 'busy', 'edited')).status).toBe(409)
    expect((await app.request(url(draft, 'directory'), { method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path:'blocked'}) })).status).toBe(409)
  })

  it('shares current files without execution receipts; deduplicates content and numbers changed versions', async () => {
    const { db, queue } = nodeQueueFixture()
    queue('busy-share')
    db.update(workspaces).set({visibility:'members'}).where(eq(workspaces.id,'ws-a')).run()
    db.insert(workspaceMembers).values({id:'share-owner',organizationId:'org-a',workspaceId:'ws-a',userId:1,role:'owner',status:'active',createdBy:'alice',createdAt:now,updatedAt:now}).run()
    const app=appFor(1,'alice');app.route('/api/workspace',createWorkspaceRouter())
    const root=roomAgentDir('ws-a','agent-aero'),path=join(root,'manual.md')
    const share=(extra:object={path:'manual.md'})=>app.request('/api/workspace/rooms/node-room/files/share',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({workspace_id:'ws-a',agent_id:'agent-aero',...extra})})
    writeFileSync(path,'one')
    const response=await share();expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({published:1,items:[{path:'shared/aero/manual.md'}]})
    expect(await(await share()).json()).toMatchObject({published:0,items:[{path:'shared/aero/manual.md'}]})
    writeFileSync(path,'two')
    expect(await(await share()).json()).toMatchObject({published:1,items:[{path:'shared/aero/manual (2).md'}]})
    writeFileSync(path,'three')
    expect(await(await share()).json()).toMatchObject({published:1,items:[{path:'shared/aero/manual (3).md'}]})
    writeFileSync(path,'two')
    expect(await(await share()).json()).toMatchObject({published:0,items:[{path:'shared/aero/manual (2).md'}]})
    const bytes=Buffer.from([0,255,1,2]),file={path:'upload.png',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),data:bytes.toString('base64')}
    expect(await(await share({file})).json()).toMatchObject({published:1,items:[{path:'shared/aero/upload.png'}]})
    expect(readFileSync(join(workspaceDir('ws-a'),'shared/aero/upload.png'))).toEqual(bytes)
    expect(getRawDatabase().prepare('SELECT count(*) AS n FROM desktop_execution_runs').get()).toMatchObject({n:0})
    expect((await share({file:{...file,path:'../escape'}})).status).toBe(422)
    expect((await share({file:{...file,sha256:'bad'}})).status).toBe(422)
    expect((await share({workspace_id:'another-space',file})).status).toBe(403)
    expect(readFileSync(path,'utf8')).toBe('two')
    db.update(teamRoomAgentJobs).set({status:'running'}).where(eq(teamRoomAgentJobs.id,'busy-share')).run()
    expect((await share()).status).toBe(409)
  })

  function nodeQueueFixture() {
    const db=getDatabase()
    db.insert(teamRooms).values({id:'node-room',organizationId:'org-a',workspaceId:'ws-a',name:'Node',status:'active',createdByUserId:1,createdBy:'alice',createdAt:now,updatedAt:now}).run()
    db.insert(teamRoomMembers).values([
      {id:'node-owner',organizationId:'org-a',roomId:'node-room',subjectType:'user',subjectId:'1',role:'owner',status:'active',addedByUserId:1,addedBy:'alice',joinedAt:now,updatedAt:now},
      {id:'node-agent',organizationId:'org-a',roomId:'node-room',subjectType:'agent',subjectId:'agent-aero',role:'member',status:'active',addedByUserId:1,addedBy:'alice',joinedAt:now,updatedAt:now},
    ]).run()
    db.insert(teamRoomMessages).values({id:'node-message',organizationId:'org-a',roomId:'node-room',sequence:1,senderType:'human',senderId:'alice',body:'@aero task',threadKey:'general',metadataJson:'{}',createdAt:now}).run()
    const user={id:1,username:'alice',__jwtPayload:{org_id:'org-a'}} as any
    const service=new ExecutionNodeService(),registration=service.register(user,'desktop-11111111-1111-4111-8111-111111111111','Test device')
    const node=service.authenticate(user,registration.nodeId,registration.epoch,registration.token)
    service.bind(user,node,'node-room','agent-aero',true)
    let sequence=1
    const queue=(id:string,roomId='node-room',agentId='agent-aero')=>{
      db.insert(teamRoomMessages).values({id:`message:${id}`,organizationId:'org-a',roomId,sequence:++sequence,senderType:'human',senderId:'alice',body:'@aero task',threadKey:'general',metadataJson:'{}',createdAt:now}).run()
      db.insert(teamRoomAgentJobs).values({id,organizationId:'org-a',roomId,messageId:`message:${id}`,agentId,requestedByUserId:1,status:'queued',createdAt:now}).run()
    }
    return {db,service,node,user,queue}
  }

  it('blocks unconfigured group execution without invoking Hub tools or consuming a Run, slot or attempt',async()=>{
    vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', '')
    const {db,node,service,user,queue}=nodeQueueFixture()
    service.bind(user,node,'node-room','agent-aero',false)
    queue('unconfigured-job')
    const fetchImpl=vi.fn() as unknown as typeof fetch
    const sweep=await sweepRoomAgentJobs({fetchImpl})
    expect(sweep.claimed).toBe(0)
    expect(fetchImpl).not.toHaveBeenCalled()
    const job=db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id,'unconfigured-job')).get()!
    expect(job).toMatchObject({status:'interrupted',attempt:0,runId:null,startedAt:null,leaseOwner:null})
    expect(job.error).toContain('尚未配置受保护的执行环境')
    expect(JSON.parse(job.progressJson)).toMatchObject({execution_target:'server',execution_backend:'unconfigured'})
    expect(db.select().from(runtimeRuns).all()).toHaveLength(0)
    expect(getRawDatabase().prepare('SELECT * FROM room_execution_admissions').all()).toHaveLength(0)
  })

  it('still admits an authorized desktop without native Hub opt-in',async()=>{
    vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', '')
    const {db,queue}=nodeQueueFixture();queue('protected-job')
    const fetchImpl=vi.fn(async(url:any)=>String(url).endsWith('/submit')?new Response('event: run.completed\ndata: {}\n\n'):Response.json({system_session_id:'node-session'})) as unknown as typeof fetch
    const sweep=await sweepRoomAgentJobs({fetchImpl});await Promise.all(sweep.settled)
    expect(sweep.claimed).toBe(1)
    expect(JSON.parse(db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id,'protected-job')).get()!.progressJson).execution_backend).toBe('desktop-sandbox')
  })

  it('also rejects direct session submission before creating a native Run when no protected backend is configured',async()=>{
    vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', '')
    const {db,node,service,user}=nodeQueueFixture()
    service.bind(user,node,'node-room','agent-aero',false)
    const app=appFor(1,'alice')
    app.route('/api/agents',createSessionRoutes(new HubDatabaseAdapter(db)))
    const created=await app.request('/api/agents/agent-aero/sessions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({workspace_id:'ws-a',room_id:'node-room'})})
    expect(created.status).toBe(201)
    const session=await created.json() as {system_session_id:string}
    const response=await app.request(`/api/agents/agent-aero/sessions/${session.system_session_id}/submit`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:'hello'})})
    expect(response.status).toBe(503)
    expect(JSON.stringify(await response.json())).toContain('尚未配置受保护的执行环境')
    expect(db.select().from(runtimeRuns).all()).toHaveLength(0)
  })

  it('skips more than one page of offline tasks without consuming slots, attempts or creating Runs',async()=>{
    const {db,node,queue}=nodeQueueFixture()
    getRawDatabase().prepare("UPDATE desktop_execution_nodes SET heartbeat_at='2000-01-01T00:00:00Z' WHERE id=?").run(node.id)
    for(let i=0;i<205;i++)queue(`offline-${String(i).padStart(3,'0')}`)
    db.insert(agents).values({id:'cloud-agent',organizationId:'org-a',name:'Cloud',harnessKind:'pi',createdBy:'alice'}).run()
    queue('zz-cloud','node-room','cloud-agent')
    const fetchImpl=vi.fn(async(url:any)=>String(url).endsWith('/submit')?new Response('event: run.completed\ndata: {}\n\n',{headers:{'Content-Type':'text/event-stream'}}):Response.json({system_session_id:'cloud-session'})) as unknown as typeof fetch
    const first=await sweepRoomAgentJobs({fetchImpl,baseUrl:'http://localhost'})
    expect(first.claimed).toBe(0)
    const second=await sweepRoomAgentJobs({fetchImpl,baseUrl:'http://localhost'})
    expect(second.claimed).toBe(1);await Promise.all(second.settled)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    const offline=db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id,'offline-000')).get()!
    expect(offline).toMatchObject({status:'queued',attempt:0,runId:null,startedAt:null,leaseOwner:null})
    expect(JSON.parse(offline.progressJson)).toMatchObject({phase:'waiting_device',waiting_reason:'device_offline',execution_node_id:node.id})
    expect(db.select().from(runtimeRuns).all()).toHaveLength(0)
    expect(getRawDatabase().prepare('SELECT * FROM room_execution_admissions').all()).toHaveLength(0)
    expect((await appFor(1,'alice').request('/api/hub/rooms/node-room/agent-jobs/offline-000/cancel',{method:'POST'})).status).toBe(200)
    expect(db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id,'offline-000')).get()?.status).toBe('cancelled')
  })

  it('admits a waiting task when the same device reconnects, with no consumed retry budget',async()=>{
    const {db,node,queue}=nodeQueueFixture();queue('node-job')
    getRawDatabase().prepare('UPDATE desktop_execution_nodes SET revoked=1 WHERE id=?').run(node.id)
    const fetchImpl=vi.fn(async(url:any)=>String(url).endsWith('/submit')?new Response('event: run.completed\ndata: {}\n\n'):Response.json({system_session_id:'node-session'})) as unknown as typeof fetch
    await sweepRoomAgentJobs({fetchImpl})
    expect(fetchImpl).not.toHaveBeenCalled()
    getRawDatabase().prepare('UPDATE desktop_execution_nodes SET revoked=0,heartbeat_at=? WHERE id=?').run(new Date().toISOString(),node.id)
    const next=await sweepRoomAgentJobs({fetchImpl});await Promise.all(next.settled)
    expect(next.claimed).toBe(1)
    expect(db.select().from(teamRoomAgentJobs).get()).toMatchObject({status:'completed',attempt:1})
  })

  it('admits different agents on the same device before either finishes',async()=>{
    const {db,node,service,user,queue}=nodeQueueFixture()
    db.insert(agents).values({id:'parallel-member',organizationId:'org-a',name:'Parallel',harnessKind:'pi',createdBy:'alice'}).run()
    db.insert(teamRoomMembers).values({id:'parallel-member-row',organizationId:'org-a',roomId:'node-room',subjectType:'agent',subjectId:'parallel-member',role:'member',status:'active',addedByUserId:1,addedBy:'alice',joinedAt:now,updatedAt:now}).run()
    service.bind(user,node,'node-room','parallel-member',true)
    queue('parallel-a');queue('parallel-b','node-room','parallel-member')
    let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve})
    const fetchImpl=(async(url:any)=>String(url).endsWith('/submit')?(await gate,new Response('event: run.completed\ndata: {}\n\n')):Response.json({system_session_id:'parallel-session'})) as typeof fetch
    const sweep=await sweepRoomAgentJobs({fetchImpl})
    try{expect(sweep.claimed).toBe(2)}finally{release();await Promise.all(sweep.settled)}
  })
  it('serializes the same agent across groups before either has enqueued a dispatch',async()=>{
    const {db,node,service,user,queue}=nodeQueueFixture()
    db.insert(teamRooms).values({id:'other-node-room',organizationId:'org-a',workspaceId:'ws-a',name:'Other',status:'active',createdByUserId:1,createdBy:'alice',createdAt:now,updatedAt:now}).run()
    db.insert(teamRoomMembers).values({id:'other-node-agent',organizationId:'org-a',roomId:'other-node-room',subjectType:'agent',subjectId:'agent-aero',role:'member',status:'active',addedByUserId:1,addedBy:'alice',joinedAt:now,updatedAt:now}).run()
    db.insert(teamRoomMembers).values({id:'other-node-owner',organizationId:'org-a',roomId:'other-node-room',subjectType:'user',subjectId:'1',role:'owner',status:'active',addedByUserId:1,addedBy:'alice',joinedAt:now,updatedAt:now}).run()
    service.bind(user,node,'other-node-room','agent-aero',true)
    queue('a-node-job');queue('b-node-job','other-node-room')
    let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve})
    const fetchImpl=(async(url:any)=>{if(String(url).endsWith('/submit')){await gate;return new Response('event: run.completed\ndata: {}\n\n')}return Response.json({system_session_id:'node-session'})}) as typeof fetch
    const first=await sweepRoomAgentJobs({fetchImpl})
    try {
      expect(first.claimed).toBe(1)
      const queued=db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id,'b-node-job')).get()!
      expect(queued.attempt).toBe(0);expect(JSON.parse(queued.progressJson).waiting_reason).toBe('agent_busy')
    } finally {release();await Promise.all(first.settled)}
    const second=await sweepRoomAgentJobs({fetchImpl});await Promise.all(second.settled)
    expect(second.claimed).toBe(1)
  })

  it('publishes a team follow-up immediately and queues its steward behind the active turn', async () => {
    const {db} = nodeQueueFixture()
    db.update(teamRooms).set({conversationKind:'agent_team',stewardAgentId:'agent-aero'}).where(eq(teamRooms.id,'node-room')).run()
    const app = appFor(1, 'alice')
    const send = (message: string) => app.request('/api/hub/rooms/node-room/messages', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({message}),
    })
    const prompt = await send('先整理项目资料')
    expect(prompt.status).toBe(201)
    const firstMessage = await prompt.json() as {id:string}
    let release!:()=>void
    const gate = new Promise<void>(resolve => {release=resolve})
    const fetchImpl = (async (url: string) => {
      if (!url.endsWith('/submit')) return Response.json({system_session_id:'team-queue-session'})
      await gate
      return new Response('event: run.completed\ndata: {}\n\n')
    }) as typeof fetch
    const first = await sweepRoomAgentJobs({fetchImpl})
    let followUpId = ''
    try {
      expect(first.claimed).toBe(1)
      const followUp = await send('补充一条：列出变更风险')
      expect(followUp.status).toBe(201)
      followUpId = (await followUp.json() as {id:string}).id
      const history = await (await app.request('/api/hub/rooms/node-room/messages')).json() as {items:Array<{id:string}>}
      expect(history.items.at(-1)?.id).toBe(followUpId)
      expect((await sweepRoomAgentJobs({fetchImpl})).claimed).toBe(0)
      expect(db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.messageId,firstMessage.id)).get()?.status).toBe('running')
      const queued = db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.messageId,followUpId)).get()!
      expect(queued).toMatchObject({status:'queued',agentId:'agent-aero',attempt:0})
      expect(JSON.parse(queued.progressJson).waiting_reason).toBe('agent_busy')
    } finally {release();await Promise.all(first.settled)}
    const second = await sweepRoomAgentJobs({fetchImpl})
    await Promise.all(second.settled)
    expect(second.claimed).toBe(1)
    expect(db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.messageId,followUpId)).get()).toMatchObject({status:'completed',attempt:1})
  })

  it('requires explicit retry when a pinned device binding is removed, without falling back to cloud',async()=>{
    const {db,node,service,user,queue}=nodeQueueFixture();queue('node-job')
    getRawDatabase().prepare('UPDATE desktop_execution_nodes SET revoked=1 WHERE id=?').run(node.id)
    const fetchImpl=vi.fn(async()=>Response.json({})) as unknown as typeof fetch
    await sweepRoomAgentJobs({fetchImpl})
    service.bind(user,node,'node-room','agent-aero',false)
    await sweepRoomAgentJobs({fetchImpl})
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(db.select().from(teamRoomAgentJobs).get()).toMatchObject({status:'interrupted',attempt:0,runId:null})
    const response=await appFor(1,'alice').request('/api/hub/rooms/node-room/agent-jobs/node-job/retry',{method:'POST'})
    expect(response.status).toBe(202)
    expect(JSON.parse(db.select().from(teamRoomAgentJobs).get()!.progressJson)).not.toHaveProperty('execution_node_id')
  })

  it('does not turn a stop during preparation into an automatic network retry',async()=>{
    const {db,queue}=nodeQueueFixture();queue('node-job')
    const fetchImpl=(async()=>{
      db.update(teamRoomAgentJobs).set({status:'cancel_requested'}).where(eq(teamRoomAgentJobs.id,'node-job')).run()
      throw new DOMException('Preparation timed out','TimeoutError')
    }) as typeof fetch
    const sweep=await sweepRoomAgentJobs({fetchImpl});await Promise.all(sweep.settled)
    expect(db.select().from(teamRoomAgentJobs).get()).toMatchObject({status:'cancelled',nextAttemptAt:null})
    expect(getRawDatabase().prepare('SELECT * FROM room_execution_admissions').all()).toHaveLength(0)
  })

  it('releases admission and retries a preparation timeout only before submission',async()=>{
    const {db,queue}=nodeQueueFixture();queue('node-job')
    const sweep=await sweepRoomAgentJobs({fetchImpl:(async()=>{throw new DOMException('Preparation timed out','TimeoutError')}) as typeof fetch});await Promise.all(sweep.settled)
    expect(db.select().from(teamRoomAgentJobs).get()).toMatchObject({status:'retry_wait',runId:null,attempt:1})
    expect(getRawDatabase().prepare('SELECT * FROM room_execution_admissions').all()).toHaveLength(0)
  })

  it('refuses a manual retry until the previous execution is confirmed terminal',async()=>{
    const {db,queue}=nodeQueueFixture();queue('node-job')
    db.insert(sessions).values({id:'node-session',organizationId:'org-a',agentId:'agent-aero',userId:1,workspaceId:'ws-a',roomId:'node-room',scope:'group',createdAt:now}).run()
    db.insert(runtimeRuns).values({id:'node-run',organizationId:'org-a',sessionId:'node-session',workspaceId:'ws-a',state:'running',attempt:1,startedAt:now}).run()
    db.update(teamRoomAgentJobs).set({status:'interrupted',runId:'node-run',sessionId:'node-session',attempt:1}).where(eq(teamRoomAgentJobs.id,'node-job')).run()
    const retry=()=>appFor(1,'alice').request('/api/hub/rooms/node-room/agent-jobs/node-job/retry',{method:'POST'})
    expect((await retry()).status).toBe(409)
    db.update(runtimeRuns).set({state:'failed'}).where(eq(runtimeRuns.id,'node-run')).run()
    expect((await retry()).status).toBe(202)
  })

  it('returns member avatars for the group mosaic', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XZZkAAAAASUVORK5CYII='
    getDatabase().update(users).set({ avatarDataUrl: png }).where(eq(users.id, 2)).run()
    getDatabase().update(agents).set({ avatarDataUrl: png }).where(eq(agents.id, 'agent-aero')).run()
    const app = appFor(1, 'alice')
    const created = await app.request('/api/hub/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Design', user_ids: ['user-bob'], agent_ids: ['agent-aero'] }) })
    expect(created.status).toBe(201)
    const room = await created.json() as { id: string; avatar_members: Array<{ kind: string; name: string; avatar_data_url: string | null }> }
    expect(room.avatar_members).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'human', name: 'bob', avatar_data_url: png }),
      expect.objectContaining({ kind: 'agent', name: 'aero', avatar_data_url: png }),
    ]))
    const listed = await (await app.request('/api/hub/rooms')).json() as { items: typeof room[] }
    expect(listed.items.find((item) => item.id === room.id)?.avatar_members).toEqual(room.avatar_members)
    const custom = await (await app.request('/api/hub/rooms?view=summary')).json() as { items: typeof room[] }
    expect(custom.items.find(item => item.id === room.id)?.avatar_members).toEqual(room.avatar_members)
    getDatabase().update(agents).set({ avatarDataUrl: officialAvatars.assistant }).where(eq(agents.id, 'agent-aero')).run()
    const compact = await (await app.request('/api/hub/rooms?view=summary')).json() as { items: typeof room[] }
    expect(compact.items.find(item => item.id === room.id)?.avatar_members).toContainEqual(expect.objectContaining({ kind: 'agent', avatar_asset: 'assistant', avatar_data_url: null }))

  })

  it('keeps an agent visible in the group mosaic when more than four people join', async () => {
    const db = getDatabase()
    for (const [id, username] of [[3, 'cara'], [4, 'dave'], [5, 'erin']] as const) {
      db.insert(users).values({ id, publicId: `user-${username}`, username, role: 'user', status: 'active', passwordHash: 'x', createdAt: now }).run()
      db.insert(teamContacts).values({ id: `contact-${username}`, organizationId:'org-a',ownerUserId:1,contactUserId:id,createdAt:now }).run()
      db.insert(memberships).values({ id: `membership-${username}`, organizationId: 'org-a', userId: id, role: 'member', status: 'active', createdAt: now }).run()
    }
    const created = await appFor(1, 'alice').request('/api/hub/rooms', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Large group', user_ids: ['user-bob', 'user-cara', 'user-dave', 'user-erin'], agent_ids: ['agent-aero'] }),
    })
    expect(created.status).toBe(201)
    const room = await created.json() as { avatar_members: Array<{ kind: string; id: string }> }
    expect(room.avatar_members).toHaveLength(4)
    expect(room.avatar_members).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'agent', id: 'agent-aero' })]))
  })

  it.each(['dsh', 'opencode', 'hermes'])('routes ordinary team requests to the steward and explicit mentions to %s specialists', async (harnessKind) => {
    const db = getDatabase()
    db.insert(agents).values({ id: 'agent-writer', organizationId: 'org-a', name: 'writer', harnessKind, harnessConfigJson: '{}', llmModel: '', capabilitiesJson: '[]', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    const app = appFor(1, 'alice')
    const create = (body: unknown) => app.request('/api/hub/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    expect((await create({ name: 'Invalid', conversation_kind: 'agent_team', agent_ids: ['agent-aero', 'agent-writer'], steward_agent_id: 'missing' })).status).toBe(422)
    expect((await create({ name: 'Invalid', conversation_kind: 'agent_team', agent_ids: ['agent-aero', 'agent-writer'], steward_agent_id: 'agent-aero', user_ids: ['user-bob'] })).status).toBe(422)
    const response = await create({ name: 'Writing team', description: 'Research then write', conversation_kind: 'agent_team', agent_ids: ['agent-aero', 'agent-writer'], steward_agent_id: 'agent-aero' })
    expect(response.status).toBe(201)
    const room = await response.json() as { id: string }
    const filesApp = appFor(1, 'alice')
    filesApp.route('/api/workspace', createWorkspaceRouter())
    const rootFiles = await filesApp.request('/api/workspace/workspaces/user-root/files/directory')
    expect(rootFiles.status).toBe(200)
    expect((await rootFiles.json() as { entries: Array<{ space_kind?: string }> }).entries).toContainEqual(expect.objectContaining({ space_kind: 'agent_team' }))
    const send = (message: string) => app.request(`/api/hub/rooms/${room.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message }) })
    expect((await send('Research the topic')).status).toBe(201)
    expect((await send('@writer draft it')).status).toBe(201)
    expect(db.select().from(teamRoomAgentJobs).all().map((job) => job.agentId)).toEqual(['agent-aero', 'agent-writer'])
    expect((await appFor(2, 'bob').request(`/api/hub/rooms/${room.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'intrude' }) })).status).toBe(403)
    expect((await app.request(`/api/hub/rooms/${room.id}/relay`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false }) })).status).toBe(404)
    expect((await app.request(`/api/hub/rooms/${room.id}/members`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subject_type: 'user', subject_id: 'user-bob' }) })).status).toBe(422)
    expect((await app.request(`/api/hub/rooms/${room.id}/agent-team`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Busy', agent_ids: ['agent-aero', 'agent-writer'], steward_agent_id: 'agent-writer' }) })).status).toBe(409)
    db.update(teamRoomAgentJobs).set({ status: 'completed' }).run()
    const update = await app.request(`/api/hub/rooms/${room.id}/agent-team`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Updated team', description: 'New goal', agent_ids: ['agent-aero', 'agent-writer'], steward_agent_id: 'agent-writer' }) })
    expect(update.status).toBe(200)
    expect(await update.json()).toMatchObject({ name: 'Updated team', conversation_kind: 'agent_team', steward_agent_id: 'agent-writer' })
    expect((await send('Continue')).status).toBe(201)
    expect(db.select().from(teamRoomAgentJobs).all().at(-1)?.agentId).toBe('agent-writer')
  })

  it('lets linked collaboration room members read work without gaining management permission', async () => {
    const db = getDatabase()
    db.insert(pipelineRuns).values({ id: 'run-linked', organizationId: 'org-a', workspaceId: 'ws-a', defId: 'def-a', defVersion: 1, name: 'Linked', creator: 'alice', status: 'running', snapshotJson: '{}', runVersion: 1, variablesJson: '{}', createdAt: now, updatedAt: now }).run()
    db.insert(workItems).values({ id: 'work-linked', organizationId: 'org-a', workspaceId: 'ws-a', processRunId: 'run-linked', source: 'self_created', title: 'Linked', state: 'active', creatorUserId: 1, creator: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRooms).values({ id: 'room-linked', organizationId: 'org-a', workspaceId: 'ws-a', name: 'Linked', spaceMode: 'legacy_shared', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomWorkItems).values({ id: 'link', organizationId: 'org-a', roomId: 'room-linked', workItemId: 'work-linked', linkedByUserId: 1, linkedBy: 'alice', linkedAt: now }).run()
    const bob = { ...db.select().from(users).where(eq(users.id, 2)).get()!, __jwtPayload: { org_id: 'org-a' } }
    expect(() => requireRunPermission(bob, 'run-linked')).toThrow('Work Item read permission required')
    db.insert(teamRoomMembers).values({ id: 'bob-linked', organizationId: 'org-a', roomId: 'room-linked', subjectType: 'user', subjectId: '2', role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }).run()
    expect(requireRunPermission(bob, 'run-linked').id).toBe('run-linked')
    expect(() => requireRunPermission(bob, 'run-linked', 'manage')).toThrow('Work Item manage permission required')
    db.update(teamRoomMembers).set({ status: 'removed' }).where(eq(teamRoomMembers.id, 'bob-linked')).run()
    expect(() => requireRunPermission(bob, 'run-linked')).toThrow('Work Item read permission required')
    db.update(teamRooms).set({ spaceMode: 'dedicated' }).where(eq(teamRooms.id, 'room-linked')).run()
    expect(() => requireRunPermission(bob, 'run-linked')).toThrow('Workspace access required')
    db.insert(workspaceMembers).values({ id:'bob-dedicated', organizationId:'org-a', workspaceId:'ws-a', userId:bob.id, role:'member', status:'active', createdBy:'alice', createdAt:now, updatedAt:now }).run()
    expect(requireRunPermission(bob, 'run-linked').id).toBe('run-linked')
    db.update(teamRooms).set({ conversationKind: 'agent_team' }).where(eq(teamRooms.id, 'room-linked')).run()
    expect(() => requireRunPermission(bob, 'run-linked')).toThrow('Work Item read permission required')
  })

  it('persists member join and removal notices once without waking Agents', async () => {
    const app = appFor(1, 'alice')
    const room = await (await app.request('/api/hub/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Membership notices' }) })).json() as { id: string }
    const add = (subject_type: string, subject_id: string) => app.request(`/api/hub/rooms/${room.id}/members`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subject_type, subject_id }) })
    expect((await add('user', 'user-bob')).status).toBe(201)
    expect((await add('user', 'user-bob')).status).toBe(200)
    expect((await add('agent', 'agent-aero')).status).toBe(201)
    expect((await add('agent', 'agent-aero')).status).toBe(200)
    expect(getDatabase().select().from(teamRoomMessages).all()).toHaveLength(2)
    expect((await app.request(`/api/hub/rooms/${room.id}/members/user/user-bob`, { method: 'DELETE' })).status).toBe(200)
    expect((await add('user', 'user-bob')).status).toBe(200)
    const messages = await (await app.request(`/api/hub/rooms/${room.id}/messages`)).json() as { items: Array<{ sender_type: string; text: string; metadata: { event: string } }> }
    expect(messages.items.map((message) => message.metadata.event)).toEqual(['member_joined', 'member_joined', 'member_removed', 'member_joined'])
    expect(messages.items[0]).toMatchObject({ sender_type: 'system', text: 'alice 邀请了「bob」加入群聊' })
    expect(getDatabase().select().from(teamRoomAgentJobs).all()).toHaveLength(0)
    await add('user', 'user-alice')
    expect((await app.request(`/api/hub/rooms/${room.id}/members/user/user-alice`, { method: 'DELETE' })).status).toBe(409)
  })

  it('keeps ordinary collaboration messages human-led', async () => {
    const app = appFor(1, 'alice')
    const response = await app.request('/api/hub/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Collaboration', agent_ids: ['agent-aero'] }) })
    const room = await response.json() as { id: string; conversation_kind: string }
    expect(room.conversation_kind).toBe('collaboration')
    await app.request(`/api/hub/rooms/${room.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'Discuss this with colleagues' }) })
    expect(getDatabase().select().from(teamRoomAgentJobs).all()).toHaveLength(0)
  })

  it('creates a durable room with human and Agent members without a Work Item', async () => {
    const app = appFor(1, 'alice')
    const response = await app.request('/api/hub/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '产品群', user_ids: ['user-bob'], agent_ids: ['agent-aero'] }),
    })
    expect(response.status).toBe(201)
    const room = await response.json() as { id: string; active_work_item: unknown }
    expect(room.active_work_item).toBeNull()
    expect(getDatabase().select().from(teamRooms).all()).toHaveLength(1)
    expect(getDatabase().select().from(teamRoomMembers).all()).toHaveLength(1)
    expect((await appFor(2, 'bob').request('/api/hub/rooms')).status).toBe(200)
    const sessionApp = appFor(1, 'alice')
    sessionApp.route('/api/agents', createSessionRoutes(new HubDatabaseAdapter(getDatabase())))
    const createdSession = await sessionApp.request('/api/agents/agent-aero/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspace_id: (getDatabase().select().from(teamRooms).where(eq(teamRooms.id, room.id)).get()!).workspaceId, room_id: room.id }),
    })
    expect(createdSession.status).toBe(201)
    expect(getDatabase().select().from(sessions).all()[0]).toMatchObject({ roomId: room.id, workItemId: null, scope: 'group' })

    const projectId = getDatabase().select().from(teamRooms).where(eq(teamRooms.id, room.id)).get()!.workspaceId
    getDatabase().insert(pipelineRuns).values({ id: 'run-a', organizationId: 'org-a', workspaceId: projectId, defId: 'def-a', defVersion: 1, name: '发布准备', creator: 'alice', status: 'running', snapshotJson: '{}', runVersion: 1, variablesJson: '{}', createdAt: now, updatedAt: now }).run()
    getDatabase().insert(workItems).values({ id: 'work-a', organizationId: 'org-a', workspaceId: projectId, processRunId: 'run-a', source: 'process', title: '发布准备', description: '', state: 'active', creatorUserId: 1, creator: 'alice', createdAt: now, updatedAt: now }).run()
    const linked = await app.request(`/api/hub/rooms/${room.id}/work-items`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ work_item_id: 'work-a' }) })
    expect(linked.status).toBe(201)
    const refreshed = await (await app.request(`/api/hub/rooms/${room.id}`)).json() as { active_work_item: { id: string } }
    expect(refreshed.active_work_item.id).toBe('work-a')
  })

  it('persists one managed permission mode for every Agent in a room', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-policy', organizationId: 'org-a', workspaceId: 'ws-a', name: 'Policy room', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values([
      { id: 'policy-owner', organizationId: 'org-a', roomId: 'room-policy', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
      { id: 'policy-member', organizationId: 'org-a', roomId: 'room-policy', subjectType: 'user', subjectId: '2', role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
    ]).run()

    const changed = await appFor(1, 'alice').request('/api/hub/rooms/room-policy/permission-mode', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ permission_mode: 'accept_edits' }),
    })
    expect(changed.status).toBe(200)
    expect((await changed.json() as { permission_mode: string }).permission_mode).toBe('accept_edits')
    expect(db.select().from(teamRooms).where(eq(teamRooms.id, 'room-policy')).get()?.permissionMode).toBe('accept_edits')
    expect((await appFor(2, 'bob').request('/api/hub/rooms/room-policy/permission-mode', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ permission_mode: 'explore' }),
    })).status).toBe(403)
    expect((await appFor(1, 'alice').request('/api/hub/rooms/room-policy/permission-mode', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ permission_mode: 'anything' }),
    })).status).toBe(422)
    const changeFull=()=>appFor(1,'alice').request('/api/hub/rooms/room-policy/permission-mode',{
      method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({permission_mode:'full'}),
    })
    expect((await changeFull()).status).toBe(409)
    vi.stubEnv('SYNBEAT_RUNTIME_EXECUTION_MODE','sandbox');vi.stubEnv('SYNBEAT_SANDBOX_PUBLIC_NETWORK','true')
    expect((await changeFull()).status).toBe(200)
    expect((await appFor(2,'bob').request('/api/hub/rooms/room-policy/permission-mode',{
      method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({permission_mode:'full'}),
    })).status).toBe(403)
  })

  it.each(['request','auto','full','default','explore','desktop-full'].flatMap(mode => [true, false].map(relay => ({ mode, relay }))))('uses room-owned $mode policy with relay=$relay',async ({ mode, relay })=>{
    vi.stubEnv('SYNBEAT_RUNTIME_EXECUTION_MODE','sandbox');vi.stubEnv('SYNBEAT_SANDBOX_PUBLIC_NETWORK','true')
    vi.stubEnv('SYNBEAT_RUNTIME_IMAGE',`runtime@sha256:${'a'.repeat(64)}`)
    vi.stubEnv('SYNBEAT_SANDBOX_GATEWAY_CONTAINER','gateway')
    vi.stubEnv('SYNBEAT_MODEL_GATEWAY_URL','https://gateway.example/api/internal/model-gateway')
    vi.stubEnv('SYNBEAT_MODEL_GATEWAY_CA_CERT','/etc/synbeat/gateway-ca.crt')
    const {db,node,service,user,queue}=nodeQueueFixture()
    if(mode!=='desktop-full')service.bind(user,node,'node-room','agent-aero',false)
    db.update(teamRooms).set({permissionMode:mode==='desktop-full'?'full':mode,agentRelayEnabled:relay?1:0}).where(eq(teamRooms.id,'node-room')).run()
    db.insert(teamRoomMessages).values({id:'context-relay',organizationId:'org-a',roomId:'node-room',sequence:3,senderType:'agent',senderId:'sender',body:'sender → aero（请求）',metadataJson:JSON.stringify({event:'agent_relay',content:'核对交付结果必须为 410，保留计算步骤。'}),createdAt:now}).run()
    db.insert(llmProviders).values({id:'cloud-model',organizationId:'org-a',userId:1,name:'Fixture',kind:'openai',apiKey:'fixture-only',baseUrl:'https://model.example/v1',enabled:true}).run()
    db.update(agents).set({llmProvider:'cloud-model',llmModel:'fixture-model'}).where(eq(agents.id,'agent-aero')).run()
    const prepared=vi.spyOn(executionService,'prepareAgentExecution').mockResolvedValue({session:{type:'sandbox',id:'fixture'},source:'sandbox',submit:()=>({
      runId:'fixture',events:{async *[Symbol.asyncIterator](){yield {type:'run.completed' as const,runId:'fixture',source:'fixture'}}},
      result:Promise.resolve({outputText:'done',runtimeSessionId:'fixture'}),cancel:async()=>{},
    })})
    const app=appFor(1,'alice');app.route('/api/agents',createSessionRoutes(new HubDatabaseAdapter(db),new CloudSandboxService({enabled:true})))
    const created=await app.request('/api/agents/agent-aero/sessions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({workspace_id:'ws-a',room_id:'node-room'})})
    expect(created.status).toBe(201)
    const session=await created.json() as {system_session_id:string}
    const submit = (roomJobId?:string) => app.request(`/api/agents/agent-aero/sessions/${session.system_session_id}/submit`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:'fixture task',permission_mode:'full',room_job_id:roomJobId})})
    if (mode !== 'desktop-full') {
      expect((await submit()).status).toBe(409)
      expect(prepared).not.toHaveBeenCalled()
      queue('policy-job')
      db.update(teamRoomAgentJobs).set({status:'running',sessionId:session.system_session_id,workspaceId:'ws-a'}).where(eq(teamRoomAgentJobs.id,'policy-job')).run()
      expect(new RoomExecutionAdmission().reserveJob('policy-job',undefined,'test')).toBe('reserved')
    }
    const response=await submit(mode === 'desktop-full' ? undefined : 'policy-job')
    expect(response.status).toBe(200);await response.text()
    expect(prepared).toHaveBeenCalledOnce()
    expect(readdirSync(workspaceDir('ws-a')).some(name => name.includes('的工作区-'))).toBe(mode!=='desktop-full')
    const plan=prepared.mock.calls[0]![0]
    if(mode==='desktop-full'){
      expect(plan.kind).toBe('desktop-node')
      if(plan.kind!=='desktop-node')throw new Error('Unexpected execution backend')
      const grant=plan.execution.envelope.grant.payload
      expect(grant.relay).toEqual({roomId:'node-room'})
      expect(grant).not.toHaveProperty('roomId')
      expect(grant.approvalPolicy).toBeUndefined();expect(grant.network.egress).toBeUndefined()
      expect(grant.executionTarget).toMatchObject({kind:'desktop-node',nodeId:node.id})
      expect(grant.permissionMode).toBe('workspace-write')
      return
    }
    expect(plan.kind).toBe('room-hub-loop')
    if(plan.kind!=='room-hub-loop')throw new Error('Unexpected execution backend')
    expect(plan.execution.scope).toMatchObject({jobId:'policy-job',roomId:'node-room',workspaceId:'ws-a'})
    expect(plan.execution.tools).toMatchObject({readOnly:mode==='explore',permissionMode:mode==='explore'?undefined:mode==='default'?'request':mode})
    expect(db.select().from(runGrants).all()).toHaveLength(0)
  })

  it('creates a dedicated group Workspace with a single human membership authority', async () => {
    const app = appFor(1, 'alice')
    const response = await app.request('/api/hub/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Product group', user_ids: ['user-bob'], agent_ids: ['agent-aero'] }),
    })
    expect(response.status).toBe(201)
    const room = await response.json() as { id: string; workspace_id: string; space_mode: string }
    expect(room.space_mode).toBe('dedicated')
    expect(getDatabase().select().from(workspaces).all().find((item) => item.id === room.workspace_id)).toMatchObject({
      kind: 'project', visibility: 'members', status: 'active',
    })
    expect(getDatabase().select().from(workspaceMembers).all().filter((item) => item.workspaceId === room.workspace_id)).toMatchObject([
      expect.objectContaining({ userId: 1, role: 'owner', status: 'active' }),
      expect.objectContaining({ userId: 2, role: 'member', status: 'active' }),
    ])
    expect(getDatabase().select().from(teamRoomMembers).all().filter((item) => item.roomId === room.id)).toMatchObject([
      expect.objectContaining({ subjectType: 'agent', subjectId: 'agent-aero' }),
    ])
    const agentFolders = readdirSync(workspaceDir(room.workspace_id)).filter((name) => name.includes('的工作区-'))
    expect(agentFolders).toHaveLength(0)
    const serverDraft = roomAgentDir(room.workspace_id, 'agent-aero')
    writeFileSync(join(serverDraft, 'draft.txt'), 'server draft')
    expect(existsSync(join(workspaceDir(room.workspace_id), 'agents'))).toBe(false)
    expect(existsSync(join(workspaceDir(room.workspace_id), 'shared'))).toBe(true)
    const filesApp = appFor(1, 'alice')
    filesApp.route('/api/workspace', createWorkspaceRouter())
    const agentProjectId = 'private-agent-project'
    getDatabase().insert(workspaces).values({ id: agentProjectId, organizationId: 'org-a', slug: 'agent-agent-aero', name: 'aero', kind: 'project', visibility: 'members', storageKind: 'hub_local', storageConfigJson: JSON.stringify({ projectDirectory: projectDirectory('org-a', 'user-alice', agentProjectId, 'aero', 'agent') }), status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    getDatabase().insert(workspaceMembers).values({ id: 'agent-project-owner', organizationId: 'org-a', workspaceId: agentProjectId, userId: 1, role: 'owner', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    const privateFolder = basename(workspaceDir(agentProjectId))
    writeFileSync(join(workspaceDir(agentProjectId), 'chat.txt'), 'same agent file')
    const privateFromRoot = await filesApp.request(`/api/workspace/workspaces/user-root/files/read?path=${encodeURIComponent(`${privateFolder}/chat.txt`)}`)
    const privateFromChat = await filesApp.request(`/api/workspace/workspaces/${agentProjectId}/files/read?path=chat.txt`)
    expect((await privateFromRoot.json() as { content: string }).content).toBe((await privateFromChat.json() as { content: string }).content)
    expect((await filesApp.request(`/api/workspace/workspaces/user-root/files?path=${encodeURIComponent(privateFolder)}`, { method: 'DELETE' })).status).toBe(409)
    expect((await filesApp.request('/api/workspace/workspaces/user-root/files', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from_path: privateFolder, to_path: 'renamed' }) })).status).toBe(409)
    getDatabase().update(agents).set({ name: 'aero-renamed' }).where(eq(agents.id, 'agent-aero')).run()
    const renamedFiles = await (await filesApp.request('/api/workspace/workspaces/user-root/files/directory')).json() as { entries: Array<{ path: string; name: string }> }
    expect(renamedFiles.entries).toContainEqual(expect.objectContaining({ path: privateFolder, name: 'aero-renamed', space_kind: 'agent' }))
    const groupFiles = await (await filesApp.request(`/api/workspace/workspaces/${room.workspace_id}/files/directory`)).json() as { entries: Array<{ path: string; name: string; protected?: boolean }> }
    expect(groupFiles.entries.some(entry => entry.path.includes('的工作区-'))).toBe(false)
    const groupFolder = basename(workspaceDir(room.workspace_id))
    const myFiles = await (await filesApp.request('/api/workspace/workspaces/user-root/files/directory')).json() as { entries: Array<{ workspace_id?: string; path: string; name: string; protected?: boolean }> }
    expect(myFiles.entries).toContainEqual(expect.objectContaining({ path: groupFolder, name: 'Product group', protected: true, space_kind: 'group' }))
    expect(myFiles.entries.filter((entry) => entry.path === groupFolder)).toHaveLength(1)
    getDatabase().update(teamRooms).set({ name: 'Renamed group' }).where(eq(teamRooms.id, room.id)).run()
    const renamedGroupFiles = await (await filesApp.request('/api/workspace/workspaces/user-root/files/directory')).json() as { entries: Array<{ path: string; name: string }> }
    expect(renamedGroupFiles.entries).toContainEqual(expect.objectContaining({ path: groupFolder, name: expect.stringContaining('Renamed group') }))
    writeFileSync(join(workspaceDir(room.workspace_id), 'live.txt'), 'one physical file')
    const rootFile = await filesApp.request(`/api/workspace/workspaces/user-root/files/read?path=${encodeURIComponent(`${groupFolder}/live.txt`)}`)
    expect((await rootFile.json() as { content: string }).content).toBe('one physical file')
    const rootDirectory = await (await filesApp.request(`/api/workspace/workspaces/user-root/files/directory?path=${encodeURIComponent(groupFolder)}`)).json() as { entries: Array<{ name: string }> }
    expect(rootDirectory.entries).toContainEqual(expect.objectContaining({ name: 'live.txt' }))
    expect(rootDirectory.entries.some(entry => entry.name.includes('的工作区'))).toBe(false)
    const bobFilesApp = appFor(2, 'bob')
    bobFilesApp.route('/api/workspace', createWorkspaceRouter())
    const bobFiles = await (await bobFilesApp.request('/api/workspace/workspaces/user-root/files/directory')).json() as { entries: Array<{ workspace_id?: string }> }
    expect(bobFiles.entries).not.toContainEqual(expect.objectContaining({ path: groupFolder }))
    expect((await filesApp.request(`/api/workspace/workspaces/${room.workspace_id}/files?path=${encodeURIComponent(basename(serverDraft))}`, { method: 'DELETE' })).status).toBe(409)
    expect((await filesApp.request(`/api/workspace/workspaces/${room.workspace_id}/files?path=${encodeURIComponent(`temporary/../${basename(serverDraft)}`)}`, { method: 'DELETE' })).status).toBe(409)
    expect((await filesApp.request(`/api/workspace/workspaces/${room.workspace_id}/files?path=shared`, { method: 'DELETE' })).status).toBe(409)
    expect((await filesApp.request(`/api/workspace/workspaces/user-root/files?path=${encodeURIComponent(`${groupFolder}/${basename(serverDraft)}`)}`, { method: 'DELETE' })).status).toBe(409)
    const bobRooms = await (await appFor(2, 'bob').request('/api/hub/rooms')).json() as { items: Array<{ id: string }> }
    expect(bobRooms.items).toEqual([expect.objectContaining({ id: room.id })])
  })

  it('stores message attachments in the group Workspace and archives both together', async () => {
    const app = appFor(1, 'alice')
    const created = await app.request('/api/hub/rooms', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Files group' }),
    })
    const room = await created.json() as { id: string; workspace_id: string }
    const form = new FormData()
    form.set('message', 'Please review')
    form.append('files', new File(['hello group'], 'notes.txt', { type: 'text/plain' }))
    const messageResponse = await app.request(`/api/hub/rooms/${room.id}/messages`, { method: 'POST', body: form })
    expect(messageResponse.status).toBe(201)
    const message = await messageResponse.json() as { metadata: { attachments: Array<{ name: string; path: string; size: number; type: string }> } }
    expect(message.metadata.attachments).toEqual([
      expect.objectContaining({ name: 'notes.txt', size: 11, type: 'text/plain' }),
    ])
    const storedPath = join(workspaceDir(room.workspace_id), message.metadata.attachments[0].path)
    expect(existsSync(storedPath)).toBe(true)
    expect(readFileSync(storedPath, 'utf8')).toBe('hello group')

    const archived = await app.request(`/api/hub/rooms/${room.id}/archive`, { method: 'POST' })
    expect(archived.status).toBe(200)
    expect(getDatabase().select().from(teamRooms).all().find((item) => item.id === room.id)?.status).toBe('archived')
    expect(getDatabase().select().from(workspaces).all().find((item) => item.id === room.workspace_id)?.status).toBe('active')
  })

  it('saves a linked work artifact back into group files', async () => {
    const app = appFor(1, 'alice')
    const created = await app.request('/api/hub/rooms', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Delivery group' }),
    })
    const room = await created.json() as { id: string; workspace_id: string }
    const db = getDatabase()
    db.insert(pipelineRuns).values({ id: 'run-artifact', organizationId: 'org-a', workspaceId: room.workspace_id, defId: 'def-a', defVersion: 1, name: 'Delivery', creator: 'alice', status: 'running', snapshotJson: '{}', runVersion: 1, variablesJson: '{}', createdAt: now, updatedAt: now }).run()
    db.insert(workItems).values({ id: 'work-artifact', organizationId: 'org-a', workspaceId: room.workspace_id, processRunId: 'run-artifact', source: 'process', title: 'Delivery', description: '', state: 'active', creatorUserId: 1, creator: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomWorkItems).values({ id: 'room-work-artifact', organizationId: 'org-a', roomId: room.id, workItemId: 'work-artifact', linkedByUserId: 1, linkedBy: 'alice', linkedAt: now }).run()
    const sourceDirectory = join(workspaceDir(room.workspace_id), 'outputs')
    mkdirSync(sourceDirectory, { recursive: true })
    writeFileSync(join(sourceDirectory, 'report.md'), '# report')
    db.insert(artifacts).values({
      id: 'artifact-a', organizationId: 'org-a', blobRef: 'workspace/report', name: 'report.md', kind: 'deliverable',
      sourceType: 'task', sourceId: 'task-a', runId: 'run-artifact', createdBy: 'alice',
      metadataJson: JSON.stringify({ workspace_id: room.workspace_id, workspace_path: 'outputs/report.md' }), createdAt: now,
    }).run()

    const saved = await app.request(`/api/hub/rooms/${room.id}/artifacts/artifact-a/save`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })
    expect(saved.status).toBe(201)
    expect(await saved.json()).toMatchObject({ workspace_id: room.workspace_id, artifact_id: 'artifact-a', path: 'shared/report.md' })
    expect(readFileSync(join(workspaceDir(room.workspace_id), 'shared', 'report.md'), 'utf8')).toBe('# report')
  })

  it('stores an ordered room message stream and read cursor independently', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values({ id: 'room-member-a', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }).run()
    const app = appFor(1, 'alice')
    for (const message of ['第一条', '第二条']) {
      expect((await app.request('/api/hub/rooms/room-a/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message }) })).status).toBe(201)
    }
    expect(db.select().from(teamRoomMessages).all().map((message) => message.sequence)).toEqual([1, 2])
    const before = await (await app.request('/api/hub/rooms')).json() as { items: Array<{ unread_count: number }> }
    expect(before.items[0].unread_count).toBe(2)
    db.insert(notifications).values([
      { id: 'mention-a', organizationId: 'org-a', userId: 1, kind: 'room_mention', title: '提及', body: '消息', sourceType: 'room', sourceId: 'room-a', createdAt: now },
      { id: 'announce-a', organizationId: 'org-a', userId: 1, kind: 'room_announce', title: '公告', body: '公告', sourceType: 'room', sourceId: 'room-a', createdAt: now },
      { id: 'other-room', organizationId: 'org-a', userId: 1, kind: 'room_mention', title: '其他群', body: '消息', sourceType: 'room', sourceId: 'room-b', createdAt: now },
    ]).run()
    await app.request('/api/hub/rooms/room-a/messages/read', { method: 'POST' })
    const after = await (await app.request('/api/hub/rooms')).json() as { items: Array<{ unread_count: number }> }
    expect(after.items[0].unread_count).toBe(0)
    const noticeRows = db.select().from(notifications).all()
    expect(noticeRows.filter((item) => item.sourceId === 'room-a').every((item) => item.readAt)).toBe(true)
    expect(noticeRows.find((item) => item.id === 'other-room')?.readAt).toBeNull()
    db.update(notifications).set({ readAt: null }).where(eq(notifications.id, 'mention-a')).run()
    const inbox = await (await app.request('/api/hub/runtime/notifications')).json() as { unread_count: number }
    expect(inbox.unread_count).toBe(1)
    expect(db.select().from(notifications).where(eq(notifications.id, 'mention-a')).get()?.readAt).toBeTruthy()
  })

  it('validates quoted replies against the same room and stores the link', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values([
      { id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now },
      { id: 'room-b', organizationId: 'org-a', workspaceId: 'ws-a', name: 'B', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now },
    ]).run()
    db.insert(teamRoomMembers).values([
      { id: 'owner-a', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
      { id: 'owner-b', organizationId: 'org-a', roomId: 'room-b', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
    ]).run()
    db.insert(teamRoomMessages).values({ id: 'msg-room-b', organizationId: 'org-a', roomId: 'room-b', sequence: 1, senderType: 'human', senderId: 'bob', body: '另一个群的消息。', threadKey: 'general', metadataJson: '{}', createdAt: now }).run()
    const app = appFor(1, 'alice')
    const send = (body: Record<string, unknown>) => app.request('/api/hub/rooms/room-a/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    expect((await send({ message: '原消息', reply_to_message_id: 'msg-room-b' })).status).toBe(422)
    expect((await send({ message: '原消息', reply_to_message_id: 'missing' })).status).toBe(422)
    const original = await send({ message: '确认：发布前先跑 E2E。' })
    const originalId = (await original.json() as { id: string }).id
    const reply = await send({ message: '收到，按这个执行。', reply_to_message_id: originalId })
    expect(reply.status).toBe(201)
    expect(await reply.json()).toMatchObject({ reply_to_message_id: originalId })
  })

  it('pins and unpins messages for managers with a bounded list', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values([
      { id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
      { id: 'member', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '2', role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
    ]).run()
    const app = appFor(1, 'alice')
    const ids: string[] = []
    for (let index = 0; index < 6; index += 1) {
      const response = await app.request('/api/hub/rooms/room-a/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: `消息 ${index}` }) })
      ids.push((await response.json() as { id: string }).id)
    }
    expect((await appFor(2, 'bob').request(`/api/hub/rooms/room-a/messages/${ids[0]}/pin`, { method: 'POST' })).status).toBe(403)
    expect((await app.request(`/api/hub/rooms/room-a/messages/missing/pin`, { method: 'POST' })).status).toBe(404)
    for (let index = 0; index < 5; index += 1) {
      expect((await app.request(`/api/hub/rooms/room-a/messages/${ids[index]}/pin`, { method: 'POST' })).status).toBe(200)
    }
    expect((await app.request(`/api/hub/rooms/room-a/messages/${ids[5]}/pin`, { method: 'POST' })).status).toBe(422)
    // Re-pinning an already pinned message stays idempotent.
    expect((await app.request(`/api/hub/rooms/room-a/messages/${ids[0]}/pin`, { method: 'POST' })).status).toBe(200)
    const pinned = db.select().from(teamRoomMessages).all().filter((message) => message.pinnedAt)
    expect(pinned).toHaveLength(5)
    expect(pinned.every((message) => message.pinnedByUserId === 1)).toBe(true)
    const listed = await (await app.request('/api/hub/rooms/room-a/messages')).json() as { items: Array<{ id: string; pinned_at: string | null }> }
    expect(listed.items.filter((message) => message.pinned_at)).toHaveLength(5)
    expect((await app.request(`/api/hub/rooms/room-a/messages/${ids[0]}/unpin`, { method: 'POST' })).status).toBe(200)
    expect((await app.request(`/api/hub/rooms/room-a/messages/${ids[5]}/pin`, { method: 'POST' })).status).toBe(200)
    expect((await app.request(`/api/hub/rooms/room-a/messages/${ids[5]}/unpin`, { method: 'POST' })).status).toBe(200)
    expect(db.select().from(teamRoomMessages).all().filter((message) => message.pinnedAt)).toHaveLength(4)
  })

  it('relays a message manually through the room relay endpoint with member-level permission', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values([
      { id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
      { id: 'member', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '2', role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
      { id: 'agent', organizationId: 'org-a', roomId: 'room-a', subjectType: 'agent', subjectId: 'agent-aero', role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
    ]).run()
    db.insert(teamRoomMessages).values({ id: 'msg-1', organizationId: 'org-a', roomId: 'room-a', sequence: 1, senderType: 'human', senderId: 'alice', body: '这条消息需要 Aero 处理。', threadKey: 'general', metadataJson: '{}', createdAt: now }).run()
    const app = appFor(2, 'bob')
    const relayBody = { to_agent: 'aero', intent: 'request', content: '请核对这份数据。', source_message_id: 'msg-1' }
    // Group collaboration is available without an opt-in switch.
    expect((await app.request('/api/hub/rooms/room-a/relay', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true }) })).status).toBe(404)
    const relayed = await app.request('/api/hub/rooms/room-a/relay', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(relayBody) })
    expect(relayed.status).toBe(201)
    const job = db.select().from(teamRoomAgentJobs).get()!
    expect(job).toMatchObject({ agentId: 'agent-aero', requestedByUserId: 2, chainId: 'msg-1', hop: 0, status: 'queued' })
    const relayMessage = db.select().from(teamRoomMessages).all().find((row) => row.id === job.messageId)!
    expect(JSON.parse(relayMessage.metadataJson)).toMatchObject({ event: 'agent_relay', to_agent_name: 'aero', intent: 'request', requester_user_id: 2 })
    expect((await app.request('/api/hub/rooms/room-a/relay', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...relayBody, intent: 'fyi' }) })).status).toBe(201)
    expect(db.select().from(teamRoomAgentJobs).all()).toHaveLength(1)
  })

  it('publishes, edits and clears a room announcement with one-time member notifications', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values([
      { id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
      { id: 'member', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '2', role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
    ]).run()
    const app = appFor(1, 'alice')
    const broadcast = vi.spyOn(wsHub, 'broadcastGlobal').mockResolvedValue()
    try {
      expect((await appFor(2, 'bob').request('/api/hub/rooms/room-a/announcement', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ announcement: '越权' }) })).status).toBe(403)
      expect((await app.request('/api/hub/rooms/room-a/announcement', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ announcement: 'x'.repeat(2001) }) })).status).toBe(413)
      const published = await app.request('/api/hub/rooms/room-a/announcement', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ announcement: '下周三 10:00 发布评审。' }) })
      expect(published.status).toBe(200)
      expect(await published.json()).toMatchObject({ announcement: '下周三 10:00 发布评审。', announced_by: 'alice', announced_at: expect.any(String) })
      const systemMessage = db.select().from(teamRoomMessages).all().find((message) => message.senderType === 'system')
      expect(systemMessage).toMatchObject({ body: 'alice 更新了群公告' })
      expect((JSON.parse(systemMessage!.metadataJson) as { event: string }).event).toBe('announcement_updated')
      expect(db.select().from(notifications).where(eq(notifications.kind, 'room_announce')).all()).toHaveLength(1)
      expect(db.select().from(notifications).where(eq(notifications.kind, 'room_announce')).all()[0]).toMatchObject({ userId: 2, sourceId: 'room-a' })
      // A follow-up edit updates the banner but never re-notifies members.
      const edited = await app.request('/api/hub/rooms/room-a/announcement', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ announcement: '改到周四 14:00。' }) })
      expect(await edited.json()).toMatchObject({ announcement: '改到周四 14:00。' })
      expect(db.select().from(teamRoomMessages).all().filter((message) => message.senderType === 'system')).toHaveLength(2)
      expect(db.select().from(notifications).where(eq(notifications.kind, 'room_announce')).all()).toHaveLength(1)
      expect(broadcast).toHaveBeenLastCalledWith('org-a', { type: 'team.room.updated', room_id: 'room-a' })
      const cleared = await app.request('/api/hub/rooms/room-a/announcement', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) })
      expect(await cleared.json()).toMatchObject({ announcement: null, announced_by: null, announced_at: null })
      expect(db.select().from(teamRooms).get()?.announcement).toBeNull()
    } finally {
      broadcast.mockRestore()
    }
  })

  it('adds and removes a coworker using the public user id', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values({ id: 'room-owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }).run()
    const app = appFor(1, 'alice')

    const added = await app.request('/api/hub/rooms/room-a/members', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subject_type: 'user', subject_id: 'user-bob' }) })
    expect(added.status).toBe(201)
    expect(db.select().from(teamRoomMembers).all().find((member) => member.subjectId === '2')?.status).toBe('active')

    const removed = await app.request('/api/hub/rooms/room-a/members/user/user-bob', { method: 'DELETE' })
    expect(removed.status).toBe(200)
    expect(db.select().from(teamRoomMembers).all().find((member) => member.subjectId === '2')?.status).toBe('removed')
  })

  it('grants a subset of an Agent portable Skills plus memory on join, and rejects skills the Agent does not own', async () => {
    const db = getDatabase()
    getRawDatabase().prepare("INSERT INTO agent_memories VALUES ('agent-aero','org-a',?,1,'alice',?)").run('- Shared fact\n- Private fact',now)
    for (const id of ['skill-a', 'skill-b']) {
      db.insert(catalogItems).values({ id, organizationId: 'org-a', scope: 'organization', kind: 'skill', name: id, version: '1.0.0', reviewStatus: 'approved', lifecycleStatus: 'active', currentVersionId: `version-${id}`, publishedBy: 'alice', createdAt: now, updatedAt: now }).run()
      db.insert(catalogVersions).values({ id: `version-${id}`, organizationId: 'org-a', itemId: id, kind: 'skill', version: '1.0.0', sha256: '', size: 0, metadataJson: '{}', publishedBy: 'alice', reviewStatus: 'approved', createdAt: now }).run()
      db.insert(agentPortableSkillBindings).values({ id: `portable-${id}`, organizationId: 'org-a', agentId: 'agent-aero', itemId: id, version: '1.0.0', enabled: true, boundBy: 'alice', boundAt: now, revokedAt: null, updatedAt: now }).run()
    }
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values({ id: 'room-owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }).run()
    const app = appFor(1, 'alice')

    const denied = await app.request('/api/hub/rooms/room-a/members', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subject_type: 'agent', subject_id: 'agent-aero', portable_skill_ids: ['skill-a', 'skill-missing'] }) })
    expect(denied.status).toBe(409)
    expect(db.select().from(teamRoomMembers).all().find((member) => member.subjectType === 'agent')).toBeUndefined()

    const granted = await app.request('/api/hub/rooms/room-a/members', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subject_type: 'agent', subject_id: 'agent-aero', portable_skill_ids: ['skill-a'], memory_entries: ['Shared fact'] }) })
    expect(granted.status).toBe(201)
    expect(await granted.json()).toMatchObject({ portable_skill_ids: ['skill-a'], memory_entries: ['Shared fact'] })
    expect(db.select().from(teamRoomMembers).all().find((member) => member.subjectType === 'agent')).toMatchObject({ skillGrantsJson: '["skill-a"]', memoryGrantsJson: '["Shared fact"]' })

    const memoryPath='/api/hub/rooms/room-a/members/agent/agent-aero/memory'
    const snapshot=await (await app.request(memoryPath)).json()
    expect(snapshot.content).toContain('Shared fact');expect(snapshot.content).not.toContain('Private fact')
    getRawDatabase().prepare("UPDATE agent_memories SET content='- Changed private fact',version=2 WHERE agent_id='agent-aero'").run()
    expect(await (await app.request(memoryPath)).json()).toEqual(snapshot)
    const keep=await app.request('/api/hub/rooms/room-a/members/agent/agent-aero/assets',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({portable_skill_ids:['skill-a'],memory_entries:['Shared fact']})})
    expect(keep.status).toBe(200)
    const invalid=await app.request('/api/hub/rooms/room-a/members/agent/agent-aero/assets',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({memory_entries:['Not owned']})})
    expect(invalid.status).toBe(409)

    const patched = await app.request('/api/hub/rooms/room-a/members/agent/agent-aero/assets', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ portable_skill_ids: ['skill-b'], memory_entries: [] }) })
    expect(patched.status).toBe(200)
    expect(db.select().from(teamRoomMembers).all().find((member) => member.subjectType === 'agent')).toMatchObject({ skillGrantsJson: '["skill-b"]', memoryGrantsJson: '[]' })

    expect((await appFor(2, 'bob').request('/api/hub/rooms/room-a/members/agent/agent-aero/assets', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ portable_skill_ids: [] }) })).status).toBe(403)
  })

  it('stores coworker DM privately and notifies only the recipient', async () => {
    const alice = appFor(1, 'alice')
    const bob = appFor(2, 'bob')
    const sent = await alice.request('/api/hub/direct/user-bob/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: '请看一下方案' }) })
    expect(sent.status).toBe(201)
    expect(getDatabase().select().from(teamDirectMessages).all()).toHaveLength(1)
    expect(getDatabase().select().from(notifications).all()).toMatchObject([{ userId: 2, kind: 'direct_message', sourceId: 'user-alice' }])
    const messages = await (await bob.request('/api/hub/direct/user-alice/messages')).json() as { items: Array<{ user: string; text: string }> }
    expect(messages.items).toEqual([expect.objectContaining({ user: 'alice', text: '请看一下方案' })])
    expect((await alice.request('/api/hub/direct/user-missing/messages')).status).toBe(404)
  })

  it('resolves room mentions only for actual members and exact names', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values([
      { id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
      { id: 'bob', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '2', role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
      { id: 'agent', organizationId: 'org-a', roomId: 'room-a', subjectType: 'agent', subjectId: 'agent-aero', role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
    ]).run()
    const app = appFor(1, 'alice')
    const send = (message: string) => app.request('/api/hub/rooms/room-a/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message }) })
    await send('hello @bobby @synbeat')
    expect(db.select().from(notifications).all()).toHaveLength(0)
    const response = await send('请 @bob 和 @aero 看一下')
    expect((await response.json() as { metadata: { mentioned_agent_ids: string[] } }).metadata.mentioned_agent_ids).toEqual(['agent-aero'])
    expect(db.select().from(notifications).all()).toMatchObject([{ userId: 2, kind: 'room_mention', sourceId: 'room-a' }])
    expect(db.select().from(teamRoomAgentJobs).all()).toMatchObject([{ agentId: 'agent-aero', status: 'queued' }])
    const jobs = await (await app.request('/api/hub/rooms/room-a/agent-jobs')).json() as { items: Array<{ status: string }> }
    expect(jobs.items).toHaveLength(1)
    expect(jobs.items[0].status).toBe('queued')
    expect((await appFor(2, 'bob').request('/api/hub/rooms/room-a/agent-jobs')).status).toBe(200)
  })

  it.each(['request', 'result'])('passes the actual relay %s payload into the receiving runtime', async intent => {
    const { db, service, user, node, queue } = nodeQueueFixture()
    service.bind(user, node, 'node-room', 'agent-aero', false)
    queue('relay-body')
    const content = intent === 'request' ? '核算 17 × 23 + 19，将计算步骤交回管家。' : '结果是 410，请将步骤写入最终交付文件。'
    db.update(teamRoomMessages).set({ senderType: 'agent', senderId: 'sender', body: `sender → aero（${intent}）`, metadataJson: JSON.stringify({ event: 'agent_relay', intent, content, to_agent_id: 'agent-aero' }) }).where(eq(teamRoomMessages.id, 'message:relay-body')).run()
    const submitted: Array<Record<string, unknown>> = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/submit')) return Response.json({ system_session_id: 'receiving-session' }, { status: 201 })
      submitted.push(JSON.parse(String(init?.body)))
      return new Response('event: run.started\ndata: {"run_id":"relay-runtime"}\n\nevent: run.completed\ndata: {"run_id":"relay-runtime"}\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    }) as typeof fetch
    const sweep = await sweepRoomAgentJobs({ baseUrl: 'http://localhost', fetchImpl }); await Promise.all(sweep.settled)
    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toMatchObject({ message: `sender → aero（${intent}）\n\n${content}`, room_job_id: 'relay-body', workspace_id: 'ws-a' })
    expect(db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id, 'relay-body')).get()?.status).toBe('completed')
  })

  it('claims a mentioned Agent once and keeps its status after the stream finishes', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', permissionMode: 'accept_edits', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMessages).values({ id: 'msg-a', organizationId: 'org-a', roomId: 'room-a', sequence: 1, senderType: 'human', senderId: 'alice', body: '@aero 请处理', threadKey: 'general', metadataJson: '{}', createdAt: now }).run()
    db.insert(teamRoomAgentJobs).values({ id: 'job-a', organizationId: 'org-a', roomId: 'room-a', messageId: 'msg-a', agentId: 'agent-aero', requestedByUserId: 1, status: 'queued', createdAt: now }).run()
    const paths: string[] = []
    const submitBodies: Array<Record<string, unknown>> = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      paths.push(path)
      if (path.endsWith('/submit')) submitBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>)
      return path.endsWith('/submit')
        ? new Response('event: run.started\ndata: {"run_id":"run-a"}\n\nevent: reasoning_delta\ndata: {"delta":"先检索相关资料"}\n\nevent: tool_call\ndata: {"toolName":"search","toolCallId":"tool-a","arguments":"{\\"q\\":\\"SynBeat\\"}"}\n\nevent: tool_result\ndata: {"toolCallId":"tool-a","content":"找到 3 条结果"}\n\nevent: run.completed\ndata: {"run_id":"run-a"}\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
        : Response.json({ system_session_id: 'session-a' }, { status: 201 })
    }) as typeof fetch
    const first = await sweepRoomAgentJobs({ baseUrl: 'http://localhost', fetchImpl })
    expect(first.claimed).toBe(1)
    await Promise.all(first.settled)
    const job = db.select().from(teamRoomAgentJobs).get()!
    expect(job).toMatchObject({ status: 'completed', sessionId: 'session-a', runId: 'run-a' })
    expect(JSON.parse(job.progressJson)).toMatchObject({
      tool_calls: 1, tools_completed: 1, current_tool: '', tools: [{ name: 'search', status: 'completed' }],
      events: [
        { kind: 'thinking', text: '先检索相关资料' },
        { kind: 'tool', id: 'tool-a', name: 'search', input: '{"q":"SynBeat"}', result: '找到 3 条结果', state: 'completed' },
      ],
    })
    expect(submitBodies).toEqual([expect.objectContaining({ permission_mode: 'accept_edits', room_job_id: 'job-a' })])
    const second = await sweepRoomAgentJobs({ baseUrl: 'http://localhost', fetchImpl })
    expect(second.claimed).toBe(0)
    expect(paths).toHaveLength(2)
  })

  it('restores a room Agent process timeline from durable Runtime messages', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values({ id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }).run()
    db.insert(teamRoomAgentJobs).values({
      id: 'job-history', organizationId: 'org-a', roomId: 'room-a', messageId: 'msg-a', agentId: 'agent-aero', requestedByUserId: 1,
      status: 'completed', runId: 'run-history', progressJson: JSON.stringify({ phase: 'completed', tool_calls: 1, tools_completed: 1 }), createdAt: now,
    }).run()
    db.insert(runtimeMessages).values([
      { organizationId: 'org-a', runId: 'run-history', role: 'reasoning', content: '先分析问题。', createdAt: now },
      { organizationId: 'org-a', runId: 'run-history', role: 'toolCall', content: '{"path":"README.md"}', toolName: 'read', toolCallId: 'call-1', createdAt: now },
      { organizationId: 'org-a', runId: 'run-history', role: 'toolResult', content: '项目说明', toolName: 'read', toolCallId: 'call-1', createdAt: now },
    ]).run()

    const response = await appFor(1, 'alice').request('/api/hub/rooms/room-a/agent-jobs')
    expect(response.status).toBe(200)
    const body = await response.json() as { items: Array<{ progress: { events: unknown[] } }> }
    expect(body.items[0].progress.events).toEqual([
      { kind: 'thinking', text: '先分析问题。' },
      { kind: 'tool', id: 'call-1', name: 'read', input: '{"path":"README.md"}', result: '项目说明', state: 'completed' },
    ])
  })

  it('keeps background job status small and revisions sensitive to durable progress', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values({ id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }).run()
    for (const status of ['completed', 'running'] as const) db.insert(teamRoomAgentJobs).values({
      id: status, organizationId: 'org-a', roomId: 'room-a', messageId: 'msg-' + status, agentId: 'agent-aero', requestedByUserId: 1,
      status, runId: 'run-' + status, progressJson: JSON.stringify({ output_text: 'x'.repeat(500_000) }), createdAt: now,
    }).run()
    const app = appFor(1, 'alice'), path = '/api/hub/rooms/room-a/agent-jobs'
    const summary = await (await app.request(path + '?active_only=1')).text()
    expect(summary.length).toBeLessThan(2000)
    expect(JSON.parse(summary).items).toMatchObject([{ id: 'running', status: 'running', progress: {} }])
    expect((await appFor(3, 'outsider').request(path + '?active_only=1')).status).toBe(403)
    const first = await (await app.request(path)).json()
    expect(first.items).toHaveLength(2)
    expect(await (await app.request(path + '?revision=' + first.revision)).json()).toEqual({ items: [], revision: first.revision, unchanged: true })
    db.insert(runtimeMessages).values({ organizationId: 'org-a', runId: 'run-running', role: 'assistant', content: 'new output', createdAt: now }).run()
    const updated = await (await app.request(path + '?revision=' + first.revision)).json()
    expect(updated.unchanged).toBeUndefined()
    expect(updated.revision).not.toBe(first.revision)
    expect(updated.items.find((job: any) => job.id === 'running').progress.events).toEqual([{ kind: 'text', text: 'new output' }])
  })

  it('keeps a visible failure when a queued Agent loses execution permission', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMessages).values({ id: 'msg-a', organizationId: 'org-a', roomId: 'room-a', sequence: 1, senderType: 'human', senderId: 'alice', body: '@aero 请处理', threadKey: 'general', metadataJson: '{}', createdAt: now }).run()
    db.insert(teamRoomAgentJobs).values({ id: 'job-a', organizationId: 'org-a', roomId: 'room-a', messageId: 'msg-a', agentId: 'agent-aero', requestedByUserId: 1, status: 'queued', createdAt: now }).run()
    const fetchImpl = (async () => Response.json({ detail: 'private provider secret' }, { status: 403 })) as typeof fetch
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const result = await sweepRoomAgentJobs({ baseUrl: 'http://localhost', fetchImpl })
      await Promise.all(result.settled)
      const job = db.select().from(teamRoomAgentJobs).get()!
      expect(job.status).toBe('failed')
      expect(job.error).not.toContain('private provider secret')
      expect(JSON.stringify(log.mock.calls)).not.toContain('private provider secret')
    } finally {
      log.mockRestore()
    }
  })

  it('surfaces an actionable error when the room session is locked by an active run', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMessages).values({ id: 'msg-a', organizationId: 'org-a', roomId: 'room-a', sequence: 1, senderType: 'human', senderId: 'alice', body: '@aero 请处理', threadKey: 'general', metadataJson: '{}', createdAt: now }).run()
    db.insert(teamRoomAgentJobs).values({ id: 'job-a', organizationId: 'org-a', roomId: 'room-a', messageId: 'msg-a', agentId: 'agent-aero', requestedByUserId: 1, status: 'queued', createdAt: now }).run()
    const fetchImpl = (async () => Response.json({ detail: 'Session already has an active run' }, { status: 409 })) as typeof fetch
    const result = await sweepRoomAgentJobs({ baseUrl: 'http://localhost', fetchImpl })
    await Promise.all(result.settled)
    const job = db.select().from(teamRoomAgentJobs).get()!
    expect(job.status).toBe('failed')
    expect(job.error).toContain('上一次执行仍在进行中')
  })

  it('reaps runs orphaned by a Hub restart so their sessions unlock', async () => {
    const db = getDatabase()
    db.insert(runtimeRuns).values([
      { id: 'run-live', organizationId: 'org-a', sessionId: 'session-a', workspaceId: 'ws-a', state: 'running', attempt: 1, startedAt: now },
      { id: 'run-cancelling', organizationId: 'org-a', sessionId: 'session-a', workspaceId: 'ws-a', state: 'cancel_requested', attempt: 1, startedAt: now },
      { id: 'run-expired', organizationId: 'org-a', sessionId: 'session-a', workspaceId: 'ws-a', state: 'running', attempt: 1, startedAt: now, timeoutAt: '2020-01-01T00:00:00.000Z' },
      { id: 'run-done', organizationId: 'org-a', sessionId: 'session-a', workspaceId: 'ws-a', state: 'completed', attempt: 1, startedAt: now, endedAt: now },
    ]).run()
    db.insert(runGrants).values({
      id: 'grant-live', organizationId: 'org-a', workspaceId: 'ws-a', runId: 'run-live', agentId: 'agent-aero', attempt: 1,
      payloadJson: '{}', payloadDigest: 'digest', signature: 'signature', status: 'issued', issuedAt: now, expiresAt: '2026-09-11T00:00:00.000Z',
    }).run()
    db.insert(approvalRequests).values({ id: 'approval-orphan', organizationId: 'org-a', sessionId: 'session-a', runId: 'run-live', actionDigest: 'orphan-digest', toolName: 'write', severity: 'medium', summary: 'write', timeoutMs: 300000, createdAt: Date.now(), expiresAt: Date.now() + 300000 }).run()
    expect(reapRunsOrphanedByRestart()).toBe(3)
    expect(db.select().from(approvalRequests).where(eq(approvalRequests.id, 'approval-orphan')).get()).toMatchObject({ status: 'cancelled' })
    const states = Object.fromEntries(db.select().from(runtimeRuns).all().map((run) => [run.id, run]))
    expect(states['run-live']).toMatchObject({ state: 'failed', failureCode: 'hub_restart_interrupted' })
    expect(states['run-cancelling']).toMatchObject({ state: 'failed', failureCode: 'hub_restart_interrupted' })
    expect(states['run-expired']).toMatchObject({ state: 'failed', failureCode: 'timeout' })
    expect(states['run-done'].state).toBe('completed')
    expect(db.select().from(runGrants).where(eq(runGrants.runId, 'run-live')).get()).toMatchObject({ status: 'revoked' })
  })

  it('reconciles an authoritative Hub-restart failure without waiting for the old runner lease', async () => {
    const db=getDatabase()
    db.insert(teamRooms).values({id:'room-a',organizationId:'org-a',workspaceId:'ws-a',name:'A',createdByUserId:1,createdBy:'alice',createdAt:now,updatedAt:now}).run()
    db.insert(runtimeRuns).values({id:'run-restart',organizationId:'org-a',sessionId:'session',workspaceId:'ws-a',state:'failed',failureCode:'hub_restart_interrupted',startedAt:now}).run()
    db.insert(teamRoomAgentJobs).values({id:'job-restart',organizationId:'org-a',roomId:'room-a',messageId:'message',agentId:'agent-aero',requestedByUserId:1,status:'running',runId:'run-restart',attempt:1,leaseOwner:'old-hub',leaseExpiresAt:'2026-09-10T00:10:00.000Z',createdAt:now}).run()
    expect(await reconcileRoomAgentJobs(new Date(now))).toBe(1)
    expect(db.select().from(teamRoomAgentJobs).get()).toMatchObject({status:'interrupted',attempt:1,leaseOwner:null,nextAttemptAt:null})
  })

  it('lets the requester stop a running room Agent job through the Runtime lifecycle', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values([
      { id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
      { id: 'member', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '2', role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
    ]).run()
    db.insert(teamRoomMessages).values({ id: 'msg-a', organizationId: 'org-a', roomId: 'room-a', sequence: 1, senderType: 'human', senderId: 'alice', body: '@aero stop', threadKey: 'general', metadataJson: '{}', createdAt: now }).run()
    db.insert(sessions).values({ id: 'session-a', organizationId: 'org-a', agentId: 'agent-aero', userId: 1, workspaceId: 'ws-a', roomId: 'room-a', scope: 'group', createdAt: now }).run()
    db.insert(runtimeRuns).values({ id: 'run-a', organizationId: 'org-a', sessionId: 'session-a', workspaceId: 'ws-a', state: 'running', attempt: 1, startedAt: now }).run()
    db.insert(teamRoomAgentJobs).values({ id: 'job-a', organizationId: 'org-a', roomId: 'room-a', messageId: 'msg-a', agentId: 'agent-aero', requestedByUserId: 1, status: 'running', sessionId: 'session-a', runId: 'run-a', attempt: 1, createdAt: now }).run()
    let cancelled = 0
    runtimeLifecycle.registerHandle('run-a', {
      runId: 'run-a', events: (async function* () {})(), result: Promise.resolve({ outputText: '', error: 'cancelled' }),
      cancel: async () => { cancelled += 1 },
    })

    expect((await appFor(2, 'bob').request('/api/hub/rooms/room-a/agent-jobs/job-a/cancel', { method: 'POST' })).status).toBe(403)
    const response = await appFor(1, 'alice').request('/api/hub/rooms/room-a/agent-jobs/job-a/cancel', { method: 'POST' })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ id: 'job-a', status: 'cancelled' })
    expect(cancelled).toBe(1)
    expect(db.select().from(runtimeRuns).where(eq(runtimeRuns.id, 'run-a')).get()).toMatchObject({ state: 'cancelled' })
    expect(db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id, 'job-a')).get()).toMatchObject({ status: 'cancelled', leaseOwner: null })

    db.insert(runtimeRuns).values({ id: 'run-finished', organizationId: 'org-a', sessionId: 'session-a', workspaceId: 'ws-a', state: 'completed', attempt: 1, startedAt: now, endedAt: now }).run()
    db.insert(teamRoomMessages).values({ id: 'msg-finished', organizationId: 'org-a', roomId: 'room-a', sequence: 2, senderType: 'human', senderId: 'alice', body: '@aero already finished', threadKey: 'general', metadataJson: '{}', createdAt: now }).run()
    db.insert(teamRoomAgentJobs).values({ id: 'job-finished', organizationId: 'org-a', roomId: 'room-a', messageId: 'msg-finished', agentId: 'agent-aero', requestedByUserId: 1, status: 'running', sessionId: 'session-a', runId: 'run-finished', attempt: 1, createdAt: now }).run()
    const completedRace = await appFor(1, 'alice').request('/api/hub/rooms/room-a/agent-jobs/job-finished/cancel', { method: 'POST' })
    expect(completedRace.status).toBe(200)
    expect(await completedRace.json()).toMatchObject({ id: 'job-finished', status: 'completed' })
    expect(db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id, 'job-finished')).get()).toMatchObject({ status: 'completed' })
  })

  it('recovers a stop request that lost its runner before a Runtime id was assigned', async () => {
    const db = getDatabase()
    db.insert(teamRoomAgentJobs).values({
      id: 'job-cancelling', organizationId: 'org-a', roomId: 'room-a', messageId: 'msg-a', agentId: 'agent-aero', requestedByUserId: 1,
      status: 'cancel_requested', attempt: 1, leaseOwner: 'dead-runner', leaseExpiresAt: '2026-09-10T00:01:00.000Z', createdAt: now,
    }).run()
    expect(await reconcileRoomAgentJobs(new Date('2026-09-10T00:02:00.000Z'))).toBe(1)
    expect(db.select().from(teamRoomAgentJobs).get()).toMatchObject({ status: 'cancelled', leaseOwner: null, leaseExpiresAt: null })
  })

  it('retries a transient connection failure only when no Runtime run has started', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMessages).values({ id: 'msg-a', organizationId: 'org-a', roomId: 'room-a', sequence: 1, senderType: 'human', senderId: 'alice', body: '@aero retry safely', threadKey: 'general', metadataJson: '{}', createdAt: now }).run()
    db.insert(teamRoomAgentJobs).values({ id: 'job-a', organizationId: 'org-a', roomId: 'room-a', messageId: 'msg-a', agentId: 'agent-aero', requestedByUserId: 1, status: 'queued', createdAt: now }).run()

    const unavailable = (async () => { throw new TypeError('fetch failed') }) as typeof fetch
    const first = await sweepRoomAgentJobs({ baseUrl: 'http://localhost', fetchImpl: unavailable })
    await Promise.all(first.settled)
    expect(db.select().from(teamRoomAgentJobs).get()).toMatchObject({ status: 'retry_wait', attempt: 1, runId: null })

    const recovered = (async (input: RequestInfo | URL) => String(input).endsWith('/submit')
      ? new Response('event: run.started\ndata: {"run_id":"run-retry"}\n\nevent: run.completed\ndata: {"run_id":"run-retry"}\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      : Response.json({ system_session_id: 'session-retry' }, { status: 201 })) as typeof fetch
    const second = await sweepRoomAgentJobs({ baseUrl: 'http://localhost', fetchImpl: recovered, now: () => new Date(Date.now() + 120_000) })
    await Promise.all(second.settled)
    expect(db.select().from(teamRoomAgentJobs).get()).toMatchObject({ status: 'completed', attempt: 2, runId: 'run-retry' })
  })

  it('does not auto-replay when submit delivery is ambiguous', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMessages).values({ id: 'msg-a', organizationId: 'org-a', roomId: 'room-a', sequence: 1, senderType: 'human', senderId: 'alice', body: '@aero may write externally', threadKey: 'general', metadataJson: '{}', createdAt: now }).run()
    db.insert(teamRoomAgentJobs).values({ id: 'job-a', organizationId: 'org-a', roomId: 'room-a', messageId: 'msg-a', agentId: 'agent-aero', requestedByUserId: 1, status: 'queued', createdAt: now }).run()
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      if (calls === 1) return Response.json({ system_session_id: 'session-a' }, { status: 201 })
      throw new TypeError('socket reset after request delivery')
    }) as typeof fetch

    const result = await sweepRoomAgentJobs({ baseUrl: 'http://localhost', fetchImpl })
    await Promise.all(result.settled)
    expect(db.select().from(teamRoomAgentJobs).get()).toMatchObject({ status: 'interrupted', attempt: 1, runId: null })
    expect(calls).toBe(2)
  })

  it('marks an expired in-flight Runtime as interrupted and allows the requester to retry explicitly', async () => {
    const db = getDatabase()
    const expired = '2026-09-10T00:01:00.000Z'
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values([
      { id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
      { id: 'member', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '2', role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
    ]).run()
    db.insert(teamRoomMessages).values({ id: 'msg-a', organizationId: 'org-a', roomId: 'room-a', sequence: 1, senderType: 'human', senderId: 'alice', body: '@aero external action', threadKey: 'general', metadataJson: '{}', createdAt: now }).run()
    db.insert(sessions).values({ id: 'session-a', organizationId: 'org-a', agentId: 'agent-aero', userId: 1, workspaceId: 'ws-a', roomId: 'room-a', scope: 'group', createdAt: now }).run()
    db.insert(runtimeRuns).values({ id: 'run-a', organizationId: 'org-a', sessionId: 'session-a', workspaceId: 'ws-a', state: 'running', attempt: 1, startedAt: now }).run()
    db.insert(teamRoomAgentJobs).values({
      id: 'job-a', organizationId: 'org-a', roomId: 'room-a', messageId: 'msg-a', agentId: 'agent-aero', requestedByUserId: 1,
      status: 'running', sessionId: 'session-a', runId: 'run-a', attempt: 1, leaseOwner: 'dead-hub', leaseExpiresAt: expired, startedAt: now, createdAt: now,
    }).run()

    expect(await reconcileRoomAgentJobs(new Date('2026-09-10T00:02:00.000Z'))).toBe(1)
    expect(db.select().from(teamRoomAgentJobs).get()).toMatchObject({ status: 'interrupted', attempt: 1, leaseOwner: null })
    expect(db.select().from(runtimeRuns).get()).toMatchObject({ state: 'failed', failureCode: 'room_job_interrupted' })

    expect((await appFor(2, 'bob').request('/api/hub/rooms/room-a/agent-jobs/job-a/retry', { method: 'POST' })).status).toBe(403)
    const response = await appFor(1, 'alice').request('/api/hub/rooms/room-a/agent-jobs/job-a/retry', { method: 'POST' })
    expect(response.status).toBe(202)
    expect(db.select().from(teamRoomAgentJobs).get()).toMatchObject({ status: 'queued', error: null, completedAt: null })
  })

  it('grants invited coworkers access to the selected project', async () => {
    const db = getDatabase()
    db.insert(workspaces).values({ id: 'ws-private', organizationId: 'org-a', slug: 'private', name: 'Private', kind: 'project', visibility: 'members', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(workspaceMembers).values({ id: 'ws-owner', organizationId: 'org-a', workspaceId: 'ws-private', userId: 1, role: 'owner', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    const app = appFor(1, 'alice')
    const create = await app.request('/api/hub/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Private', workspace_id: 'ws-private', user_ids: ['user-bob'] }) })
    expect(create.status).toBe(201)
    expect(db.select().from(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, 'ws-private'), eq(workspaceMembers.userId, 2))).get()?.status).toBe('active')
  })



  it('surfaces a running room Agent tool approval to members and applies their decision', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values({ id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }).run()
    db.insert(teamRoomAgentJobs).values({ id: 'job-run', organizationId: 'org-a', roomId: 'room-a', messageId: 'msg-a', agentId: 'agent-aero', requestedByUserId: 1, status: 'running', sessionId: 'session-approve', createdAt: now, startedAt: now }).run()

    const approvals = getApprovalService()
    const request = await approvals.createRequest({ sessionId: 'session-approve', toolName: 'bash', toolInput: { command: 'ls' }, severity: 'high', summary: 'bash requires approval: ls', timeoutMs: 300_000 })
    const decision = approvals.waitForDecision(request.id, 5_000)

    const app = appFor(1, 'alice')
    const listed = await (await app.request('/api/hub/rooms/room-a/approvals')).json() as { items: Array<{ id: string; job_id: string; agent_name: string; tool_name: string; severity: string }> }
    expect(listed.items).toEqual([expect.objectContaining({ id: request.id, job_id: 'job-run', agent_name: 'aero', tool_name: 'bash', severity: 'high' })])
    expect((await appFor(2, 'bob').request('/api/hub/rooms/room-a/approvals')).status).toBe(403)

    const decide = (decisionValue: string, as: ReturnType<typeof appFor> = app) =>
      as.request(`/api/hub/rooms/room-a/approvals/${request.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: decisionValue }) })
    expect((await decide('maybe')).status).toBe(422)
    expect((await decide('approved')).status).toBe(200)
    expect(await decision).toBe('approved')
    expect(await approvals.getPendingRequests('session-approve')).toEqual([])
    expect((await decide('approved')).status).toBe(404)
  })

  it('lets any room member create and link work atomically, and rejects outsiders before anything is written', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values({ id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }).run()
    const create = (app: ReturnType<typeof appFor>) => app.request('/api/hub/rooms/room-a/work-items', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ create: { title: '整理发布方案' } }) })
    // bob is an organization member but not in this room: rejected, nothing written.
    expect((await create(appFor(2, 'bob'))).status).toBe(403)
    expect(db.select().from(workItems).all()).toHaveLength(0)
    const linked = await create(appFor(1, 'alice'))
    expect(linked.status).toBe(201)
    const createdWork = db.select().from(workItems).get()!
    expect(createdWork).toMatchObject({ title: '整理发布方案', source: 'self_created', creator: 'alice' })
    expect(db.select().from(teamRoomWorkItems).all()).toMatchObject([{ roomId: 'room-a', workItemId: createdWork.id }])
    expect(db.select().from(teamRoomMessages).all().at(-1)?.body).toContain('创建了工作「整理发布方案」')
    // A plain member can also create and link their own work.
    db.insert(teamRoomMembers).values({ id: 'bob', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '2', role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }).run()
    const bobWork = await create(appFor(2, 'bob'))
    expect(bobWork.status).toBe(201)
    expect(db.select().from(workItems).all().at(-1)).toMatchObject({ creator: 'bob', title: '整理发布方案' })
    // The role is exposed so clients can pre-flight the permission themselves.
    const room = await (await appFor(1, 'alice').request('/api/hub/rooms/room-a')).json() as { my_role: string }
    expect(room.my_role).toBe('owner')
  })



  it('exposes the canonical group memory to members and rejects stale workspace proposals', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-memory', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values([
      { id: 'memory-owner', organizationId: 'org-a', roomId: 'room-memory', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
      { id: 'memory-reader', organizationId: 'org-a', roomId: 'room-memory', subjectType: 'user', subjectId: '2', role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
    ]).run()
    const app = appFor(1, 'alice')
    const response = await appFor(2, 'bob').request('/api/hub/rooms/room-memory/memory')
    expect(response.status).toBe(200)
    const snapshot = await response.json() as { content: string; version: string; workspace_id: string }
    expect(snapshot).toMatchObject({ content: expect.any(String), version: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect((await appFor(3, 'outsider').request('/api/hub/rooms/room-memory/memory')).status).not.toBe(200)
    const rejected = await app.request('/api/hub/rooms/room-memory/memory-proposals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ proposed_content: 'A fact', expected_content: snapshot.content, expected_workspace_id: 'stale-workspace' }) })
    expect(rejected.status).toBe(409)
    expect(db.select().from(teamRoomMemoryProposals).all()).toHaveLength(0)
  })

  it('generates, reviews and safely applies a versioned group memory proposal', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values([
      { id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
      { id: 'member', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '2', role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
    ]).run()
    db.insert(teamRoomMessages).values([
      { id: 'msg-1', organizationId: 'org-a', roomId: 'room-a', sequence: 1, senderType: 'human', senderId: 'alice', body: '确认：以后所有发布默认先跑浏览器 E2E。', threadKey: 'general', metadataJson: '{}', createdAt: now },
      { id: 'msg-2', organizationId: 'org-a', roomId: 'room-a', sequence: 2, senderType: 'human', senderId: 'bob', body: '普通的临时讨论内容。', threadKey: 'general', metadataJson: '{}', createdAt: now },
    ]).run()
    const app = appFor(1, 'alice')
    const generatedResponse = await app.request('/api/hub/rooms/room-a/memory-proposals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    expect(generatedResponse.status).toBe(201)
    const generated = await generatedResponse.json() as { id: string; status: string; proposed_content: string; source_message_ids: string[]; source_messages: Array<{ id: string }> }
    expect(generated).toMatchObject({ status: 'draft', source_message_ids: ['msg-1'] })
    expect(generated.source_messages).toEqual([expect.objectContaining({ id: 'msg-1' })])
    expect(generated.proposed_content).toContain('以后所有发布默认先跑浏览器 E2E')
    expect(db.select().from(teamRoomMemoryProposals).get()).toMatchObject({ status: 'draft', baseSha256: expect.any(String) })
    expect((await appFor(2, 'bob').request('/api/hub/rooms/room-a/memory-proposals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(403)

    const reviewedContent = `${generated.proposed_content}\n- 负责人：alice\n`
    const edited = await app.request(`/api/hub/rooms/room-a/memory-proposals/${generated.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ proposed_content: reviewedContent }) })
    expect(edited.status).toBe(200)
    const applied = await app.request(`/api/hub/rooms/room-a/memory-proposals/${generated.id}/apply`, { method: 'POST' })
    expect(applied.status).toBe(200)
    expect(await applied.json()).toMatchObject({ status: 'applied', reviewed_by: 'alice' })
    const memoryPath = join(workspaceDir('ws-a'), 'AGENTS.md')
    expect(readFileSync(memoryPath, 'utf8')).toBe(reviewedContent)

    const manualResponse = await app.request('/api/hub/rooms/room-a/memory-proposals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ proposed_content: reviewedContent }) })
    const manual = await manualResponse.json() as { id: string }
    expect((await app.request(`/api/hub/rooms/room-a/memory-proposals/${manual.id}/apply`, { method: 'POST' })).status).toBe(200)
    expect((await app.request('/api/hub/rooms/room-a/memory-proposals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(422)

    db.insert(teamRoomMessages).values({ id: 'msg-3', organizationId: 'org-a', roomId: 'room-a', sequence: 3, senderType: 'human', senderId: 'alice', body: '新的约定：上线前必须完成审批。', threadKey: 'general', metadataJson: '{}', createdAt: now }).run()
    const stale = await (await app.request('/api/hub/rooms/room-a/memory-proposals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json() as { id: string }
    writeFileSync(memoryPath, `${reviewedContent}\n外部修改\n`)
    const conflicted = await app.request(`/api/hub/rooms/room-a/memory-proposals/${stale.id}/apply`, { method: 'POST' })
    expect(conflicted.status).toBe(409)
    expect(db.select().from(teamRoomMemoryProposals).all().find((proposal) => proposal.id === stale.id)?.status).toBe('draft')
    const history = await (await app.request('/api/hub/rooms/room-a/memory-proposals')).json() as { items: Array<{ status: string }> }
    expect(history.items.map((proposal) => proposal.status)).toEqual(['draft', 'applied', 'applied'])
  })

  it('summarizes memory candidates with the organization shared model when one is configured', async () => {
    const db = getDatabase()
    db.insert(llmProviders).values({ id: 'provider-a', organizationId: 'org-a', userId: null, kind: 'deepseek', name: '共享', apiKey: 'sk-x', baseUrl: 'https://llm.test/v1', modelsJson: '["sum-model"]', enabled: true, createdAt: now }).run()
    setLlmFetchImpl((async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"content": "# 空间记忆\\n\\n- 新约定：上线前完成审批", "source_message_positions": [2]}' } }] }), { status: 200 })) as unknown as typeof fetch)
    try {
      db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
      db.insert(teamRoomMembers).values({ id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }).run()
      db.insert(teamRoomMessages).values([
        { id: 'msg-1', organizationId: 'org-a', roomId: 'room-a', sequence: 1, senderType: 'human', senderId: 'alice', body: '寒暄与闲聊。', threadKey: 'general', metadataJson: '{}', createdAt: now },
        { id: 'msg-2', organizationId: 'org-a', roomId: 'room-a', sequence: 2, senderType: 'human', senderId: 'bob', body: '约定：上线前必须完成审批。', threadKey: 'general', metadataJson: '{}', createdAt: now },
      ]).run()
      const generated = await (await appFor(1, 'alice').request('/api/hub/rooms/room-a/memory-proposals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json() as Record<string, unknown>
      expect(generated).toMatchObject({
        status: 'draft',
        generation_mode: 'model_summarized',
        generator_label: 'deepseek/sum-model',
        source_message_ids: ['msg-2'],
        proposed_content: '# 空间记忆\n\n- 新约定：上线前完成审批\n',
      })
      expect(generated.notice).toBeUndefined()
      expect(db.select().from(teamRoomMemoryProposals).get()).toMatchObject({ generationMode: 'model_summarized', generatorLabel: 'deepseek/sum-model' })
    } finally {
      setLlmFetchImpl(null)
    }
  })

  it('surfaces model failures as 502 without writing a proposal, and falls back with a notice when no provider exists', async () => {
    const db = getDatabase()
    db.insert(llmProviders).values({ id: 'provider-a', organizationId: 'org-a', userId: null, kind: 'openai', name: '共享', apiKey: 'sk-x', baseUrl: 'https://llm.test/v1', modelsJson: '["m"]', enabled: true, createdAt: now }).run()
    setLlmFetchImpl((async () => new Response('upstream boom', { status: 500 })) as unknown as typeof fetch)
    try {
      db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
      db.insert(teamRoomMembers).values({ id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }).run()
      db.insert(teamRoomMessages).values({ id: 'msg-1', organizationId: 'org-a', roomId: 'room-a', sequence: 1, senderType: 'human', senderId: 'alice', body: '确认：以后发布默认先跑 E2E。', threadKey: 'general', metadataJson: '{}', createdAt: now }).run()
      const app = appFor(1, 'alice')
      const failed = await app.request('/api/hub/rooms/room-a/memory-proposals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      expect(failed.status).toBe(502)
      expect(db.select().from(teamRoomMemoryProposals).all()).toHaveLength(0)

      db.delete(llmProviders).run()
      const fallback = await (await app.request('/api/hub/rooms/room-a/memory-proposals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json() as Record<string, unknown>
      expect(fallback).toMatchObject({ generation_mode: 'extractive' })
      expect(typeof fallback.notice).toBe('string')
    } finally {
      setLlmFetchImpl(null)
    }
  })

  it('restores AGENTS.md when the versioned apply transaction fails', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values({ id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }).run()
    db.insert(teamRoomMessages).values({ id: 'msg-1', organizationId: 'org-a', roomId: 'room-a', sequence: 1, senderType: 'human', senderId: 'alice', body: '确认：以后发布默认先跑 E2E。', threadKey: 'general', metadataJson: '{}', createdAt: now }).run()
    const app = appFor(1, 'alice')
    const proposal = await (await app.request('/api/hub/rooms/room-a/memory-proposals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json() as { id: string }
    // Force the apply transaction to abort after the file has been rewritten.
    db.run(sql`CREATE TRIGGER fail_memory_apply BEFORE UPDATE ON team_room_memory_proposals WHEN NEW.status = 'applied' BEGIN SELECT RAISE(ABORT, 'forced failure'); END`)
    const failed = await app.request(`/api/hub/rooms/room-a/memory-proposals/${proposal.id}/apply`, { method: 'POST' })
    expect(failed.status).toBe(500)
    const memoryPath = join(workspaceDir('ws-a'), 'AGENTS.md')
    expect(readFileSync(memoryPath, 'utf8')).toContain('## 目标与背景')
    expect(readFileSync(memoryPath, 'utf8')).not.toContain('E2E')
    expect(db.select().from(teamRoomMemoryProposals).get()).toMatchObject({ status: 'draft' })
  })

  it('rejects model output that would wipe an established memory', async () => {
    const db = getDatabase()
    const memoryPath = join(workspaceDir('ws-a'), 'AGENTS.md')
    mkdirSync(dirname(memoryPath), { recursive: true })
    writeFileSync(memoryPath, `${'# 空间记忆\n\n'}${Array.from({ length: 40 }, (_, index) => `- 既有约定 ${index}：保持不变的内容条目`).join('\n')}\n`)
    db.insert(llmProviders).values({ id: 'provider-a', organizationId: 'org-a', userId: null, kind: 'deepseek', name: '共享', apiKey: 'sk-x', baseUrl: 'https://llm.test/v1', modelsJson: '["m"]', enabled: true, createdAt: now }).run()
    setLlmFetchImpl((async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"content": "# 空间记忆", "source_message_positions": []}' } }] }), { status: 200 })) as unknown as typeof fetch)
    try {
      db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
      db.insert(teamRoomMembers).values({ id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }).run()
      db.insert(teamRoomMessages).values({ id: 'msg-1', organizationId: 'org-a', roomId: 'room-a', sequence: 1, senderType: 'human', senderId: 'alice', body: '新的约定：代码合并前必须过审查。', threadKey: 'general', metadataJson: '{}', createdAt: now }).run()
      const rejected = await appFor(1, 'alice').request('/api/hub/rooms/room-a/memory-proposals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      expect(rejected.status).toBe(502)
      expect(db.select().from(teamRoomMemoryProposals).all()).toHaveLength(0)
    } finally {
      setLlmFetchImpl(null)
    }
  })

  it('creates rollback proposals from applied history versions and reapplies them safely', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values([
      { id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
      { id: 'member', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '2', role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
    ]).run()
    db.insert(teamRoomMessages).values({ id: 'msg-1', organizationId: 'org-a', roomId: 'room-a', sequence: 1, senderType: 'human', senderId: 'alice', body: '确认：以后发布默认先跑 E2E。', threadKey: 'general', metadataJson: '{}', createdAt: now }).run()
    const app = appFor(1, 'alice')
    const generate = async () => await (await app.request('/api/hub/rooms/room-a/memory-proposals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json() as { id: string }
    const patch = (id: string, content: string) => app.request(`/api/hub/rooms/room-a/memory-proposals/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ proposed_content: content }) })
    const apply = (id: string) => app.request(`/api/hub/rooms/room-a/memory-proposals/${id}/apply`, { method: 'POST' })

    const versionA = '# 版本 A\n\n- 约定一：发布前过 E2E\n'
    const versionB = '# 版本 B\n\n- 约定二：发布前完成审批\n'
    const first = await generate()
    await patch(first.id, versionA)
    expect((await apply(first.id)).status).toBe(200)
    db.insert(teamRoomMessages).values({ id: 'msg-2', organizationId: 'org-a', roomId: 'room-a', sequence: 2, senderType: 'human', senderId: 'bob', body: '新的约定：上线前必须完成审批。', threadKey: 'general', metadataJson: '{}', createdAt: now }).run()
    const second = await generate()
    await patch(second.id, versionB)
    expect((await apply(second.id)).status).toBe(200)
    const memoryPath = join(workspaceDir('ws-a'), 'AGENTS.md')
    expect(readFileSync(memoryPath, 'utf8')).toBe(versionB)

    expect((await appFor(2, 'bob').request(`/api/hub/rooms/room-a/memory-proposals/${first.id}/rollback`, { method: 'POST' })).status).toBe(403)
    expect((await app.request(`/api/hub/rooms/room-a/memory-proposals/missing/rollback`, { method: 'POST' })).status).toBe(404)
    const rollback = await app.request(`/api/hub/rooms/room-a/memory-proposals/${first.id}/rollback`, { method: 'POST' })
    expect(rollback.status).toBe(201)
    const rollbackDraft = await rollback.json() as { id: string }
    expect(rollbackDraft).toMatchObject({ status: 'draft', generation_mode: 'rollback', source_proposal_id: first.id, proposed_content: versionA, base_content: versionB })

    const applied = await apply(rollbackDraft.id)
    expect(applied.status).toBe(200)
    expect(readFileSync(memoryPath, 'utf8')).toBe(versionA)
    // The rolled-back version is now current again, so rolling back to it is a no-op.
    expect((await app.request(`/api/hub/rooms/room-a/memory-proposals/${first.id}/rollback`, { method: 'POST' })).status).toBe(422)
    // Only applied versions can be rollback targets.
    const pending = await (await app.request('/api/hub/rooms/room-a/memory-proposals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ proposed_content: versionB }) })).json() as { id: string }
    expect((await app.request(`/api/hub/rooms/room-a/memory-proposals/${pending.id}/rollback`, { method: 'POST' })).status).toBe(422)
  })

  it('notifies room managers once per window when 100+ messages are unconsolidated', async () => {
    const db = getDatabase()
    db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'A', description: '', status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(teamRoomMembers).values([
      { id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
      { id: 'member', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '2', role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
    ]).run()
    db.insert(teamRoomMessages).values(Array.from({ length: 99 }, (_, index) => ({
      id: `msg-${index}`, organizationId: 'org-a', roomId: 'room-a', sequence: index + 1, senderType: 'human' as const, senderId: 'alice', body: '刷屏的普通消息。', threadKey: 'general', metadataJson: '{}', createdAt: now,
    }))).run()
    const app = appFor(1, 'alice')
    const send = () => app.request('/api/hub/rooms/room-a/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: '达到阈值的一条消息。' }) })
    expect((await send()).status).toBe(201)
    let reminders = db.select().from(notifications).where(eq(notifications.kind, 'room_memory_threshold')).all()
    expect(reminders).toHaveLength(1)
    expect(reminders[0]).toMatchObject({ userId: 1, sourceId: 'room-a', title: expect.stringContaining('100') })
    // More messages in the same window do not re-notify.
    expect((await send()).status).toBe(201)
    expect(db.select().from(notifications).where(eq(notifications.kind, 'room_memory_threshold')).all()).toHaveLength(1)

    // Consolidating everything re-arms the reminder for the next window.
    const proposal = await (await app.request('/api/hub/rooms/room-a/memory-proposals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json() as { id: string }
    expect((await app.request(`/api/hub/rooms/room-a/memory-proposals/${proposal.id}/apply`, { method: 'POST' })).status).toBe(200)
    db.insert(teamRoomMessages).values(Array.from({ length: 150 }, (_, index) => ({
      id: `msg-next-${index}`, organizationId: 'org-a', roomId: 'room-a', sequence: 102 + index, senderType: 'human' as const, senderId: 'bob', body: '新一轮刷屏消息。', threadKey: 'general', metadataJson: '{}', createdAt: now,
    }))).run()
    expect((await send()).status).toBe(201)
    reminders = db.select().from(notifications).where(eq(notifications.kind, 'room_memory_threshold')).all()
    expect(reminders).toHaveLength(2)
  })
})

describe('hasMention', () => {
  it('matches mentions glued to preceding CJK text or punctuation', () => {
    expect(hasMention('你好@aero 处理一下', 'aero')).toBe(true)
    expect(hasMention('（@aero）', 'aero')).toBe(true)
  })

  it('still ignores email-like text', () => {
    expect(hasMention('发给 user@aero 看看', 'aero')).toBe(false)
    expect(hasMention('mail bob@aero@example.com', 'aero')).toBe(false)
  })
})
