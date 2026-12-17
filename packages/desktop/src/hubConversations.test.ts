import '../../api/src/context.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { agents, closeDatabase, getDatabase, getRawDatabase, HttpError, initDatabase, memberships, organizations, users, type AuthUserRow } from '../../core/dist/index.js'
import { HubDatabaseAdapter } from '../../api/src/db/adapter.js'
import { createSessionRoutes } from '../../api/src/routes/sessions.js'
import { createSharedConversationRoutes } from '../../api/src/routes/sharedConversations.js'
import { createPrivateExecutionControlRoutes } from '../../api/src/routes/privateExecutionControl.js'
import createWorkspaceRouter from '../../api/src/routes/workspace.js'
import { CloudSandboxService } from '../../api/src/services/cloudSandboxService.js'
import { CloudLoopTaskService } from '../../api/src/services/cloudLoopTaskService.js'
import { PrivateExecutionControlService } from '../../api/src/services/privateExecutionControlService.js'
import { DesktopPrivateData } from './privateData.js'
import { DesktopHubClient } from './hubClient.js'
import { privateAgentProfile } from './privateAgents.js'

// Only generated test roots use the ACL fixture. OS isolation isn't certified here.
const roots=vi.hoisted(()=>new Set<string>())
vi.mock('@synbeat/local-workspace',async original=>{
  const actual=await original<typeof import('@synbeat/local-workspace')>()
  const temporary=(path:string)=>[...roots].some(root=>{const p=relative(root,path);return !p||!isAbsolute(p)&&p!=='..'&&!p.startsWith('..\\')&&!p.startsWith('../')})
  return {...actual,ensurePrivateDirectory:(path:string)=>{if(temporary(path))mkdirSync(path,{recursive:true});else actual.ensurePrivateDirectory(path)},assertPrivateStorage:(path:string)=>{if(!temporary(path))actual.assertPrivateStorage(path)}}
})
let root:string,user:AuthUserRow,app:Hono,offline=false,loseAck=false
const clients:DesktopPrivateData[]=[],traffic:string[]=[]
beforeEach(()=>{
  root=mkdtempSync(join(realpathSync(tmpdir()),'ax-hub-conversations-'));roots.add(root);vi.stubEnv('SYNBEAT_WORKSPACE_DIR',join(root,'hub-files'))
  closeDatabase();initDatabase(join(root,'hub.sqlite'));const db=getDatabase(),now=new Date().toISOString()
  db.insert(organizations).values({id:'org',slug:'org',name:'Org',createdAt:now}).run()
  db.insert(users).values({publicId:'alice',username:'alice',email:'alice@example.test',passwordHash:'fixture',role:'user',status:'active',createdAt:now}).run()
  user={...db.select().from(users).where(eq(users.username,'alice')).get()!,__jwtPayload:{org_id:'org'}} as AuthUserRow
  db.insert(memberships).values({id:'alice',organizationId:'org',userId:user.id,role:'member',status:'active',createdAt:now}).run()
  db.insert(agents).values({id:'agent',organizationId:'org',name:'Assistant',createdBy:'alice',harnessKind:'pi',harnessConfigJson:'{}',capabilitiesJson:'[]',createdAt:now}).run()
  const adapter=new HubDatabaseAdapter(db,'org'),sandbox=new CloudSandboxService({enabled:true,env:{}})
  app=new Hono();app.use('*',async(c,next)=>{c.set('user',user);await next()})
  app.onError((e,c)=>c.json({detail:e.message},e instanceof HttpError?e.statusCode as 403:500))
  app.route('/api/agents',createSharedConversationRoutes(adapter));app.route('/api/agents',createPrivateExecutionControlRoutes(new PrivateExecutionControlService(),new CloudLoopTaskService(undefined,sandbox),sandbox));app.route('/api/agents',createSessionRoutes(adapter))
  offline=false;loseAck=false;traffic.length=0
})
afterEach(async()=>{for(const client of clients.splice(0))await client.close();closeDatabase();vi.unstubAllEnvs();for(const r of roots)rmSync(r,{recursive:true,force:true});roots.clear()})
function client(name='app',harness:'pi'|'opencode'='pi',hubOpenCode=false,proxyRead?:(path:string)=>Promise<Response>){
  const state=join(root,name)
  const data=new DesktopPrivateData({stateRoot:state,filesRoot:join(root,name+'-files'),deviceId:name,
    user:{user_id:'alice',username:'alice',organization_id:'org',role:'user',membership_role:'member',email:'',hub_capabilities:{unsafe_bypass_allowed:false,shared_private_conversations:true,private_execution_control:true,remote_tool_execution:true,hub_private_conversations:true,hub_opencode_conversations:hubOpenCode}},
    sharedConversations:true,privateExecutionControl:true,
    readHub:async path=>{traffic.push('GET '+path);if(offline)return Response.json({}, {status:503});return proxyRead ? proxyRead(path) : app.request(path)},
    writeHub:async(path,input)=>{traffic.push(input.method+' '+path);if(offline)return Response.json({}, {status:503});const r=await app.request(path,{method:input.method,headers:{'Content-Type':'application/json'},...(input.body?{body:JSON.stringify(input.body)}:{})});if(loseAck&&path.endsWith('/conversations'))throw new Error('Synthetic lost creation acknowledgement');return r},
  });clients.push(data)
  data.store.saveProfile({...privateAgentProfile({name:'Assistant',harness_kind:harness},'alice'),id:'agent'});data.store.markSharedAgent('agent')
  const call=async(path:string,method='GET',body?:unknown)=>{
    const r=await data.handle(new Request('synbeat://team/api/desktop/private/agents/agent'+path,{method,...(body?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})}))
    expect(r).toBeDefined();return r!
  }
  return {data,call,state}
}
describe('App and Web use the same Hub conversation',()=>{
  it('opens the Web cloud file root from App My Space while keeping local files separate', async () => {
    app.route('/api/workspace', createWorkspaceRouter())
    const created = await app.request('/api/agents/agent/conversations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ request_id: 'file-center' }) })
    expect(created.status).toBe(201)
    const session = await created.json() as { id: string; workspace_id: string }
    const sessionFiles = `/api/workspace/workspaces/${session.workspace_id}/files`
    const seed = await app.request(`${sessionFiles}/new?session_id=${session.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'report.md', content: 'From Web' }) })
    expect(seed.status).toBe(201)

    const sent: string[] = []
    const f = client('app', 'pi', false, path => desktop(path))
    const me = { user_id: 'alice', username: 'alice', organization_id: 'org', role: 'user' }
    const gateway = new DesktopHubClient('https://hub.fixture', {
      startSession: async () => {}, endSession: async () => {}, localRequest: request => f.data.handle(request),
      fetch: async (input, init) => {
        const url = new URL(String(input)), path = url.pathname + url.search
        if (path.endsWith('/login')) return Response.json({ access_token: 'fixture-token' })
        if (path.endsWith('/auth/me')) return Response.json(me)
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-token')
        sent.push(path)
        return app.request(path, init)
      },
    })
    const desktop = (path: string, init?: RequestInit) => gateway.proxy(new Request(`synbeat://team${path}`, init))
    expect((await desktop('/api/hub/auth/login', { method: 'POST', body: '{}' })).status).toBe(200)
    const cloud = '/api/workspace/workspaces/hub%3Auser-root/files'
    const local = '/api/workspace/workspaces/user-root/files'
    const root = await (await desktop(cloud + '/directory')).json() as { entries: Array<{ path: string; space_kind?: string }> }
    const folder = root.entries.find(entry => entry.space_kind === 'agent')?.path
    expect(folder).toBeDefined()
    const directory = '/directory?' + new URLSearchParams({ path: folder! })
    for (const workspace of [cloud]) {
      expect(await (await desktop(workspace + directory)).json()).toMatchObject({ entries: [{ path: `${folder}/report.md` }] })
    }
    const report = new URLSearchParams({ path: `${folder}/report.md` })
    expect(await (await desktop(cloud + '/read?' + report)).json()).toMatchObject({ content: 'From Web' })

    const form = new FormData()
    form.set('file', new File(['From App'], 'from-app.md'))
    form.set('path', folder!)
    expect((await desktop(cloud, { method: 'POST', body: form })).status).toBe(201)
    expect(await (await app.request(`${sessionFiles}/read?path=from-app.md&session_id=${session.id}`)).json()).toMatchObject({ content: 'From App' })
    const before = sent.length
    const localRoot = await (await desktop(local + '/directory')).json()
    expect(localRoot).toMatchObject({ entries: [{ workspace_id: 'local-agent:agent', storage: 'local' }] })
    expect(sent.slice(before).every(path => !path.includes('/files'))).toBe(true)
    await gateway.logout()
    expect((await desktop(cloud + '/directory')).status).toBe(401)
  })

  it.skipIf(process.platform==='win32')('shares an App-created OpenCode conversation and its cloud grant with the Web',async()=>{
    getRawDatabase().prepare("UPDATE agents SET harness_kind='opencode' WHERE id='agent'").run()
    vi.stubEnv('SYNBEAT_OPENCODE_BIN',process.execPath)
    const older=client('older','opencode')
    expect((await older.call('/conversations','POST',{request_id:'old'})).status).toBe(422)
    const f=client('app','opencode',true)
    const created=await f.call('/conversations','POST',{request_id:'opencode'})
    expect(created.status,await created.clone().text()).toBe(201)
    const session=await created.json() as {id:string;workspace_id:string}
    const selected=await f.call(`/sessions/${session.id}/execution-environment`,'POST',
      {mode:'cloud_loop',execution_target:'cloud_sandbox',workspace_id:session.workspace_id,read_only:false,project_memory:false})
    expect(selected.status,await selected.clone().text()).toBe(200)
    const execution=await app.request(`/api/agents/agent/sessions/${session.id}/execution`)
    expect(await execution.json()).toMatchObject({binding:{execution_mode:'cloud_loop',execution_target:'cloud_sandbox',workspace_ref:session.workspace_id}})
    expect(f.data.store.hubConversation(session.id)?.kind).toBe('hub-loop')
  })
  it('retries a lost create acknowledgement without a second session or a local orphan',async()=>{
    const f=client();loseAck=true
    expect((await f.call('/conversations','POST',{request_id:'intent'})).status).toBe(503)
    expect(f.data.store.sessions('agent')).toEqual([])
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({n:1})
    loseAck=false
    const r=await f.call('/conversations','POST',{request_id:'intent'}),s=await r.json() as any
    expect(r.status).toBe(201);expect(s.execution_kind).toBe('hub-loop')
    expect(f.data.store.hubConversation(s.id)?.workspace_id).toBe(s.workspace_id)
    expect((await(await app.request('/api/agents/agent/sessions')).json() as any).items.map((x:any)=>x.id)).toEqual([s.id])
    expect((await(await f.call('/sessions')).json() as any).items.map((x:any)=>x.id)).toEqual([s.id])
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({n:1})
  })
  it('opens Web-created history from another App without writing transcripts into its local store or outbox',async()=>{
    const created=await app.request('/api/agents/agent/conversations',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({request_id:'web'})}),s=await created.json() as any
    const now=new Date().toISOString(),raw=getRawDatabase()
    raw.prepare("INSERT INTO runs(id,organization_id,session_id,workspace_id,state,started_at,ended_at) VALUES ('turn','org',?,?,'completed',?,?)").run(s.id,s.workspace_id,now,now)
    raw.prepare("INSERT INTO messages(organization_id,run_id,role,content,created_at) VALUES ('org','turn','assistant','Hub history on every device',?)").run(now)
    const f=client('other-app'),list=await(await f.call('/sessions')).json() as any
    expect(list.items[0]).toMatchObject({id:s.id,execution_kind:'hub-loop',storage:'hub'})
    const messages=await(await f.call(`/sessions/${s.id}/messages`)).json() as any
    expect(messages.items[0].content).toBe('Hub history on every device')
    expect(f.data.store.messages('agent',s.id)).toEqual([])
    await f.call('/conversation-sync','POST',{})
    expect(traffic.some(p=>p.includes('/shared-history'))).toBe(false)
    expect(()=>f.data.store.beginRun('agent',s.id,'must not execute locally')).toThrow('会话必须由 Hub 管理')
  })
  it('selects a cloud project via the App and preserves the separate local workspace without authorizing device tools',async()=>{
    const f=client(),s=await(await f.call('/conversations','POST',{request_id:'cloud'})).json() as any,local=f.data.store.session('agent',s.id).workspace_id
    expect((await f.call(`/sessions/${s.id}/submit`,'POST',{message:'no environment',workspace_id:local})).status).toBe(409)
    expect((await f.call(`/sessions/${s.id}/execution-environment`,'POST',{mode:'device_loop',workspace_id:local,read_only:false,project_memory:false})).status).toBe(409)
    const applied=await f.call(`/sessions/${s.id}/execution-environment`,'POST',{mode:'cloud_loop',execution_target:'cloud_sandbox',workspace_id:s.workspace_id,read_only:true,project_memory:false})
    expect(applied.status,await applied.clone().text()).toBe(200)
    const view=await(await app.request(`/api/agents/agent/sessions/${s.id}/execution`)).json() as any
    expect(view.binding).toMatchObject({enabled:true,execution_target:'cloud_sandbox',workspace_ref:s.workspace_id})
    expect(f.data.store.session('agent',s.id).workspace_id).toBe(local)
    expect(f.data.store.remoteConsent(s.id)?.enabled).not.toBe(1);expect(f.data.store.cloudToolConsent(s.id)?.enabled).not.toBe(1)
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({n:0})
  })
  it('does not create a local replacement while offline and persists the Hub reference',async()=>{
    const f=client(),s=await(await f.call('/conversations','POST',{request_id:'stored'})).json() as any
    offline=true
    expect((await f.call('/conversations','POST',{request_id:'offline'})).status).toBe(503)
    expect(f.data.store.sessions('agent')).toHaveLength(1)
    expect((await(await f.call('/sessions')).json() as any).items[0]).toMatchObject({id:s.id,execution_kind:'hub-loop',shared:true})
    expect((await f.call(`/sessions/${s.id}/messages`)).status).toBe(503)
    expect((await f.call(`/sessions/${s.id}/submit`,'POST',{message:'no fallback',workspace_id:f.data.store.session('agent',s.id).workspace_id})).status).toBe(409)
    await f.data.close();clients.splice(clients.indexOf(f.data),1)
    const inspect=new DatabaseSync(join(f.state,'private.sqlite'))
    expect(inspect.prepare('PRAGMA user_version').get()?.user_version).toBe(15)
    expect(inspect.prepare('SELECT workspace_id FROM hub_conversation_sessions WHERE session_id=?').get(s.id)?.workspace_id).toBe(s.workspace_id);inspect.close()
  })
})
