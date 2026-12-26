import { randomBytes } from 'node:crypto'
import { serve } from '@hono/node-server'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createAccessToken, getDatabase, getPasswordHashAsync, type AuthUserRow } from '@synbeat/core'
import { createPostgresPool, migratePostgres, grantPostgresKnowledgeRole, grantPostgresConversationRole, grantPostgresIdentityRole, withPostgresDiagnostics,
  PostgresDatabase, PostgresIdentityStore, PostgresConversationStore, grantPostgresExecutionRole,postgresConversationTables,postgresTenantTables, type TenantScope, type CompletedTurnInput } from '@synbeat/core/postgres'
import { createStoredPrivateTaskRoutes } from '../routes/privateTasksStored.js'
import { createPostgresIdentityApp } from '../postgresApp.js'

const adminUrl = process.env.SYNBEAT_PG_TEST_ADMIN_URL
if (!adminUrl || !['127.0.0.1','localhost','[::1]'].includes(new URL(adminUrl).hostname)) throw new Error('Run pnpm test:postgres with an isolated local server.')
const suffix = randomBytes(8).toString('hex'), databaseName = `synbeat_private_${suffix}`
const dataRole = databaseName+'_data', identityRole = databaseName+'_identity', password = randomBytes(24).toString('hex')
let control: ReturnType<typeof createPostgresPool>, owner: typeof control, data: typeof control, accounts: typeof control
let database: PostgresDatabase, identity: PostgresIdentityStore, server: ReturnType<typeof serve>, origin:string, runtimeUrl:string
let created = false, roles:string[] = [], alice:AuthUserRow, bob:AuthUserRow, aliceToken:string, bobToken:string, otherToken:string
let aliceScope:TenantScope, bobScope:TenantScope, otherScope:TenantScope
const repo = (scope = aliceScope) => new PostgresConversationStore(database,scope)
const request = (path:string,body?:unknown,method=body === undefined ? 'GET' : 'POST',token=aliceToken) => fetch(origin+'/api'+path,{
  method,headers:{Authorization:`Bearer ${token}`,...(body === undefined ? {} : {'Content-Type':'application/json'})},
  ...(body === undefined ? {} : {body:JSON.stringify(body)}),
})
const turn = (requestId='turn-1'):CompletedTurnInput => ({requestId,state:'completed',messages:[{role:'user',content:'请读取方案'},{role:'assistant',content:'已读取'}]})
async function fixture() {
  const agent = await repo().createAgent({name:'我的智能体',harnessKind:'pi',harnessConfig:{systemPrompt:'私人提示词'}})
  const session = await repo().createSession(agent.id)
  return {agent,session,path:`/agents/${agent.id}/sessions/${session.id}`}
}
async function counts() {
  return Object.fromEntries(await Promise.all(postgresConversationTables.map(async table => [table,(await owner.query(`SELECT count(*)::int AS n FROM public.${table}`)).rows[0].n])))
}
beforeAll(async () => {
  control = createPostgresPool(adminUrl!,{max:2})
  await control.query(`CREATE DATABASE "${databaseName}"`); created = true
  for (const role of [dataRole,identityRole]) {
    await control.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`); roles.push(role)
  }
  const url = new URL(adminUrl!); url.pathname='/'+databaseName
  owner = createPostgresPool(url.toString(),{max:3}); await migratePostgres(owner)
  await grantPostgresKnowledgeRole(owner,dataRole); await grantPostgresConversationRole(owner,dataRole); await grantPostgresIdentityRole(owner,identityRole)
  await grantPostgresExecutionRole(owner,dataRole)
  url.username=dataRole; url.password=password; runtimeUrl=url.toString(); data=createPostgresPool(runtimeUrl,{max:8})
  url.username=identityRole; accounts=createPostgresPool(url.toString(),{max:4})
  database=await PostgresDatabase.connect(data); identity=await PostgresIdentityStore.connect(accounts)
  const passwordHash=await getPasswordHashAsync('private-storage-test')
  alice=await identity.register({username:'private_alice',email:'alice@example.test',passwordHash})
  bob=await identity.register({username:'private_bob',email:'bob@example.test',passwordHash})
  await owner.query("INSERT INTO public.organizations(id,slug,name) VALUES ('org-a','a','A'),('org-b','b','B')")
  await owner.query("INSERT INTO public.memberships(id,organization_id,user_id,role) VALUES ('alice-a','org-a',$1,'owner'),('alice-b','org-b',$1,'owner'),('bob-a','org-a',$2,'admin')",[alice.id,bob.id])
  await owner.query("UPDATE public.users SET role='admin' WHERE id=$1",[bob.id])
  aliceScope={organizationId:'org-a',userId:alice.id}; bobScope={organizationId:'org-a',userId:bob.id}; otherScope={organizationId:'org-b',userId:alice.id}
  aliceToken=await createAccessToken({sub:alice.username,uid:alice.publicId,org_id:'org-a',ver:0})
  bobToken=await createAccessToken({sub:bob.username,uid:bob.publicId,org_id:'org-a',ver:0})
  otherToken=await createAccessToken({sub:alice.username,uid:alice.publicId,org_id:'org-b',ver:0})
  const app=createPostgresIdentityApp(identity,database,{name:'local',put:async()=>{throw new Error('not used')},get:async()=>null})
  app.route('/api',createStoredPrivateTaskRoutes(identity,database,{available:()=>false,wake:()=>{}}))
  await new Promise<void>(resolve => {server=serve({fetch:app.fetch,hostname:'127.0.0.1',port:0},info=>{origin=`http://127.0.0.1:${info.port}`;resolve()})})
},60_000)
beforeEach(async()=> {
  await owner.query(`TRUNCATE ${postgresTenantTables.map(table=>'public.'+table).join(',')} RESTART IDENTITY`)
  await owner.query("UPDATE public.memberships SET status='active'; UPDATE public.users SET status='active'")
})
afterAll(async()=> {
  if (server) await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))
  try {
    await data?.end(); await accounts?.end(); await owner?.end()
    if (created) await control.query(`DROP DATABASE "${databaseName}"`)
    for (const role of roles) await control.query(`DROP ROLE "${role}"`)
  } finally {await control?.end()}
},30_000)

