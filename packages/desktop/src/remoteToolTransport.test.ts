import '../../api/src/context.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { initDatabase, closeDatabase, getDatabase, getRawDatabase, organizations, users, memberships, workspaces, workspaceMembers, agents, llmProviders, HttpError, type AuthUserRow } from '../../core/dist/index.js'
import { CloudLoopTaskService, stopCloudToolTasks } from '../../api/src/services/cloudLoopTaskService.js'
import { createPrivateExecutionControlRoutes } from '../../api/src/routes/privateExecutionControl.js'
import { desktopNodeCapabilities, type ExecutionNodeRegistration } from '@synbeat/types'
import { AgentMemoryService } from '../../api/src/services/agentMemoryService.js'
import { RemoteToolQueueService } from '../../api/src/services/remoteToolQueueService.js'
import { createExecutionNodeRoutes } from '../../api/src/routes/executionNodes.js'
import { RemoteToolClient } from '../../harness/src/remote-tool-client.js'
import { DesktopRemoteToolPeer } from './remoteToolPeer.js'
import { CloudToolConsent } from './cloudToolConsent.js'
import { privateAgentProfile } from './privateAgents.js'
import { PrivateStore } from './privateStore.js'
import { SandboxFileClient } from './sandboxFileClient.js'
import { remoteToolExecutor } from './remoteToolExecutor.js'
import type { RemoteToolSandboxFactory } from './remoteToolSandbox.js'

