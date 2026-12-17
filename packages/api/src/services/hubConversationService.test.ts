import '../context.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agents, closeDatabase, getDatabase, getRawDatabase, HttpError, initDatabase, memberships, organizations, users, workspaceMembers, type AuthUserRow } from '@synbeat/core'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { createSharedConversationRoutes } from '../routes/sharedConversations.js'
import { createSessionRoutes } from '../routes/sessions.js'
import { createPrivateExecutionControlRoutes } from '../routes/privateExecutionControl.js'
import { HubConversationService } from './hubConversationService.js'
import { CloudSandboxService } from './cloudSandboxService.js'
import { PrivateExecutionControlService } from './privateExecutionControlService.js'
import { SharedConversationService } from './sharedConversationService.js'
import type { ExecutionNode } from './executionNodeService.js'

let root:string, user:AuthUserRow
beforeEach(async()=>{
  closeDatabase();root=await mkdtemp(join(tmpdir(),'ax-hub-conversation-'));vi.stubEnv('SYNBEAT_WORKSPACE_DIR',join(root,'files'))
  initDatabase(join(root,'hub.sqlite'));const db=getDatabase(),now=new Date().toISOString()
  db.insert(organizations).values({id:'org',slug:'org',name:'Org',createdAt:now}).run()
  for(const name of ['alice','bob']){
    db.insert(users).values({publicId:name,username:name,email:name+'@example.test',passwordHash:'fixture',role:'user',status:'active',createdAt:now}).run()
    const person=db.select().from(users).where(eq(users.username,name)).get()!
    db.insert(memberships).values({id:name,organizationId:'org',userId:person.id,role:'member',status:'active',createdAt:now}).run()
    if(name==='alice')user={...person,__jwtPayload:{org_id:'org'}} as AuthUserRow
  }
  db.insert(agents).values({id:'agent',organizationId:'org',name:'Assistant',createdBy:'alice',harnessKind:'pi',harnessConfigJson:'{}',capabilitiesJson:'[]',createdAt:now}).run()
})
afterEach(async()=>{closeDatabase();vi.restoreAllMocks();vi.unstubAllEnvs();await rm(root,{recursive:true,force:true})})
function app(actor=user){
  const app=new Hono(),db=new HubDatabaseAdapter(getDatabase(),'org')
  app.use('*',async(c,next)=>{c.set('user',actor);await next()})
  app.onError((e,c)=>c.json({detail:e.message},e instanceof HttpError?e.statusCode as 403:500))
  app.route('/agents',createSharedConversationRoutes(db));app.route('/agents',createPrivateExecutionControlRoutes());app.route('/agents',createSessionRoutes(db))
  return app
}
const post=(path:string,body:unknown,actor=user)=>app(actor).request(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
const create=(request_id='new')=>post('/agents/agent/conversations',{request_id})

describe('Hub-owned private conversation creation',()=>{
  it('creates without a device/model/run and returns the same session for a lost-ack retry',async()=>{
    const first=await create(),session=await first.json() as any
    expect(first.status).toBe(201);expect(session).toMatchObject({agent_id:'agent',execution_kind:'hub-loop',execution_preference:'cloud_loop',storage:'hub',shared:true,scope:'private'})
    const retry=await create();expect(retry.status).toBe(200);expect((await retry.json() as any).id).toBe(session.id)
    const listed=await(await app().request('/agents/agent/sessions')).json() as any
    expect(listed.items).toHaveLength(1);expect(listed.items[0]).toMatchObject({id:session.id,execution_kind:'hub-loop',execution_preference:'cloud_loop'})
    const view=await(await app().request(`/agents/agent/sessions/${session.id}/execution`)).json() as any
    expect(view).toMatchObject({available:true,execution_preference:'cloud_loop',cloud_supported:true,task:null});expect(view.binding?.enabled).not.toBe(true)
    for(const table of ['runs','desktop_execution_nodes','sandbox_instances','shared_conversation_sessions'])expect(getRawDatabase().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({n:0})
  })
  it('automatically selects the same owned cloud workspace for every new Pi conversation', async () => {
    vi.spyOn(CloudSandboxService.prototype,'available').mockReturnValue(true)
    const first = await (await create('first')).json() as {id:string;workspace_id:string}
    const next = await (await create('next')).json() as {id:string;workspace_id:string}
    expect(first.id).not.toBe(next.id)
    expect(first.workspace_id).toBe(next.workspace_id)
    for (const session of [first,next]) {
      const row = getRawDatabase().prepare('SELECT workspace_id,enabled,project_memory FROM cloud_sandbox_bindings WHERE session_id=?').get(session.id)
      expect(row).toEqual({workspace_id:first.workspace_id,enabled:1,project_memory:0})
    }
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({n:0})
  })
  it.skipIf(process.platform==='win32')('enables OpenCode on the configured Hub and pins the conversation to its original engine',async()=>{
    const raw=getRawDatabase()
    raw.prepare("UPDATE agents SET harness_kind='opencode'").run()
    vi.stubEnv('SYNBEAT_OPENCODE_BIN','')
    expect((await create()).status).toBe(503)
    vi.stubEnv('SYNBEAT_OPENCODE_BIN',process.execPath)
    const response=await create(),session=await response.json() as any
    expect(response.status).toBe(201)
    expect(session).toMatchObject({execution_kind:'hub-loop',execution_preference:'cloud_loop'})
    const base=`/agents/agent/sessions/${session.id}`
    const execution=async()=>(await app().request(base+'/execution')).json()
    expect(await execution()).toMatchObject({cloud_supported:true,task:null})
    expect((await post(base+'/submit',{message:'must not run'})).status).toBe(409)
    raw.prepare("UPDATE agents SET harness_kind='pi'").run()
    expect(await execution()).toMatchObject({cloud_supported:false,task:null})
    expect(await (await create()).json()).toMatchObject({id:session.id})
  })
  it('retains the idempotency tombstone after deletion and rejects device-history resurrection',async()=>{
    const s=await(await create()).json() as any
    const renamed=await app().request(`/agents/agent/sessions/${s.id}`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:'Same identity'})})
    expect(renamed.status).toBe(200);expect((await(await create()).json() as any).title).toBe('Same identity')
    expect((await app().request(`/agents/agent/sessions/${s.id}`,{method:'DELETE'})).status).toBe(200)
    expect((await create()).status).toBe(410)
    expect(()=>new SharedConversationService().upload(user,'org',{id:'agent',createdBy:'alice',harnessKind:'pi'},s.workspace_id,{version:1,device_id:'fixture-device',session:{id:s.id,title:null,created_at:s.created_at}})).toThrow('只接受 Hub 已派发任务的回执')
    expect((await create('another-intent')).status).toBe(201)
  })
  it('requires exact owner, active organization membership, supported harness and user identity',async()=>{
    const service=new HubConversationService(),raw=getRawDatabase()
    for(const actor of [{...user,id:2,username:'bob'},{...user,__jwtPayload:{org_id:'other'}},{...user,__jwtPayload:{org_id:'org',token_use:'worker'}}] as AuthUserRow[])expect(()=>service.create(actor,'agent',{request_id:'x'})).toThrow()
    raw.prepare("UPDATE agents SET harness_kind='hermes'").run();expect((await create()).status).toBe(422)
    raw.prepare("UPDATE agents SET harness_kind='pi'").run();raw.prepare("UPDATE memberships SET status='inactive' WHERE user_id=?").run(user.id)
    expect((await create()).status).toBe(404)
    expect(raw.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({n:0})
  })
  it('rejects path, task, device, workspace and permission fields instead of granting execution while creating',async()=>{
    for(const patch of [{request_id:''},{request_id:'bad/request'},{workspace_id:'host-path'},{task_id:'task'},{device_id:'device'},{execution_target:'cloud_sandbox'},{read_only:false}])expect((await post('/agents/agent/conversations',{request_id:'new',...patch})).status).toBe(422)
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM hub_conversation_requests').get()).toEqual({n:0})
  })
  it('does not grant another workspace manager access to private transcripts or execution',async()=>{
    const s=await(await create()).json() as any,db=getDatabase(),bob=db.select().from(users).where(eq(users.username,'bob')).get()!
    db.insert(workspaceMembers).values({id:'manager',organizationId:'org',workspaceId:s.workspace_id,userId:bob.id,role:'manager',status:'active',createdBy:'alice'}).run()
    const actor={...bob,__jwtPayload:{org_id:'org'}} as AuthUserRow
    expect((await(await app(actor).request('/agents/agent/sessions')).json() as any).items).toEqual([])
    for(const path of ['/messages','/runs','/execution'])expect((await app(actor).request(`/agents/agent/sessions/${s.id}${path}`)).status).toBeGreaterThanOrEqual(400)
  })
  it('blocks every legacy execution entry and full-device-loop binding before authorization',async()=>{
    const s=await(await create()).json() as any
    for(const action of ['submit','retry/run','steer/run','follow-up/run','abort/run'])expect((await post(`/agents/agent/sessions/${s.id}/${action}`,{message:'must not run'})).status).toBe(409)
    const now=new Date().toISOString(),node={id:'node',organization_id:'org',user_id:user.id,epoch:'epoch',revoked:0,capabilities_json:'{"privateTaskControl":1}',heartbeat_at:now} as ExecutionNode
    expect(()=>new PrivateExecutionControlService().bind(user,node,{agent_id:'agent',session_id:s.id,enabled:true})).toThrow('此会话由云端智能体执行')
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({n:0})
  })
  it('requires stopped runs and confirmed environment cleanup before deleting',async()=>{
    const s=await(await create()).json() as any,raw=getRawDatabase()
    raw.prepare("INSERT INTO runs(id,organization_id,session_id,workspace_id,state,started_at) VALUES ('run','org',?,?,'running',?)").run(s.id,s.workspace_id,new Date().toISOString())
    expect((await app().request(`/agents/agent/sessions/${s.id}`,{method:'DELETE'})).status).toBe(409)
    expect((await create()).status).toBe(200)
    raw.prepare("UPDATE runs SET state='cancelled'").run()
    raw.prepare("INSERT INTO sandbox_instances(id,organization_id,workspace_id,run_id,provider,policy_digest,created_at,expires_at,state) VALUES ('orphan','org',?,'run','fixture','digest',?,?,'orphaned')").run(s.workspace_id,new Date().toISOString(),new Date(Date.now()+60000).toISOString())
    expect((await app().request(`/agents/agent/sessions/${s.id}`,{method:'DELETE'})).status).toBe(409)
    raw.prepare("UPDATE sandbox_instances SET destroyed_at=? WHERE id='orphan'").run(new Date().toISOString())
    expect((await app().request(`/agents/agent/sessions/${s.id}`,{method:'DELETE'})).status).toBe(200)
  })
})