describe('PostgreSQL private agents, workspaces and chat history',()=> {
  it('persists private unreads and acknowledges only displayed replies within the owner session',async()=>{
    const {agent,session,path}=await fixture(),second=await repo().createSession(agent.id)
    await repo().appendCompletedTurn(agent.id,session.id,{...turn('first'),messages:[{role:'assistant',content:'处理中'},{role:'toolResult',content:'工具结果'},{role:'assistant',content:'完成'}]})
    const shown=Math.max(...(await repo().history(agent.id,session.id)).items.map(row=>row.id))
    await repo().appendCompletedTurn(agent.id,session.id,turn('arrived-after-display'))
    await repo().appendCompletedTurn(agent.id,second.id,turn('other-session'))
    const unreads=async()=> (await (await request('/agents/activity/private')).json()).unreads
    const grouped=await (await request('/agents/activity/private?group_by=session')).json()
    expect(grouped.unreads).toEqual(expect.arrayContaining([
      {agent_id:agent.id,session_id:session.id,unread_count:2},{agent_id:agent.id,session_id:second.id,unread_count:1},
    ]))
    expect(await unreads()).toContainEqual({agent_id:agent.id,unread_count:3})
    // A list that shows one session asks for that session's own count apart from the counts per Agent.
    const own=(session_id:string)=>`/agents/activity/private?agent=${agent.id}&session=${session_id}`
    const listed=await (await request(own(session.id))).json()
    expect(listed.unreads).toEqual([{agent_id:agent.id,unread_count:3}])
    expect(listed.visible).toEqual({agent_id:agent.id,session_id:session.id,unread_count:2})
    // Naming the visible session must not introduce a second statement snapshot.
    const queryCounts:number[]=[]
    for(const visible of [undefined,{agentId:agent.id,sessionId:session.id}]){
      await withPostgresDiagnostics({jobId:'unreads',attempt:0},event=>queryCounts.push(event.queryCount),()=>repo().unreadActivity(visible))
    }
    expect(queryCounts).toHaveLength(2)
    expect(queryCounts[1]).toBe(queryCounts[0])
    expect((await (await request(own(second.id))).json()).visible).toEqual({agent_id:agent.id,session_id:second.id,unread_count:1})
    // A session that is not the member's own, an Agent alone, or none named: nothing to take out.
    expect((await (await request('/agents/activity/private?agent='+agent.id+'&session=missing')).json()).visible).toBeNull()
    expect((await (await request('/agents/activity/private?agent='+agent.id)).json()).visible).toBeNull()
    expect(await (await request('/agents/activity/private')).json()).toMatchObject({visible:null})
    expect((await (await request(own(session.id),undefined,'GET',bobToken)).json()).visible).toBeNull()
    // What a client written before this asks for has not changed.
    expect('visible' in grouped).toBe(false)
    expect((await request(path+'/read',{through_id:shown},'POST',bobToken)).status).toBe(404)
    expect((await request(path+'/read',{through_id:shown},'POST',otherToken)).status).toBe(404)
    expect((await request(path+'/read',{through_id:-1})).status).toBe(422)
    expect((await request(path+'/read',{through_id:shown})).status).toBe(200)
    expect(await unreads()).toContainEqual({agent_id:agent.id,unread_count:2})
    await request(path+'/read',{through_id:0})
    expect(await unreads()).toContainEqual({agent_id:agent.id,unread_count:2})
    await request(path+'/read',{through_id:Number.MAX_SAFE_INTEGER})
    await repo().appendCompletedTurn(agent.id,session.id,turn('future-reply'))
    expect(await unreads()).toContainEqual({agent_id:agent.id,unread_count:2})
    expect(await repo(bobScope).unreads()).toEqual([])
    expect(await repo(otherScope).unreads()).toEqual([])
    await repo().removeSession(agent.id,second.id,(await repo().session(agent.id,second.id)).version)
    expect(await unreads()).toContainEqual({agent_id:agent.id,unread_count:1})
  })
  it('creates an owned agent and default project atomically through real HTTP without SQLite',async()=> {
    expect(()=>getDatabase()).toThrow()
    const response=await request('/agents',{name:'私有助理',harness_kind:'pi',harness_config:{systemPrompt:'不要泄露'},capabilities:['read']})
    expect(response.status).toBe(201)
    const agent=await response.json(); expect(agent).toMatchObject({userId:alice.id,organizationId:'org-a',version:1,createdBy:alice.username})
    expect(await counts()).toMatchObject({agents:1,workspaces:1,sessions:0})
    const spaces=await request('/conversation-workspaces/agents/'+agent.id)
    expect(spaces.status).toBe(200); expect((await spaces.json()).current_id).toBe(agent.workspaceId)
    const first=await request(`/agents/${agent.id}/sessions`,{}), second=await request(`/agents/${agent.id}/sessions`,{title:'另一段会话'})
    expect(first.status).toBe(201); expect(second.status).toBe(201)
    expect((await first.json()).workspace_id).toBe(agent.workspaceId)
    expect(await counts()).toMatchObject({agents:1,workspaces:1,sessions:2})
    const overview=await request(`/agents/${agent.id}/conversation`)
    expect(overview.status).toBe(200); expect((await overview.json()).items).toHaveLength(2)
    expect((await (await fetch(origin+'/health')).json())).toMatchObject({hubReady:false,executionReady:false})
  })

  it('isolates admins, other users and the same user in another organization for every private resource',async()=> {
    const {agent,session,path}=await fixture(); await repo().appendCompletedTurn(agent.id,session.id,turn())
    for (const token of [bobToken,otherToken]) {
      expect((await (await request('/agents',undefined,'GET',token)).json()).items).toEqual([])
      expect((await (await request('/hub/organizations/current/workspaces',undefined,'GET',token)).json()).items).toEqual([])
      for (const route of [`/agents/${agent.id}`,`/agents/${agent.id}/sessions`,`${path}/messages`,`/conversation-workspaces/agents/${agent.id}`]) expect((await request(route,undefined,'GET',token)).status).toBe(404)
      expect((await request(`/agents/${agent.id}`,{version:1,name:'劫持'},'PATCH',token)).status).toBe(404)
      expect((await request(`/agents/${agent.id}`,undefined,'DELETE',token)).status).toBe(404)
      expect((await request(`/agents/${agent.id}/sessions`,{workspace_id:agent.workspaceId},'POST',token)).status).toBe(404)
      expect((await request(`/hub/organizations/current/workspaces/${agent.workspaceId}`,{version:1,status:'archived'},'PATCH',token)).status).toBe(404)
    }
    expect((await repo().history(agent.id,session.id)).items).toHaveLength(2)
  })

  it('uses stable user IDs rather than usernames for ownership',async()=> {
    const {agent}=await fixture()
    await owner.query("UPDATE public.users SET username='private_alice_renamed' WHERE id=$1",[alice.id])
    try {
      const token=await createAccessToken({sub:'private_alice_renamed',uid:alice.publicId,org_id:'org-a',ver:0})
      expect((await request(`/agents/${agent.id}`,undefined,'GET',token)).status).toBe(200)
      expect((await request(`/agents/${agent.id}`,undefined,'GET',aliceToken)).status).toBe(401)
      expect((await repo().agent(agent.id)).userId).toBe(alice.id)
    } finally {await owner.query('UPDATE public.users SET username=$2 WHERE id=$1',[alice.id,alice.username])}
  })

  it('rejects concurrent duplicate names without orphan projects, while different owners may reuse a private name',async()=> {
    const results=await Promise.all(Array.from({length:8},()=>request('/agents',{name:'同名助理'})))
    expect(results.map(r=>r.status).sort()).toEqual([201,409,409,409,409,409,409,409])
    expect(await counts()).toMatchObject({agents:1,workspaces:1})
    expect((await request('/agents',{name:'同名助理'},'POST',bobToken)).status).toBe(201)
    expect(await counts()).toMatchObject({agents:2,workspaces:2})
  })

  it('prevents lost updates with versions and supports explicit nulls in private configuration',async()=> {
    const {agent}=await fixture()
    const updates=await Promise.all(['甲','乙'].map(name=>request(`/agents/${agent.id}`,{version:1,name,harness_config:{literal:'\\u0000',prompt:name},llm_model:'model-a'},'PATCH')))
    expect(updates.map(r=>r.status).sort()).toEqual([200,409])
    const current=await repo().agent(agent.id); expect(current.version).toBe(2)
    const cleared=await request(`/agents/${agent.id}`,{version:2,llm_model:null,avatar_data_url:null},'PATCH')
    expect(cleared.status).toBe(200); expect((await cleared.json()).llmModel).toBeNull()
    const summary=await (await request('/agents?view=summary')).json()
    expect(JSON.parse(summary.items[0].harnessConfigJson)).not.toHaveProperty('prompt')
    expect((await request(`/agents/${agent.id}`,{name:'缺少版本'},'PATCH')).status).toBe(422)
  })

  it('rejects forged ownership, credential and group fields, unsupported runtimes and unsafe avatars',async()=> {
    for (const body of [
      {name:'x',user_id:bob.id},{name:'x',organization_id:'org-b'},{name:'x',createdBy:bob.username},
      {name:'x',id:'client-chosen'},{name:'x',llm_provider:'not-authorized'},
      {name:'x',harness_kind:'nonexistent'},{name:'x',avatar_data_url:'data:image/svg+xml;base64,AAAA'},
      {name:'x',harness_config:{nested:{bad:'\0'}}},
    ]) expect((await request('/agents',body)).status).toBe(422)
    const {agent}=await fixture()
    for (const body of [{room_id:'room'},{scope:'group'},{task_id:'task'},{user_id:bob.id}]) expect((await request(`/agents/${agent.id}/sessions`,body)).status).toBe(422)
    // The server may close a rejected upload before reading its remaining bytes.
    // Do not reuse that deliberately aborted HTTP connection for the next test.
    const oversized=await fetch(origin+'/api/agents',{method:'POST',headers:{Authorization:`Bearer ${aliceToken}`,'Content-Type':'application/json',Connection:'close'},
      body:JSON.stringify({name:'x',harness_config:{huge:'x'.repeat(1024*1024)}})})
    expect(oversized.status).toBe(413); await oversized.arrayBuffer()
  })

  it('only binds sessions to owned workspaces and checks the exact agent/session pair',async()=> {
    const {agent,session}=await fixture(), another=await repo().createAgent({name:'另一个智能体',harnessKind:'pi'})
    const foreign=await repo(bobScope).createWorkspace('别人的空间'), crossOrg=await repo(otherScope).createWorkspace('别的组织')
    for (const space of [foreign,crossOrg]) expect((await request(`/agents/${agent.id}/sessions`,{workspace_id:space.id})).status).toBe(404)
    const own=await repo().createWorkspace('单独项目')
    expect((await request(`/agents/${agent.id}/sessions`,{workspace_id:own.id})).status).toBe(201)
    expect((await request(`/agents/${another.id}/sessions/${session.id}/messages`)).status).toBe(404)
    expect((await request(`/agents/${another.id}/conversation?session_id=${session.id}`)).status).toBe(404)
    expect((await request(`/agents/${agent.id}/conversation?session_id=missing`)).status).toBe(404)
  })

  it('returns the selected session workspace on every history message, including newest pages',async()=> {
    const {agent}=await fixture()
    const workspace=await repo().createWorkspace('单独项目')
    const session=await repo().createSession(agent.id,{workspaceId:workspace.id})
    await repo().appendCompletedTurn(agent.id,session.id,turn('first'))
    await repo().appendCompletedTurn(agent.id,session.id,turn('second'))

    const path=`/agents/${agent.id}/sessions/${session.id}/messages`
    const overview=await (await request(`/agents/${agent.id}/conversation?session_id=${session.id}`)).json()
    const history=await (await request(path)).json()
    const newest=await (await request(path+'?latest=1&limit=1')).json()
    expect(newest.next_cursor).toBeTruthy()
    const older=await (await request(path+'?latest=1&after='+newest.next_cursor)).json()
    expect(history.items).toHaveLength(4)
    for (const message of history.items) expect(message.workspace_id).toBe(workspace.id)
    expect(overview.messages.items).toEqual(history.items)
    expect([...older.items,...newest.items]).toEqual(history.items)
  })

  it('deduplicates a terminal transcript atomically and never exposes transcript injection or execution endpoints',async()=> {
    const {agent,session,path}=await fixture()
    const input:CompletedTurnInput={requestId:'delivery-1',state:'completed',messages:[
      {role:'user',content:'问题'},{role:'reasoning',content:'检查'},
      {role:'toolCall',content:'{}',toolName:'read_file',toolCallId:'tool-1'},
      {role:'toolResult',content:'读取失败',toolName:'read_file',toolCallId:'tool-1',isError:true},
      {role:'assistant',content:'请检查文件'},
    ]}
    const receipts=await Promise.all(Array.from({length:8},()=>repo().appendCompletedTurn(agent.id,session.id,input)))
    expect(new Set(receipts.map(r=>r.id)).size).toBe(1); expect(receipts[0].sequence).toBe(1)
    expect(await counts()).toMatchObject({runs:1,messages:5})
    const result=await request(path+'/messages'); expect(result.status).toBe(200)
    const history=await result.json(); expect(history.revision).toBe('1'); expect(history.items.map((m:any)=>m.role)).toEqual(input.messages.map(m=>m.role))
    expect(history.items[3]).toMatchObject({is_error:true,tool_call_id:'tool-1',workspace_id:agent.workspaceId})
    await expect(repo().appendCompletedTurn(agent.id,session.id,{...input,messages:[{role:'assistant',content:'different'}]})).rejects.toMatchObject({statusCode:409})
    for (const route of ['/messages','/send','/stream']) expect((await request(path+route,{role:'assistant',content:'fake'})).status).toBe(404)
    expect(await counts()).toMatchObject({runs:1,messages:5})
  })

  it('preserves all concurrent turns in ordered keyset pages including an append between pages',async()=> {
    const {agent,session,path}=await fixture()
    const receipts=await Promise.all(Array.from({length:16},(_,i)=>repo().appendCompletedTurn(agent.id,session.id,turn('turn-'+i))))
    expect(receipts.map(r=>r.sequence).sort((a,b)=>a-b)).toEqual(Array.from({length:16},(_,i)=>i+1))
    let after='', seen:number[]=[]
    for (let page=0;page<20;page++) {
      const response=await request(path+'/messages?limit=3'+(after?'&after='+after:'')); expect(response.status).toBe(200)
      const result=await response.json(); seen.push(...result.items.map((m:any)=>m.id))
      if (page===0) await repo().appendCompletedTurn(agent.id,session.id,turn('new-during-paging'))
      if (!result.next_cursor) break
      after=result.next_cursor
    }
    expect(seen).toHaveLength(34); expect(new Set(seen).size).toBe(34)
    expect((await repo().session(agent.id,session.id)).lastSequence).toBe(17)
    for (const query of ['limit=0','limit=201','after=invalid!','after='+Buffer.from('{"turn":-1,"message":0}').toString('base64url')]) expect((await request(path+'/messages?'+query)).status).toBe(422)
  })

  it('rolls back the entire turn and session revision after a failure midway through message insertion',async()=> {
    const {agent,session}=await fixture()
    await owner.query(`CREATE FUNCTION public.private_message_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.content='injected-failure' THEN RAISE EXCEPTION 'fixture failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER private_message_failure BEFORE INSERT ON public.messages FOR EACH ROW EXECUTE FUNCTION public.private_message_failure();`)
    try {
      await expect(repo().appendCompletedTurn(agent.id,session.id,{...turn(),messages:[{role:'user',content:'first'},{role:'assistant',content:'injected-failure'}]})).rejects.toThrow()
      expect(await counts()).toMatchObject({runs:0,messages:0})
      expect(await repo().session(agent.id,session.id)).toMatchObject({version:1,lastSequence:0})
    } finally {await owner.query('DROP TRIGGER private_message_failure ON public.messages; DROP FUNCTION public.private_message_failure()')}
    expect((await repo().appendCompletedTurn(agent.id,session.id,turn())).sequence).toBe(1)
  })

  it('serializes close against append and allows an exact replay after close',async()=> {
    const {agent,session,path}=await fixture()
    const [append,close]=await Promise.allSettled([repo().appendCompletedTurn(agent.id,session.id,turn()),request(path+'/close',{version:1})])
    expect(close.status).toBe('fulfilled')
    const response=(close as PromiseFulfilledResult<Response>).value
    if (append.status==='fulfilled') {
      expect(response.status).toBe(409)
      const current=await repo().session(agent.id,session.id)
      expect((await request(path+'/close',{version:current.version})).status).toBe(200)
      expect(await repo().appendCompletedTurn(agent.id,session.id,turn())).toEqual(append.value)
    } else {expect(response.status).toBe(200); expect(append.reason).toMatchObject({statusCode:409})}
    await expect(repo().appendCompletedTurn(agent.id,session.id,turn('later'))).rejects.toMatchObject({statusCode:409})
  })

  it('requires deliberate session deletion before deleting an agent and retains its project',async()=> {
    const {agent,session,path}=await fixture(); await repo().appendCompletedTurn(agent.id,session.id,turn())
    expect((await request(`/agents/${agent.id}`,undefined,'DELETE')).status).toBe(409)
    expect((await request(path+'?version=1',undefined,'DELETE')).status).toBe(409)
    expect((await request(path+'?version=2',undefined,'DELETE')).status).toBe(200)
    expect(await counts()).toMatchObject({sessions:0,runs:0,messages:0,agents:1,workspaces:1})
    expect((await request(`/agents/${agent.id}`,undefined,'DELETE')).status).toBe(200)
    expect((await request(`/agents/${agent.id}`)).status).toBe(404)
    expect(await repo().listAgents()).toEqual([])
    expect(await counts()).toMatchObject({agents:1,workspaces:1})
    expect((await owner.query('SELECT deleted_at FROM public.agents WHERE id=$1',[agent.id])).rows[0].deleted_at).toBeTruthy()
    expect((await owner.query('SELECT 1 FROM public.retired_agents WHERE agent_id=$1',[agent.id])).rowCount).toBe(1)
  })

  it('does not leave orphan history when deletion races with transcript persistence',async()=> {
    const {agent,session}=await fixture()
    const results=await Promise.allSettled([repo().appendCompletedTurn(agent.id,session.id,turn()),repo().removeSession(agent.id,session.id,1)])
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1)
    const result=await counts()
    if (result.sessions===0) expect(result).toMatchObject({runs:0,messages:0})
    else expect(result).toMatchObject({sessions:1,runs:1,messages:2})
  })

  it('archives private projects with version checks, retaining readable history but blocking new work',async()=> {
    const {agent,session,path}=await fixture(); await repo().appendCompletedTurn(agent.id,session.id,turn())
    const route='/hub/organizations/current/workspaces/'+agent.workspaceId
    expect((await request(route,{version:1,status:'archived'},'PATCH')).status).toBe(200)
    expect((await request(route,{version:1,name:'stale'},'PATCH')).status).toBe(409)
    expect((await request(`/agents/${agent.id}/sessions`,{})).status).toBe(409)
    await expect(repo().appendCompletedTurn(agent.id,session.id,turn('new'))).rejects.toMatchObject({statusCode:409})
    expect((await request(path+'/messages')).status).toBe(200)
  })

  it('enforces all five RLS policies even without application filters and rejects cross-owner parent links',async()=> {
    const {agent,session}=await fixture(); const receipt=await repo().appendCompletedTurn(agent.id,session.id,turn())
    const stranger=await repo(bobScope).createAgent({name:'其他人的助理',harnessKind:'pi'})
    // This fixture creates the original five conversation resources. Memory
    // rows and their execution receipts have populated controls in the memory suite.
    for (const table of ['workspaces','agents','sessions','runs','messages']) {
      expect((await data.query(`SELECT * FROM public.${table}`)).rows).toEqual([])
      const rows=await database.withScope(aliceScope,async c=>(await c.query(`SELECT * FROM public.${table}`)).rows)
      expect(rows.length).toBeGreaterThan(0); expect(rows.every(row=>row.user_id===alice.id && row.organization_id==='org-a')).toBe(true)
    }
    await expect(database.withScope(aliceScope,c=>c.query('INSERT INTO public.sessions(id,organization_id,user_id,agent_id,workspace_id) VALUES ($1,$2,$3,$4,$5)',['forged','org-a',alice.id,agent.id,stranger.workspaceId]))).rejects.toMatchObject({code:'23503'})
    await expect(database.withScope(aliceScope,c=>c.query('INSERT INTO public.sessions(id,organization_id,user_id,agent_id,workspace_id) VALUES ($1,$2,$3,$4,$5)',['forged','org-a',alice.id,stranger.id,agent.workspaceId]))).rejects.toMatchObject({code:'23503'})
    await expect(database.withScope(bobScope,c=>c.query('INSERT INTO public.messages(organization_id,user_id,run_id,sequence,role,content) VALUES ($1,$2,$3,3,\'assistant\',\'forged\')',['org-a',bob.id,receipt.id]))).rejects.toMatchObject({code:'23503'})
    await expect(database.withScope(aliceScope,c=>c.query('UPDATE public.workspaces SET user_id=$2 WHERE id=$1',[agent.workspaceId,bob.id]))).rejects.toThrow()
    expect((await owner.query("SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE relnamespace='public'::regnamespace AND relname=ANY($1::text[])",[postgresConversationTables])).rows)
      .toEqual(postgresConversationTables.map(()=>({relrowsecurity:true,relforcerowsecurity:true})))
  })

  it('rechecks revoked membership and suspended accounts in HTTP, repositories and subsequent SQL statements',async()=> {
    const {agent,session,path}=await fixture(); await repo().appendCompletedTurn(agent.id,session.id,turn())
    await database.withScope(aliceScope,async c=> {
      await owner.query("UPDATE public.memberships SET status='removed' WHERE id='alice-a'")
      expect((await c.query('SELECT * FROM public.messages')).rows).toEqual([])
    })
    expect((await request(path+'/messages')).status).toBe(403)
    await expect(repo().createAgent({name:'revoked',harnessKind:'pi'})).rejects.toMatchObject({statusCode:403})
    await owner.query("UPDATE public.memberships SET status='active' WHERE id='alice-a'; UPDATE public.users SET status='suspended' WHERE username='private_alice'")
    expect((await request('/agents')).status).toBe(403)
    await expect(repo().history(agent.id,session.id)).rejects.toMatchObject({statusCode:403})
  })

  it('keeps credentials and mutable transcript access away from runtime roles and survives reconnect',async()=> {
    const {agent,session}=await fixture(); await repo().appendCompletedTurn(agent.id,session.id,turn())
    await expect(accounts.query('SELECT * FROM public.agents')).rejects.toMatchObject({code:'42501'})
    await expect(data.query('SELECT password_hash FROM public.users')).rejects.toMatchObject({code:'42501'})
    for (const sql of ['UPDATE public.messages SET content=\'edited\'','DELETE FROM public.runs','ALTER TABLE public.agents DISABLE ROW LEVEL SECURITY']) await expect(data.query(sql)).rejects.toMatchObject({code:'42501'})
    const worker=await createAccessToken({sub:alice.username,uid:alice.publicId,org_id:'org-a',token_use:'worker'})
    expect((await request('/agents',undefined,'GET',worker)).status).toBe(403)
    const newPool=createPostgresPool(runtimeUrl,{max:1})
    try {
      const restored=new PostgresConversationStore(await PostgresDatabase.connect(newPool),aliceScope)
      expect((await restored.history(agent.id,session.id)).items).toHaveLength(2)
      const stranger=new PostgresConversationStore(await PostgresDatabase.connect(newPool),bobScope)
      await expect(stranger.history(agent.id,session.id)).rejects.toMatchObject({statusCode:404})
      expect((await restored.history(agent.id,session.id)).revision).toBe('1')
    } finally {await newPool.end()}
  })
})