vi.mock('../../api/src/routes/desktopModel.js', () => ({ createDesktopModelRoutes: () => { throw new Error('Tool worker must not request a model.') } }))
vi.mock('../../api/src/services/nodeArtifactService.js', () => ({ publishNodeArtifacts: () => { throw new Error('Unexpected publication.') } }))
const fixtures = vi.hoisted(() => new Set<string>())
vi.mock('@synbeat/local-workspace', async original => {
  const actual = await original<typeof import('@synbeat/local-workspace')>()
  const allowed = (path: string) => [...fixtures].some(root => { const p = relative(root, path); return !p || !isAbsolute(p) && p !== '..' && !p.startsWith('..\\') && !p.startsWith('../') })
  return { ...actual, ensurePrivateDirectory: (path: string) => { if (allowed(path)) mkdirSync(path, { recursive: true }); else actual.ensurePrivateDirectory(path) }, assertPrivateStorage: (path: string) => { if (!allowed(path)) actual.assertPrivateStorage(path) } }
})
const peers: DesktopRemoteToolPeer[] = [], stores: PrivateStore[] = [], timers: ReturnType<typeof setInterval>[] = [], runs: Array<ReturnType<RemoteToolQueueService['openRun']>> = []
const device = 'desktop-11111111-1111-1111-1111-111111111111'
beforeEach(() => { closeDatabase(); initDatabase(':memory:') })
afterEach(async () => {
  for (const timer of timers.splice(0)) clearInterval(timer)
  await stopCloudToolTasks()
  for (const peer of peers.splice(0)) await peer.close()
  for (const run of runs.splice(0)) run.close()
  for (const store of stores.splice(0)) store.close()
  closeDatabase()
  for (const root of fixtures) rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  fixtures.clear()
})
async function fixture(localConsent = true) {
  const allowedSessions=new Set(['chat'])
  const db = getDatabase(), raw = getRawDatabase(), now = new Date().toISOString()
  db.insert(organizations).values({ id: 'org', slug: 'org', name: 'Org', createdAt: now }).run()
  db.insert(users).values({ publicId: 'alice', username: 'alice', email: 'alice@example.test', passwordHash: 'x', role: 'user', status: 'active', createdAt: now }).run()
  const user = db.select().from(users).where(eq(users.publicId, 'alice')).get()! as AuthUserRow
  Object.assign(user, { __jwtPayload: { org_id: 'org' } })
  db.insert(memberships).values({ id: 'member', organizationId: 'org', userId: user.id, role: 'member', status: 'active', createdAt: now }).run()
  db.insert(workspaces).values({ id: 'workspace', organizationId: 'org', slug: 'workspace', name: 'Project', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
  db.insert(workspaceMembers).values({ id: 'owner', organizationId: 'org', workspaceId: 'workspace', userId: user.id, role: 'owner', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
  db.insert(agents).values({ id: 'agent', organizationId: 'org', name: 'Assistant', createdBy: 'alice', harnessKind: 'pi', harnessConfigJson: '{}', capabilitiesJson: '[]', createdAt: now }).run()
  getRawDatabase().prepare("INSERT INTO sessions(id,organization_id,agent_id,user_id,workspace_id,scope,runtime_session_json,created_at) VALUES (?,'org','agent',?,'workspace','private',?,?)").run('chat',user.id,JSON.stringify({type:'pi',id:'chat',metadata:{execution_location:'hub-loop'}}),new Date().toISOString())
  const app = new Hono<{ Variables: { user: AuthUserRow } }>()
  app.onError((error, c) => c.json({ detail: error.message }, error instanceof HttpError ? error.statusCode as 403 : 500))
  app.use('*', async (c, next) => { c.set('user', user); await next() })
  app.route('/', createExecutionNodeRoutes({} as any))
  app.route('/agents',createPrivateExecutionControlRoutes())
  const requests: string[] = []
  const json = async (path: string, body: unknown, reg?: ExecutionNodeRegistration) => {
    requests.push(path)
    const response = await app.request('http://fixture.invalid' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(reg ? { 'x-synbeat-node-epoch': reg.epoch, 'x-synbeat-node-token': reg.token } : {}) }, body: JSON.stringify(body) })
    const value = await response.json() as any
    if (!response.ok) throw new Error(`${response.status}: ${value.detail}`)
    return value
  }
  const reg = await json('/nodes/register', { version: 2, deviceId: device, capabilities: desktopNodeCapabilities(['pi'], 'win32', false, true, false, true) }) as ExecutionNodeRegistration
  const queue = new RemoteToolQueueService()
  const root = mkdtempSync(join(tmpdir(), 'ax-tool-wire-')); fixtures.add(root)
  const workspace = join(root, 'device'), cloud = join(root, 'cloud'); mkdirSync(workspace); mkdirSync(cloud)
  writeFileSync(join(cloud, 'report.txt'), 'CLOUD MUST STAY UNCHANGED')
  let launches = 0, releases = 0, failAck = false, enabled = localConsent
  const factory: RemoteToolSandboxFactory = async request => {
    launches++
    // This real child verifies transport/worker behavior. OS protection is substituted here.
    const child = spawn(process.execPath, [fileURLToPath(new URL('../../runtime-executor/dist/tool-worker.js', import.meta.url)), ...(request.run.readOnly ? ['--read-only'] : [])], { cwd: request.workspace, env: { PATH: dirname(process.execPath), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const wait = new Promise<{ exitCode: number; signal: string | null }>((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => resolve({ exitCode: code ?? 1, signal })) })
    const processHandle = { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, wait, stop: async () => { child.kill(); await wait } }
    const client = new SandboxFileClient(processHandle)
    const stop = () => { void processHandle.stop() }; request.signal.addEventListener('abort', stop, { once: true })
    return { release: async () => { releases++; request.signal.removeEventListener('abort', stop); await client.close() }, execute: remoteToolExecutor({ workspace: request.workspace, readOnly: request.run.readOnly, executable: process.execPath, readRoots: [], getPermissionMode:()=>request.run.permissionMode||'request', sandboxFile: (op, signal) => client.execute(op, signal), approve: request.approve }), close: async () => { request.signal.removeEventListener('abort', stop); await client.close() } }
  }
  const makePeer = (store: PrivateStore) => {
    stores.push(store)
    const peer = new DesktopRemoteToolPeer(store, { organizationId: 'org', userId: 'alice', factory, busyAgents: () => [], authorizeRun: async run => {
      const s = run.scope
      if (!enabled || !allowedSessions.has(s.sessionId) || s.agentId !== 'agent' || s.consentId !== 'fresh-local-consent' || s.workspaceRef !== 'opaque-workspace') throw new Error('No independent local consent.')
      return { workspace, approve: async () => false }
    } }); peers.push(peer)
    peer.connected(reg, async (suffix, body) => { const ack = await json('/nodes/' + reg.nodeId + suffix, body, reg); if (failAck) throw new Error('Synthetic lost acknowledgement'); return ack })
    return peer
  }
  const profileRoot = join(root, 'profile'), store = new PrivateStore(profileRoot), peer = makePeer(store)
  await json('/nodes/' + reg.nodeId + '/tool-bindings', { agent_id: 'agent', session_id: 'chat', enabled: true, consent_id: 'fresh-local-consent', workspace_ref: 'opaque-workspace', workspace_name: 'Fixture', read_only: false }, reg)
  raw.prepare("INSERT INTO runs(id,organization_id,session_id,state,started_at) VALUES ('cloud-run','org','chat','running',?)").run(now)
  const run = queue.openRun(user, 'agent', 'chat', 'cloud-run', { deadlineAt: Date.now() + 60_000 }); runs.push(run)
  const poll = async (target = peer) => { const reply = await json('/nodes/' + reg.nodeId + '/poll', { commandCursors: {}, tool_execution: target.pollInput() }, reg); await target.accept(reply.tool_execution) }
  const timer = setInterval(() => { void poll().catch(() => undefined) }, 40); timers.push(timer)
  return { allowSession:(sid:string)=>allowedSessions.add(sid),peer, store, run, workspace, cloud, requests, profileRoot, makePeer, poll, app, json, user, factory, reg, queue, client: new RemoteToolClient(run.scope, run.deadlineAt, run.transport), launches: () => launches, releases: () => releases, revoke: () => { enabled = false }, loseAck: () => { failAck = true }, restoreAck: () => { failAck = false }, stopPoll: () => clearInterval(timer) }
}

describe('HTTP queue → outbound peer → standalone file worker', () => {
  it('applies saved permission changes to the next device tool in the same environment', async () => {
    const f=await fixture(),path=join(f.cloud,'report.txt')
    const select=(mode:string)=>f.json('/agents/agent/sessions/chat/execution/permission-mode',{expected_consent_id:'fresh-local-consent',permission_mode:mode})
    await expect(f.client.execute('first',{operation:'read',path})).rejects.toThrow('not approved')
    await select('full')
    expect(await f.client.execute('second',{operation:'read',path})).toMatchObject({output:'CLOUD MUST STAY UNCHANGED'})
    await select('request')
    await expect(f.client.execute('third',{operation:'read',path})).rejects.toThrow('not approved')
    await select('auto')
    expect(await f.client.execute('fourth',{operation:'read',path})).toMatchObject({output:'CLOUD MUST STAY UNCHANGED'})
    expect(f.launches()).toBe(1)
  },30000)
  it('reuses one App grant in two private chats without importing either one on the computer', async () => {
    const f = await fixture()
    f.stopPoll()
    f.run.close()
    const raw = getRawDatabase(), now = new Date().toISOString()
    raw.prepare("UPDATE runs SET state='completed' WHERE id='cloud-run'").run()
    for (const sid of ['chat-two', 'chat-offline']) {
      raw.prepare("INSERT INTO sessions(id,organization_id,agent_id,user_id,workspace_id,scope,runtime_session_json,created_at) VALUES (?,'org','agent',?,'workspace','private',?,?)").run(sid, f.user.id, JSON.stringify({ type: 'pi', id: sid, metadata: { execution_location: 'hub-loop' } }), now)
    }
    f.store.saveProfile({ ...privateAgentProfile({ name: 'Fixture' }, 'alice'), id: 'agent' })
    f.store.markSharedAgent('agent')
    const owner = new CloudToolConsent(f.store, { organizationId: 'org', userId: 'alice', factory: f.factory, workspace: () => f.workspace, busyAgents: () => [] })
    peers.push(owner.peer)
    owner.peer.connected(f.reg, (suffix, value) => f.json('/nodes/' + f.reg.nodeId + suffix, value, f.reg))
    const workspace = f.store.workspaceChoices('agent').current_id
    const path = '/agents/agent/device-workspaces'
    const { id } = await owner.grantWorkspace('agent', workspace, false, true)
    const listed = await (await f.app.request(path)).json() as { items: Array<{ id: string; online: boolean; workspace_id: string }> }
    expect(listed.items).toEqual([expect.objectContaining({ id, workspace_id: workspace, online: true })])
    const phone = '11111111-2222-4333-8444-555555555555'
    await f.json('/devices/mobile-presence', { id: phone, platform: 'android' })
    const devices = await (await f.app.request('/devices')).json() as { phones: unknown[]; computers: unknown[] }
    expect(devices.phones).toEqual([expect.objectContaining({ id: phone, online: true })])
    expect(devices.computers).toEqual([expect.objectContaining({ id: f.reg.nodeId, platform: 'win32', online: true })])
    const poll = setInterval(() => { void f.poll(owner.peer).catch(() => undefined) }, 40)
    timers.push(poll)
    const select = (sid: string) => f.json('/agents/agent/sessions/' + sid + '/execution/device-workspace', { grant_id: id, mode: 'cloud_loop' })
    const selectionA = await select('chat'), selectionB = await select('chat-two')
    expect(selectionA.binding.workspace_ref).toBe(workspace)
    expect(selectionA.binding.consent_id).not.toBe(selectionB.binding.consent_id)
    expect((await select('chat')).binding.consent_id).toBe(selectionA.binding.consent_id)
    await expect(f.json('/nodes/' + f.reg.nodeId + '/tool-bindings', {
      agent_id: 'agent', session_id: 'chat-two', consent_id: selectionA.binding.consent_id,
      workspace_ref: workspace, workspace_name: 'Fixture', read_only: false, enabled: true,
    }, f.reg)).rejects.toThrow('请从会话中选择')
    expect(f.store.sessions('agent')).toEqual([])

    const runId = 'second-chat-run'
    raw.prepare("INSERT INTO runs(id,organization_id,session_id,state,started_at) VALUES (?,'org','chat-two','running',?)").run(runId, now)
    const run = f.queue.openRun(f.user, 'agent', 'chat-two', runId, { deadlineAt: Date.now() + 60_000 })
    runs.push(run)
    expect(run.projectMemory).toBe(true)
    const client = new RemoteToolClient(run.scope, run.deadlineAt, run.transport)
    await client.execute('second-chat-write', { operation: 'write', path: 'report.txt', content: 'REMOTE DEVICE FILE' }, new AbortController().signal)
    expect(readFileSync(join(f.workspace, 'report.txt'), 'utf8')).toBe('REMOTE DEVICE FILE')
    expect(readFileSync(join(f.cloud, 'report.txt'), 'utf8')).toBe('CLOUD MUST STAY UNCHANGED')

    raw.prepare("UPDATE desktop_execution_nodes SET revoked=1,heartbeat_at='2000-01-01' WHERE id=?").run(f.reg.nodeId)
    clearInterval(poll)
    expect((await select('chat-offline')).binding).toMatchObject({ online: false, enabled: true })
    const firstView = await (await f.app.request('/agents/agent/sessions/chat/execution')).json() as { binding: { online: boolean; enabled: boolean } }
    expect(firstView.binding).toMatchObject({ online: false, enabled: true })
    expect((await f.app.request(path + '/' + id, { method: 'DELETE' })).status).toBe(200)
    expect(() => run.assertActive()).toThrow()
    for (const sid of ['chat', 'chat-two', 'chat-offline']) {
      await expect(select(sid)).rejects.toThrow('授权已失效')
      const view = await (await f.app.request('/agents/agent/sessions/' + sid + '/execution')).json() as { binding?: { enabled: boolean } }
      expect(view.binding?.enabled ?? false).toBe(false)
    }
  })
  it('writes space memory through the file worker and refuses a stale document snapshot',async()=>{
    const f=await fixture(),signal=new AbortController().signal
    writeFileSync(join(f.workspace,'AGENTS.md'),'- Existing\n')
    await f.client.execute('space-write',{operation:'write',path:'AGENTS.md',content:'- Existing\n- New fact\n',expectedContent:'- Existing\n'},signal)
    expect(readFileSync(join(f.workspace,'AGENTS.md'),'utf8')).toContain('New fact')
    await expect(f.client.execute('space-stale',{operation:'write',path:'AGENTS.md',content:'- Overwritten',expectedContent:'- Existing\n'},signal)).rejects.toThrow()
    expect(readFileSync(join(f.workspace,'AGENTS.md'),'utf8')).toContain('New fact')
  })
  it('refreshes root project notes through a real file worker before each Pi turn and drops them when disabled',async()=>{
    const f=await fixture(),requests:any[]=[]
    f.run.close();getRawDatabase().prepare("UPDATE runs SET state='completed' WHERE id='cloud-run'").run()
    const node=getRawDatabase().prepare('SELECT * FROM desktop_execution_nodes LIMIT 1').get() as any
    const binding={agent_id:'agent',session_id:'chat',enabled:true,read_only:true,project_memory:true,consent_id:'fresh-local-consent',workspace_ref:'opaque-workspace',workspace_name:'Fixture'}
    new RemoteToolQueueService().bind(f.user,node,binding)
    const server=createServer(async(request,response)=>{
      let body='';for await(const chunk of request)body+=chunk;requests.push(JSON.parse(body))
      response.writeHead(200,{'Content-Type':'text/event-stream'})
      const send=(type:string,value:Record<string,unknown>)=>response.write(`event: ${type}\ndata: ${JSON.stringify({type,...value})}\n\n`)
      send('message_start',{message:{id:'project-'+requests.length,type:'message',role:'assistant',model:'fixture',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}})
      send('content_block_start',{index:0,content_block:{type:'text',text:''}});send('content_block_delta',{index:0,delta:{type:'text_delta',text:'Acknowledged current instructions.'}})
      send('content_block_stop',{index:0});send('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:5}});send('message_stop',{});response.end()
    })
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
    try{
      getDatabase().insert(llmProviders).values({id:'project-provider',organizationId:'org',userId:f.user.id,name:'Fixture',kind:'anthropic',apiKey:'fixture-only',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}`,modelsJson:'["fixture"]',enabled:true,createdAt:new Date().toISOString()}).run()
      const base='/agents/agent/sessions/chat/execution',service=new CloudLoopTaskService()
      await f.json(base+'/config',{provider_id:'project-provider',model:'fixture'})
      for(const [i,fact] of ['PROJECT_ALPHA','PROJECT_BETA'].entries()){
        writeFileSync(join(f.workspace,'AGENTS.md'),'- '+fact)
        await f.json(base+'/tasks',{message:'Use the current project conventions.',request_id:'project-'+i})
        await vi.waitFor(()=>expect(service.view(f.user,'agent','chat').task?.state).toBe('completed'),{timeout:60000})
        expect(JSON.stringify(requests[i].system)).toContain(fact)
      }
      expect(JSON.stringify(requests[1])).not.toContain('PROJECT_ALPHA')
      new RemoteToolQueueService().bind(f.user,node,{...binding,project_memory:false})
      await f.json(base+'/tasks',{message:'Continue without automatic project notes.',request_id:'project-disabled'})
      await vi.waitFor(()=>expect(service.view(f.user,'agent','chat').task?.state).toBe('completed'),{timeout:60000})
      expect(JSON.stringify(requests[2])).not.toMatch(/PROJECT_ALPHA|PROJECT_BETA/)
      expect(f.launches()).toBe(2)
      expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM remote_tool_calls').get()).toEqual({n:2})
      expect(getRawDatabase().prepare("SELECT COUNT(*) AS n FROM messages WHERE tool_name='project_memory'").get()).toEqual({n:4})
      expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM agent_memories').get()).toEqual({n:0})
      expect(readFileSync(join(f.workspace,'AGENTS.md'),'utf8')).toBe('- PROJECT_BETA')
    }finally{await stopCloudToolTasks();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}
  },120000)
  it('saves Hub private memory through a real Pi worker, recalls it in another session and respects a later forget',async()=>{
    const f=await fixture(),requests:any[]=[]
    f.run.close();getRawDatabase().prepare("UPDATE runs SET state='completed' WHERE id='cloud-run'").run()
    const fact='Reports lead with conclusions'
    const server=createServer(async(request,response)=>{
      let body='';for await(const chunk of request)body+=chunk
      requests.push(JSON.parse(body));const step=requests.length,tool=step===1||step===3
      response.writeHead(200,{'Content-Type':'text/event-stream'})
      const send=(type:string,value:Record<string,unknown>)=>response.write(`event: ${type}\ndata: ${JSON.stringify({type,...value})}\n\n`)
      send('message_start',{message:{id:'memory-'+step,type:'message',role:'assistant',model:'fixture',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}})
      send('content_block_start',{index:0,content_block:tool?{type:'tool_use',id:'memory-call-'+step,name:'memory',input:{}}:{type:'text',text:''}})
      send('content_block_delta',{index:0,delta:tool?{type:'input_json_delta',partial_json:JSON.stringify(step===1?{action:'remember',scope:'agent',content:fact}:{action:'recall',scope:'agent'})}:{type:'text_delta',text:'Memory operation finished.'}})
      send('content_block_stop',{index:0});send('message_delta',{delta:{stop_reason:tool?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:5}});send('message_stop',{});response.end()
    })
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
    try{
      getDatabase().insert(llmProviders).values({id:'memory-provider',organizationId:'org',userId:f.user.id,name:'Fixture',kind:'anthropic',apiKey:'fixture-only',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}`,modelsJson:'["fixture"]',enabled:true,createdAt:new Date().toISOString()}).run()
      const first='/agents/agent/sessions/chat/execution',service=new CloudLoopTaskService()
      await f.json(first+'/config',{provider_id:'memory-provider',model:'fixture'})
      await f.json(first+'/tasks',{message:'Remember my stable reporting preference.',request_id:'remember-request'})
      await vi.waitFor(()=>expect(service.view(f.user,'agent','chat').task?.state).toBe('completed'),{timeout:60000})
      const savedResult=requests[1].messages.flatMap((m:any)=>m.content).find((block:any)=>block.type==='tool_result')
      expect(JSON.parse(typeof savedResult.content==='string'?savedResult.content:savedResult.content.map((b:any)=>b.text||'').join(''))).toMatchObject({status:'saved',scope:'agent',version:1})
      f.allowSession('another-chat')
  getRawDatabase().prepare("INSERT INTO sessions(id,organization_id,agent_id,user_id,workspace_id,scope,runtime_session_json,created_at) VALUES (?,'org','agent',?,'workspace','private',?,?)").run('another-chat',f.user.id,JSON.stringify({type:'pi',id:'another-chat',metadata:{execution_location:'hub-loop'}}),new Date().toISOString())
      const node=getRawDatabase().prepare('SELECT * FROM desktop_execution_nodes LIMIT 1').get() as any
      new RemoteToolQueueService().bind(f.user,node,{agent_id:'agent',session_id:'another-chat',enabled:true,read_only:false,consent_id:'fresh-local-consent',workspace_ref:'opaque-workspace',workspace_name:'Fixture'})
      const next='/agents/agent/sessions/another-chat/execution'
      await f.json(next+'/config',{provider_id:'memory-provider',model:'fixture'})
      await f.json(next+'/tasks',{message:'Recall my reporting preference.',request_id:'recall-request'})
      await vi.waitFor(()=>expect(service.view(f.user,'agent','another-chat').task?.state).toBe('completed'),{timeout:60000})
      expect(JSON.stringify(requests[2].system)).toContain(fact)
      expect(JSON.stringify(requests[3].messages)).toContain(fact)
      new AgentMemoryService().update(f.user,'agent',{content:'',expected_version:1})
      await f.json(next+'/tasks',{message:'Continue with current memory only.',request_id:'after-forget-request'})
      await vi.waitFor(()=>expect(service.view(f.user,'agent','another-chat').task?.state).toBe('completed'),{timeout:60000})
      expect(JSON.stringify(requests[4])).not.toContain(fact)
      expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM remote_tool_calls').get()).toEqual({n:0});expect(f.launches()).toBe(0)
      expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM agent_memory_calls').get()).toEqual({n:2})
      expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM agent_memories').get()).toEqual({n:1})
    }finally{await stopCloudToolTasks();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}
  },120000)
  it('restores real Pi tool context and automatic compaction across independent cloud workers without replaying tools',async()=>{
    const f=await fixture(),requests:any[]=[],keys:unknown[]=[]
    let regular=0,summaries=0
    f.run.close();getRawDatabase().prepare("UPDATE runs SET state='completed' WHERE id='cloud-run'").run()
    writeFileSync(join(f.workspace,'note.txt'),'DEVICE_CONTEXT_ONLY')
    const server=createServer(async(request,response)=>{
      let text='';for await(const bytes of request)text+=bytes
      const body=JSON.parse(text),summary=!body.tools?.length
      requests.push(body);keys.push(request.headers['x-api-key']||request.headers.authorization)
      const step=summary?0:++regular
      if(summary)summaries++
      response.writeHead(200,{'Content-Type':'text/event-stream'})
      const send=(type:string,value:Record<string,unknown>)=>response.write(`event: ${type}\ndata: ${JSON.stringify({type,...value})}\n\n`)
      send('message_start',{message:{id:'msg-'+requests.length,type:'message',role:'assistant',model:'fixture',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:step===4?120000:10,output_tokens:0}}})
      const tool=step>0&&step<3
      send('content_block_start',{index:0,content_block:tool?{type:'tool_use',id:'tool-'+step,name:step===1?'read':'write',input:{}}:{type:'text',text:''}})
      send('content_block_delta',{index:0,delta:tool?{type:'input_json_delta',partial_json:JSON.stringify(step===1?{path:'note.txt'}:{path:'result.txt',content:'DEVICE_WRITE_ONLY'})}:{type:'text_delta',text:summary?'VERIFIED_SUMMARY: read DEVICE_CONTEXT_ONLY; wrote result.txt; continue from this progress.':step===4?'Long task progress: '+ 'x'.repeat(90000):'Device task completed.'}})
      send('content_block_stop',{index:0});send('message_delta',{delta:{stop_reason:tool?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:5}});send('message_stop',{});response.end()
    })
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
    try{
      getDatabase().insert(llmProviders).values({id:'fixture-provider',organizationId:'org',userId:f.user.id,name:'Fixture',kind:'anthropic',apiKey:'fixture-only',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}`,modelsJson:'["fixture"]',enabled:true,createdAt:new Date().toISOString()}).run()
      const service=new CloudLoopTaskService()
      const prefix='/agents/agent/sessions/chat/execution'
      await f.json(prefix+'/config',{provider_id:'fixture-provider',model:'fixture'})
      const task=await f.json(prefix+'/tasks',{message:'Read note.txt, write result.txt, then answer.',request_id:'first-cloud-request'})
      expect((await f.json(prefix+'/tasks',{message:task.message,request_id:'first-cloud-request'})).id).toBe(task.id)
      await vi.waitFor(()=>expect(service.view(f.user,'agent','chat').task?.state).toBe('completed'),{timeout:60000})
      expect(requests).toHaveLength(3);expect(JSON.stringify(requests[1].messages)).toContain('DEVICE_CONTEXT_ONLY')
      expect(readFileSync(join(f.workspace,'result.txt'),'utf8')).toBe('DEVICE_WRITE_ONLY');expect(f.launches()).toBe(1)
      expect(getRawDatabase().prepare("SELECT role,content FROM messages WHERE run_id=? AND role IN ('user','assistant') ORDER BY id").all(task.id)).toEqual([{role:'user',content:task.message},{role:'assistant',content:'Device task completed.'}])
      expect(getRawDatabase().prepare("SELECT COUNT(*) AS n FROM messages WHERE run_id=? AND role IN ('toolCall','toolResult')").get(task.id)).toEqual({n:4})
      expect(JSON.parse((getRawDatabase().prepare("SELECT checkpoint_json FROM cloud_tool_contexts WHERE session_id='chat'").get() as any).checkpoint_json).data.messages.some((m:any)=>m.role==='toolResult'&&JSON.stringify(m).includes('DEVICE_CONTEXT_ONLY'))).toBe(true)
      getRawDatabase().prepare("UPDATE llm_providers SET api_key='' WHERE id='fixture-provider'").run()
      vi.stubEnv('ANTHROPIC_API_KEY','SYNTHETIC_KEY_MUST_NOT_ENTER_REQUEST')
      await f.json(prefix+'/tasks',{message:'Continue this conversation.',request_id:'second-cloud-request'})
      await vi.waitFor(()=>expect(service.view(f.user,'agent','chat').task?.state).toBe('completed'),{timeout:60000})
      expect(JSON.stringify(requests[3].messages)).toContain('Device task completed.')
      expect(JSON.stringify(requests[3].messages)).toContain('DEVICE_CONTEXT_ONLY')
      expect(JSON.stringify(requests[3].messages)).toContain('tool_result')
      expect(keys[0]).toBe('fixture-only');expect(keys[3]).toBe('synbeat-no-key')
      expect(summaries).toBeGreaterThan(0)
      const compacted=JSON.parse((getRawDatabase().prepare("SELECT checkpoint_json FROM cloud_tool_contexts WHERE session_id='chat'").get() as any).checkpoint_json)
      expect(compacted.summary).toContain('VERIFIED_SUMMARY')
      expect(compacted.data.messages[0].role).toBe('compactionSummary')
      const summaryCount=summaries
      await f.json(prefix+'/tasks',{message:'What was the verified progress?',request_id:'third-cloud-request'})
      await vi.waitFor(()=>expect(service.view(f.user,'agent','chat').task?.state).toBe('completed'),{timeout:60000})
      expect(JSON.stringify(requests.at(-1).messages)).toContain('VERIFIED_SUMMARY')
      expect(regular).toBe(5);expect(summaries).toBe(summaryCount)
      expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM remote_tool_calls').get()).toEqual({n:2})
      expect(f.launches()).toBe(1)
      expect(getRawDatabase().prepare("SELECT COUNT(*) AS n FROM shared_conversation_turns WHERE session_id='chat'").get()).toEqual({n:3})
    }finally{await stopCloudToolTasks();vi.unstubAllEnvs();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}
  },120000)
  it('reads/writes/edits only the selected device workspace, with no model endpoint or cloud filesystem fallback', async () => {
    const f = await fixture()
    expect(await f.client.execute('write-1', { operation: 'write', path: 'report.txt', content: 'hello device' })).toMatchObject({ output: 'Wrote file.' })
    await f.client.execute('edit-1', { operation: 'edit', path: 'report.txt', edits: [{ oldText: 'hello', newText: 'updated' }] })
    expect(await f.client.execute('read-1', { operation: 'read', path: 'report.txt' })).toMatchObject({ output: 'updated device' })
    expect(readFileSync(join(f.cloud, 'report.txt'), 'utf8')).toBe('CLOUD MUST STAY UNCHANGED')
    expect(f.launches()).toBe(1)
    expect(f.requests.some(path => path.includes('/model/') || path.includes('/events') || path.includes('/publish'))).toBe(false)
  }, 30_000)
  it('does not start a worker from Hub binding alone and stops the cloud channel', async () => {
    const f = await fixture(false), pending = f.run.transport.execute({ version: 1, id: 'forbidden', scope: f.run.scope, deadlineAt: f.run.deadlineAt, operation: { operation: 'write', path: 'forbidden', content: 'bad' } })
    expect((await pending).status).toBe('uncertain'); expect(f.launches()).toBe(0)
  }, 30_000)
  it('persists lost result acknowledgements across restart without rerunning the file operation', async () => {
    const f = await fixture(); f.loseAck()
    await f.client.execute('write-once', { operation: 'write', path: 'report.txt', content: 'once' })
    expect(f.store.toolDeliveries()).toHaveLength(1)
    f.stopPoll(); await f.peer.close(); f.store.close()
    f.restoreAck(); const reopened = new PrivateStore(f.profileRoot), replacement = f.makePeer(reopened)
    await vi.waitFor(() => expect(reopened.toolDeliveries()).toHaveLength(0))
    expect(f.launches()).toBe(1); expect(readFileSync(join(f.workspace, 'report.txt'), 'utf8')).toBe('once')
    await replacement.close()
  }, 30_000)
  it('retires the environment on local consent revocation and reports the stopped Run', async () => {
    const f = await fixture()
    await f.client.execute('read-seed', { operation: 'read', path: 'missing.txt' }).catch(() => undefined)
    f.revoke()
    await vi.waitFor(() => expect((getRawDatabase().prepare("SELECT state FROM remote_tool_runs WHERE run_id='cloud-run'").get() as any).state).toBe('stopped'))
    expect(f.peer.busyAgents()).toEqual([])
  }, 30_000)
})

describe('device environment release notifications', () => {
  it.each([true, false])('only a completed Run releases to idle: %s', async completed => {
    const f = await fixture()
    await f.client.execute('finish-file', { operation: 'write', path: 'finish.txt', content: 'done' })
    f.stopPoll()
    f.run.close(completed)
    await f.poll()
    expect(f.releases()).toBe(completed ? 1 : 0)
    expect(f.peer.pollInput().active).toEqual([])
  })
})
