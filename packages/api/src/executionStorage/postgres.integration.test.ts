import {randomBytes} from 'node:crypto'
import {serve} from '@hono/node-server'
import {afterAll,beforeAll,beforeEach,describe,expect,it,vi} from 'vitest'
import {createAccessToken,getPasswordHashAsync,getDatabase,type AuthUserRow} from '@synbeat/core'
import {createPostgresPool,migratePostgres,grantPostgresKnowledgeRole,grantPostgresConversationRole,grantPostgresIdentityRole,grantPostgresCollaborationRole,
  grantPostgresExecutionRole,grantPostgresExecutionMaintenanceRole,postgresMigrations,PostgresExecutionStore,PostgresExecutionMaintenance,PostgresDatabase,PostgresIdentityStore,
  PostgresConversationStore,PostgresCollaborationStore,postgresTenantTables,type TenantScope} from '@synbeat/core/postgres'
import {createPostgresIdentityApp} from '../postgresApp.js'
import {PostgresExecutionRunner} from '../services/postgresExecutionRunner.js'
import type {PreparedAgentExecution} from '../services/agentExecutionService.js'
import type {RuntimeSubmitHandle,RuntimeTurnResult} from '@synbeat/types'

const adminUrl=process.env.SYNBEAT_PG_TEST_ADMIN_URL
if(!adminUrl||!['127.0.0.1','localhost','[::1]'].includes(new URL(adminUrl).hostname)) throw new Error('Run pnpm test:postgres on an isolated local server.')
const dbName='synbeat_exec_'+randomBytes(8).toString('hex'),ownerRole=dbName+'_owner',dataRole=dbName+'_data',identityRole=dbName+'_identity',maintenanceRole=dbName+'_maintenance',password=randomBytes(24).toString('hex')
let control:ReturnType<typeof createPostgresPool>,owner:typeof control,data:typeof control,accounts:typeof control,maintenancePool:typeof control
let database:PostgresDatabase,identity:PostgresIdentityStore,maintenance:PostgresExecutionMaintenance,server:ReturnType<typeof serve>,origin:string,runtimeUrl:string,created=false
const roles:string[]=[]
function deferred<T>() {let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>{resolve=r});return {promise,resolve}}
function prepared(handle:RuntimeSubmitHandle,submit=vi.fn(),dispose=vi.fn(async()=>{})):PreparedAgentExecution {
  return {session:{type:'fixture',id:'fixture'},source:'fixture',dispose,submit:request=>{submit(request);return handle}}
}
function successfulRuntime():RuntimeSubmitHandle {return {runId:'fixture',result:Promise.resolve({outputText:'第一部分第二部分'}),cancel:async()=>{},
  events:(async function*(){
    yield {type:'text_delta' as const,runId:'fixture',source:'fixture',delta:'第一部分'}
    yield {type:'tool_call' as const,runId:'fixture',source:'fixture',toolCallId:'tool-1',toolName:'read',arguments:'{"path":"a.txt"}'}
    yield {type:'tool_result' as const,runId:'fixture',source:'fixture',toolCallId:'tool-1',toolName:'read',content:'读取结果',isError:false}
    yield {type:'text_delta' as const,runId:'fixture',source:'fixture',delta:'第二部分'}
    yield {type:'run.completed' as const,runId:'fixture',source:'fixture',finalText:'第一部分第二部分'}
  })()}}
let alice:AuthUserRow,bob:AuthUserRow,eve:AuthUserRow,aliceToken:string,bobToken:string,otherToken:string
let aliceScope:TenantScope,bobScope:TenantScope,eveScope:TenantScope,otherScope:TenantScope
const jobs=(scope=aliceScope)=>new PostgresExecutionStore(database,scope)
const conversations=(scope=aliceScope)=>new PostgresConversationStore(database,scope)
const rooms=(scope=aliceScope)=>new PostgresCollaborationStore(database,scope)
const request=(path:string,body?:unknown,method=body===undefined?'GET':'POST',token=aliceToken)=>fetch(origin+'/api'+path,{method,
  headers:{Authorization:`Bearer ${token}`,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})})
async function session(scope=aliceScope) {const a=await conversations(scope).createAgent({name:'执行助理-'+randomBytes(4).toString('hex'),harnessKind:'pi'});return conversations(scope).createSession(a.id)}
async function enqueue(key='request-1',maxAttempts=3) {const s=await session();return jobs().enqueue({requestId:key,prompt:'准备一份方案',target:{sessionId:s.id},maxAttempts})}
async function expire(id:string) {await owner.query("UPDATE public.execution_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[id])}
async function ready(id:string) {await owner.query("UPDATE public.execution_jobs SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",[id])}
async function waitForLock() {
  for(let i=0;i<100;i++) {
    if((await control.query("SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND wait_event_type='Lock'",[dbName])).rowCount) return
    await new Promise(resolve=>setTimeout(resolve,20))
  }
  throw new Error('Expected execution request to wait on a database lock')
}
async function groupFixture() {
  const agent=await conversations(bobScope).createAgent({name:'Bob助理',harnessKind:'pi',harnessConfig:{systemPrompt:'不应暴露私人配置'}})
  const room=await rooms().createRoom({name:'协作任务',userIds:[bob.id]});await rooms(bobScope).addAgent(room.id,agent.id)
  return {agent,room,target:{roomId:room.id,agentId:agent.id}}
}
beforeAll(async()=> {
  control=createPostgresPool(adminUrl!,{max:2})
  for(const name of [ownerRole,dataRole,identityRole,maintenanceRole]) {await control.query(`CREATE ROLE "${name}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);roles.push(name)}
  await control.query(`CREATE DATABASE "${dbName}" OWNER "${ownerRole}"`);created=true
  const url=new URL(adminUrl!);url.pathname='/'+dbName;url.username=ownerRole;url.password=password
  owner=createPostgresPool(url.toString(),{max:4});expect(await migratePostgres(owner)).toEqual(postgresMigrations.map(m=>m.version))
  await grantPostgresKnowledgeRole(owner,dataRole);await grantPostgresConversationRole(owner,dataRole);await grantPostgresCollaborationRole(owner,dataRole)
  await grantPostgresExecutionRole(owner,dataRole);await grantPostgresIdentityRole(owner,identityRole);await grantPostgresExecutionMaintenanceRole(owner,maintenanceRole)
  url.username=dataRole;runtimeUrl=url.toString();data=createPostgresPool(runtimeUrl,{max:12});database=await PostgresDatabase.connect(data)
  url.username=identityRole;accounts=createPostgresPool(url.toString(),{max:3});identity=await PostgresIdentityStore.connect(accounts)
  url.username=maintenanceRole;maintenancePool=createPostgresPool(url.toString(),{max:3});maintenance=await PostgresExecutionMaintenance.connect(maintenancePool)
  const passwordHash=await getPasswordHashAsync('execution-fixture')
  alice=await identity.register({username:'exec_alice',email:'a@example.test',passwordHash})
  bob=await identity.register({username:'exec_bob',email:'b@example.test',passwordHash})
  eve=await identity.register({username:'exec_eve',email:'e@example.test',passwordHash})
  await owner.query("INSERT INTO public.organizations(id,slug,name) VALUES ('org-a','a','A'),('org-b','b','B')")
  await owner.query(`INSERT INTO public.memberships(id,organization_id,user_id,role) VALUES ('a-a','org-a',$1,'owner'),('b-a','org-a',$2,'member'),('e-a','org-a',$3,'admin'),('a-b','org-b',$1,'owner')`,[alice.id,bob.id,eve.id])
  aliceScope={organizationId:'org-a',userId:alice.id};bobScope={organizationId:'org-a',userId:bob.id};eveScope={organizationId:'org-a',userId:eve.id};otherScope={organizationId:'org-b',userId:alice.id}
  const token=(user:AuthUserRow,org:string)=>createAccessToken({sub:user.username,uid:user.publicId,org_id:org,ver:0})
  aliceToken=await token(alice,'org-a');bobToken=await token(bob,'org-a');otherToken=await token(alice,'org-b')
  const app=createPostgresIdentityApp(identity,database,{name:'local',put:async()=>{throw new Error('unused')},get:async()=>null})
  await new Promise<void>(resolve=>{server=serve({fetch:app.fetch,hostname:'127.0.0.1',port:0},info=>{origin=`http://127.0.0.1:${info.port}`;resolve()})})
},60_000)
beforeEach(async()=> {
  await owner.query(`TRUNCATE ${postgresTenantTables.map(t=>'public.'+t).join(',')} RESTART IDENTITY`)
  await owner.query("UPDATE public.users SET status='active';UPDATE public.memberships SET status='active'")
})
afterAll(async()=> {
  if(server) await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))
  try {await data?.end();await accounts?.end();await maintenancePool?.end();await owner?.end();if(created) await control.query(`DROP DATABASE "${dbName}"`);for(const name of roles) await control.query(`DROP ROLE "${name}"`)}
  finally {await control?.end()}
},30_000)

describe('PostgreSQL execution ledger and fenced dispatch queue',()=> {
  it('claims a full candidate page without counting repeated owners as separate identities',async()=>{
    const s=await session()
    for(let i=0;i<32;i++)await jobs().enqueue({requestId:'batch-'+i,prompt:'queued',target:{sessionId:s.id}})
    const claims=await Promise.all([jobs().claim('batch-a'),jobs().claim('batch-b')])
    expect(claims.filter(Boolean)).toHaveLength(1)
    const claimed=claims.find(Boolean)!
    await jobs().start(claimed.lease);await jobs().complete(claimed.lease)
    expect((await jobs().claim('next'))?.job.id).not.toBe(claimed.job.id)
    expect((await owner.query("SELECT count(*)::int AS n FROM public.execution_jobs WHERE state='queued'")).rows[0].n).toBe(30)
  })
  it('claims a batch spanning more than three distinct requester and owner identities',async()=>{
    const extra=await identity.register({username:'batch_'+randomBytes(4).toString('hex'),email:randomBytes(4).toString('hex')+'@example.test',passwordHash:alice.passwordHash})
    await owner.query("INSERT INTO public.memberships(id,organization_id,user_id,role) VALUES ($1,'org-a',$2,'member')",[crypto.randomUUID(),extra.id])
    const scopes=[bobScope,eveScope,{...aliceScope,userId:extra.id}],room=await rooms().createRoom({name:'batch owners',userIds:scopes.map(s=>s.userId)})
    for(const scope of scopes){
      const agent=await conversations(scope).createAgent({name:'batch owner',harnessKind:'pi'})
      await rooms(scope).addAgent(room.id,agent.id)
      await jobs().enqueue({requestId:'owner-'+scope.userId,prompt:'queued',target:{roomId:room.id,agentId:agent.id}})
    }
    const claimed=await jobs().claim('multi-owner')
    expect(claimed?.job.state).toBe('leased')
    expect((await owner.query("SELECT count(*)::int AS n FROM public.execution_jobs WHERE state='queued'")).rows[0].n).toBe(2)
    await expect(database.withScope(aliceScope,c=>c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[Array(66).fill(alice.id)]))).rejects.toMatchObject({code:'22023'})
  })
  it('deduplicates concurrent admission and rejects changed payloads without SQLite or runtime launch',async()=> {
    expect(()=>getDatabase()).toThrow()
    const s=await session(),input={requestId:'same-request',prompt:'任务内容',target:{sessionId:s.id}}
    const receipts=await Promise.all(Array.from({length:8},()=>jobs().enqueue(input)))
    expect(new Set(receipts.map(r=>r.id)).size).toBe(1);expect(receipts[0]).toMatchObject({state:'queued',attempt:0,version:1})
    await expect(jobs().enqueue({...input,prompt:'另一个任务'})).rejects.toMatchObject({statusCode:409})
    await expect(jobs().enqueue({...input,requestId:'bad',maxAttempts:0})).rejects.toMatchObject({statusCode:422})
    await expect(jobs().enqueue({...input,requestId:'large',prompt:'中'.repeat(22000)})).rejects.toMatchObject({statusCode:422})
    expect((await owner.query('SELECT count(*)::int AS n FROM public.execution_jobs')).rows[0].n).toBe(1)
  })
  it('grants one fenced lease to concurrent claimers and stores only its hash',async()=> {
    const j=await enqueue(),claims=await Promise.all(Array.from({length:12},(_,i)=>jobs().claim('worker-'+i)))
    const claimed=claims.filter(c=>c!==null);expect(claimed).toHaveLength(1)
    expect(claimed[0].job).toMatchObject({id:j.id,state:'leased',attempt:1})
    const persisted=(await owner.query('SELECT lease_token_hash FROM public.execution_jobs WHERE id=$1',[j.id])).rows[0]
    expect(persisted.lease_token_hash).not.toBe(claimed[0].lease.token)
    expect(await jobs().attempts(j.id)).toHaveLength(1)
    await expect(jobs().start({...claimed[0].lease,token:'0'.repeat(64)})).rejects.toMatchObject({statusCode:409})
    await expect(jobs().start({...claimed[0].lease,attempt:2})).rejects.toMatchObject({statusCode:409})
  })
  it('serializes turns in one private session while allowing other sessions to execute',async()=> {
    const s=await session()
    for(const key of ['one','two']) await jobs().enqueue({requestId:key,prompt:key,target:{sessionId:s.id}})
    await enqueue('another-session')
    const claims=await Promise.all(Array.from({length:8},(_,i)=>jobs().claim('worker-'+i))),active=claims.filter(c=>c!==null)
    expect(active).toHaveLength(2);expect(new Set(active.map(c=>c.job.session_id)).size).toBe(2)
    const first=active.find(c=>c.job.session_id===s.id)!
    await jobs().start(first.lease);await jobs().complete(first.lease)
    expect((await jobs().claim('next'))?.job).toMatchObject({session_id:s.id,attempt:1})
  })
  it('prevents overlapping room-Agent work across different requesters and never exposes private configuration',async()=> {
    const {target,room}=await groupFixture()
    const a=await jobs().enqueue({requestId:'alice',target,prompt:'A'}),b=await jobs(bobScope).enqueue({requestId:'bob',target,prompt:'B'})
    const claimed=await jobs().claim('alice-worker');expect(claimed?.job.id).toBe(a.id)
    expect(await jobs(bobScope).claim('bob-worker')).toBeNull()
    await jobs().start(claimed!.lease);await jobs().complete(claimed!.lease)
    expect((await jobs(bobScope).claim('bob-worker'))?.job.id).toBe(b.id)
    expect(JSON.stringify(claimed)).not.toContain('不应暴露私人配置')
    await expect(jobs(eveScope).enqueue({requestId:'outside',target,prompt:'x'})).rejects.toMatchObject({statusCode:404})
    await rooms().changeMember(room.workspace_id,bob.id,1,{role:'viewer'})
    await expect(jobs(bobScope).enqueue({requestId:'viewer',target,prompt:'x'})).rejects.toMatchObject({statusCode:404})
  })
  it('rejects wrong-organization and another owner private targets and protects task rows with RLS',async()=> {
    const s=await session(),j=await jobs().enqueue({requestId:'own',prompt:'own',target:{sessionId:s.id}})
    for(const scope of [bobScope,eveScope,otherScope]) {
      await expect(jobs(scope).get(j.id)).rejects.toMatchObject({statusCode:404})
      await expect(jobs(scope).cancel(j.id)).rejects.toMatchObject({statusCode:404})
      await expect(jobs(scope).enqueue({requestId:'stolen',prompt:'x',target:{sessionId:s.id}})).rejects.toMatchObject({statusCode:404})
      expect(await database.withScope(scope,async c=>(await c.query('SELECT id FROM public.execution_jobs')).rows)).toEqual([])
    }
    const other=await session()
    await expect(database.withScope(aliceScope,c=>c.query('UPDATE public.execution_jobs SET workspace_id=$2 WHERE id=$1',[j.id,other.workspaceId]))).rejects.toMatchObject({code:'23503'})
    await expect(database.withScope(aliceScope,c=>c.query(`INSERT INTO public.execution_jobs(id,organization_id,user_id,membership_version,request_id,payload_hash,
      session_id,agent_id,agent_owner_user_id,workspace_id,authorization_snapshot,concurrency_key,prompt,max_attempts)
      SELECT 'wrong-workspace',organization_id,user_id,membership_version,'wrong-workspace',payload_hash,
        session_id,agent_id,agent_owner_user_id,$2,authorization_snapshot,concurrency_key,prompt,max_attempts FROM public.execution_jobs WHERE id=$1`,[j.id,other.workspaceId]))).rejects.toMatchObject({code:'23503'})
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.execution_jobs SET concurrency_key='forged' WHERE id=$1",[j.id]))).rejects.toMatchObject({code:'23514'})
    await expect(data.query('SELECT public.synbeat_recover_execution_leases(1)')).rejects.toMatchObject({code:'42501'})
    await expect(maintenancePool.query('SELECT * FROM public.execution_jobs')).rejects.toMatchObject({code:'42501'})
    await expect(maintenancePool.query('SELECT password_hash FROM public.users')).rejects.toMatchObject({code:'42501'})
    await expect(PostgresExecutionMaintenance.connect(data)).rejects.toThrow('function-only')
    await owner.query(`GRANT UPDATE (state) ON public.execution_jobs TO "${maintenanceRole}"`)
    try {await expect(PostgresExecutionMaintenance.connect(maintenancePool)).rejects.toThrow('function-only')}
    finally {await owner.query(`REVOKE UPDATE (state) ON public.execution_jobs FROM "${maintenanceRole}"`)}
    expect((await fetch(origin+'/health').then(r=>r.json()))).toMatchObject({executionLedgerReady:true,executionReady:false,hubReady:false})
  })
  it('exposes authenticated status and cancellation only, with no worker tokens or launch endpoints',async()=> {
    const j=await enqueue(),claimed=await jobs().claim('secret-worker')
    const response=await request('/executions/'+j.id);expect(response.status).toBe(200)
    const body=await response.json();expect(body).not.toHaveProperty('lease_token_hash');expect(body).not.toHaveProperty('prompt')
    expect(JSON.stringify(body)).not.toContain(claimed!.lease.token);expect(JSON.stringify(body)).not.toContain('secret-worker')
    const attempts=await(await request('/executions/'+j.id+'/attempts')).json();expect(attempts.items[0]).not.toHaveProperty('lease_token_hash')
    for(const token of [bobToken,otherToken]) expect((await request('/executions/'+j.id,undefined,'GET',token)).status).toBe(404)
    expect((await fetch(origin+'/api/executions/'+j.id)).status).toBe(401)
    expect((await request('/executions/'+j.id+'/cancel',{state:'completed',user_id:bob.id})).status).toBe(422)
    expect((await request('/executions/'+j.id+'/cancel',{})).status).toBe(200)
    expect((await jobs().get(j.id)).state).toBe('cancelled')
    for(const path of ['/executions','/executions/claim','/executions/'+j.id+'/start','/executions/'+j.id+'/complete']) expect((await request(path,{})).status).toBe(404)
  })
  it('cancels queued or preparing work before it can start and makes repeated cancellation harmless',async()=> {
    const queued=await enqueue('queued');expect((await jobs().cancel(queued.id)).state).toBe('cancelled');expect(await jobs().claim('worker')).toBeNull()
    const preparing=await enqueue('preparing'),claimed=await jobs().claim('worker')
    expect((await jobs().cancel(preparing.id)).state).toBe('cancelled')
    await expect(jobs().start(claimed!.lease)).rejects.toMatchObject({statusCode:409})
    expect((await jobs().cancel(preparing.id)).state).toBe('cancelled')
    expect((await jobs().attempts(preparing.id))[0]).toMatchObject({state:'cancelled'})
  })
  it('keeps running cancellation pending until confirmed stopped and rejects late success',async()=> {
    const j=await enqueue(),c=(await jobs().claim('worker'))!;expect((await jobs().start(c.lease)).continueExecution).toBe(true)
    expect((await jobs().cancel(j.id)).state).toBe('cancel_requested')
    expect(await jobs().heartbeat(c.lease)).toMatchObject({continueExecution:false,job:{state:'cancel_requested'}})
    await expect(jobs().complete(c.lease)).rejects.toMatchObject({statusCode:409})
    expect((await jobs().acknowledgeCancelled(c.lease)).job.state).toBe('cancelled')
    expect((await jobs().acknowledgeCancelled(c.lease)).job.state).toBe('cancelled')
    expect((await jobs().cancel(j.id)).state).toBe('cancelled')
  })
  it('records completed execution once and rejects duplicate start or a changed outcome',async()=> {
    await enqueue();const c=(await jobs().claim('worker'))!
    await jobs().start(c.lease);await expect(jobs().start(c.lease)).rejects.toMatchObject({statusCode:409})
    expect((await jobs().heartbeat(c.lease)).continueExecution).toBe(true)
    expect((await jobs().complete(c.lease)).job.state).toBe('completed')
    expect((await jobs().complete(c.lease)).job.state).toBe('completed')
    await expect(jobs().fail(c.lease,'late_failure')).rejects.toMatchObject({statusCode:409})
    expect((await jobs().attempts(c.job.id))[0]).toMatchObject({state:'completed',started_at:expect.any(Date),ended_at:expect.any(Date)})
  })
  it('retries preparation failures with bounded backoff, but never automatically retries a started runtime',async()=> {
    const j=await enqueue('retry',2),first=(await jobs().claim('worker'))!
    expect((await jobs().fail(first.lease,'prepare_unavailable')).job.state).toBe('retry_wait')
    expect((await jobs().fail(first.lease,'prepare_unavailable')).job.state).toBe('retry_wait')
    expect(await jobs().claim('too-early')).toBeNull();await ready(j.id)
    const second=(await jobs().claim('worker-2'))!;expect(second.lease.attempt).toBe(2)
    await expect(jobs().start(first.lease)).rejects.toMatchObject({statusCode:409})
    expect((await jobs().fail(second.lease,'prepare_unavailable')).job.state).toBe('failed')
    await enqueue('started');const started=(await jobs().claim('worker'))!;await jobs().start(started.lease)
    expect((await jobs().fail(started.lease,'runtime_failure')).job.state).toBe('failed');expect(await jobs().claim('retry-started')).toBeNull()
  })
  it('recovers expired preparation after reconnect and fences the old worker',async()=> {
    const j=await enqueue(),old=(await jobs().claim('old'))!;await expire(j.id)
    await expect(jobs().heartbeat(old.lease)).rejects.toMatchObject({statusCode:409})
    await data.end();data=createPostgresPool(runtimeUrl,{max:12});database=await PostgresDatabase.connect(data)
    expect(await maintenance.recoverExpired()).toBe(1);expect((await jobs().get(j.id)).state).toBe('retry_wait')
    await ready(j.id);const fresh=(await jobs().claim('new'))!;expect(fresh.lease.attempt).toBe(2)
    await expect(jobs().complete(old.lease)).rejects.toMatchObject({statusCode:409})
    await jobs().start(fresh.lease);await jobs().complete(fresh.lease)
    expect((await jobs().attempts(j.id)).map(a=>a.state)).toEqual(['failed','completed'])
    expect(await maintenance.recoverExpired()).toBe(0)
  })
  it('marks expired running or cancelling work interrupted instead of replaying side effects or claiming cancellation succeeded',async()=> {
    for(const cancel of [false,true]) {
      const j=await enqueue('started-'+cancel),c=(await jobs().claim('worker'))!;await jobs().start(c.lease)
      if(cancel) await jobs().cancel(j.id)
      await expire(j.id);expect(await maintenance.recoverExpired()).toBe(1)
      expect((await jobs().get(j.id)).state).toBe('interrupted')
      await expect(jobs().complete(c.lease)).rejects.toMatchObject({statusCode:409})
      expect(await jobs().claim('retry')).toBeNull()
    }
  })
  it('bounds global recovery and exhausts preparation attempts using an ordinary non-bypass migration owner',async()=> {
    const a=await enqueue('one',1);await jobs().claim('one');await expire(a.id)
    const b=await enqueue('two',1);await jobs().claim('two');await expire(b.id)
    expect(await maintenance.recoverExpired(1)).toBe(1)
    expect((await Promise.all([maintenance.recoverExpired(1),maintenance.recoverExpired(1)])).reduce((a,b)=>a+b,0)).toBe(1)
    expect((await jobs().get(a.id)).state).toBe('failed');expect((await jobs().get(b.id)).state).toBe('failed')
    await expect(maintenance.recoverExpired(201)).rejects.toMatchObject({statusCode:422})
    await expect(maintenancePool.query('SELECT public.synbeat_recover_execution_leases(0)')).rejects.toMatchObject({code:'22023'})
    expect((await owner.query('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0]).toEqual({rolsuper:false,rolbypassrls:false})
  })
  it('cleans queued work for revoked organization membership and does not revive it after rejoining',async()=> {
    const j=await enqueue()
    await owner.query("UPDATE public.memberships SET status='removed' WHERE id='a-a'")
    expect(await maintenance.recoverExpired()).toBe(1)
    await owner.query("UPDATE public.memberships SET status='active' WHERE id='a-a'")
    expect(await jobs().get(j.id)).toMatchObject({state:'interrupted',failure_code:'authorization_revoked'})
    expect(await jobs().claim('rejoined')).toBeNull()
    const next=await enqueue('rejoin-before-sweep');await owner.query("UPDATE public.memberships SET status='removed' WHERE id='a-a';UPDATE public.memberships SET status='active' WHERE id='a-a'")
    expect(await jobs().claim('stale-epoch')).toBeNull();expect((await jobs().get(next.id)).state).toBe('interrupted')
  })
  it('rechecks closed or archived private targets at claim and start',async()=> {
    const s=await session(),j=await jobs().enqueue({requestId:'closed',prompt:'x',target:{sessionId:s.id}})
    await conversations().closeSession(s.agentId,s.id,s.version)
    expect(await jobs().claim('worker')).toBeNull();expect((await jobs().get(j.id)).state).toBe('interrupted')
    const next=await enqueue('archived'),c=(await jobs().claim('worker'))!
    const w=(await conversations().workspaces()).find(w=>w.id===next.workspace_id)!
    await conversations().updateWorkspace(w.id,w.version,{status:'archived'})
    expect(await jobs().start(c.lease)).toMatchObject({continueExecution:false,job:{state:'interrupted'}})
  })
  it('does not restore an old room-Agent job when the binding is removed and re-added',async()=> {
    const {target,room,agent}=await groupFixture(),j=await jobs().enqueue({requestId:'binding',target,prompt:'x'}),c=(await jobs().claim('worker'))!
    await rooms(bobScope).removeAgent(room.id,agent.id,1);await rooms(bobScope).addAgent(room.id,agent.id)
    expect(await jobs().start(c.lease)).toMatchObject({continueExecution:false,job:{id:j.id,state:'interrupted'}})
    expect(await jobs().claim('retry')).toBeNull()
  })
  it('invalidates a running room job after owner membership removal, even if they rejoin the space',async()=> {
    const {target,room}=await groupFixture(),j=await jobs().enqueue({requestId:'membership',target,prompt:'x'}),c=(await jobs().claim('worker'))!
    await jobs().start(c.lease);await rooms().changeMember(room.workspace_id,bob.id,1,{remove:true})
    await rooms().addMember(room.workspace_id,bob.id)
    expect(await jobs().heartbeat(c.lease)).toMatchObject({continueExecution:false,job:{id:j.id,state:'interrupted'}})
  })
  it('rolls back job leasing if its attempt ledger cannot be written',async()=> {
    const j=await enqueue()
    await owner.query(`CREATE FUNCTION public.execution_failure_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$;
      CREATE TRIGGER execution_failure_fixture BEFORE INSERT ON public.execution_attempts FOR EACH ROW EXECUTE FUNCTION public.execution_failure_fixture()`)
    try {await expect(jobs().claim('worker')).rejects.toThrow();expect(await jobs().get(j.id)).toMatchObject({state:'queued',attempt:0,version:1});expect(await jobs().attempts(j.id)).toEqual([])}
    finally {await owner.query('DROP TRIGGER execution_failure_fixture ON public.execution_attempts;DROP FUNCTION public.execution_failure_fixture()')}
    expect((await jobs().claim('retry'))?.lease.attempt).toBe(1)
  })
  it('checks lease expiry after waiting for the job lock, without renewing a stale worker',async()=> {
    const j=await enqueue(),claimed=(await jobs().claim('worker'))!,blocker=await owner.connect()
    let pending:Promise<unknown>|undefined
    try {
      await blocker.query('BEGIN');await blocker.query('SELECT id FROM public.execution_jobs WHERE id=$1 FOR UPDATE',[j.id])
      pending=jobs().heartbeat(claimed.lease);const result=expect(pending).rejects.toMatchObject({statusCode:409})
      await waitForLock()
      await blocker.query("UPDATE public.execution_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[j.id])
      await blocker.query('COMMIT');await result
      expect(await maintenance.recoverExpired()).toBe(1);expect((await jobs().get(j.id)).state).toBe('retry_wait')
    } finally {await blocker.query('ROLLBACK');blocker.release();await pending?.catch(()=>{})}
  })
  it('does not claim work using membership read before a queued revocation committed',async()=> {
    const j=await enqueue(),blocker=await owner.connect();let pending:Promise<unknown>|undefined
    try {
      await blocker.query('BEGIN');await blocker.query("UPDATE public.memberships SET status='removed' WHERE id='a-a'")
      pending=jobs().claim('waiting-worker');await waitForLock();await blocker.query('COMMIT')
      expect(await pending).toBeNull();expect(await maintenance.recoverExpired()).toBe(1)
      expect((await owner.query('SELECT state,attempt FROM public.execution_jobs WHERE id=$1',[j.id])).rows[0]).toEqual({state:'interrupted',attempt:0})
    } finally {await blocker.query('ROLLBACK');blocker.release();await pending?.catch(()=>{})}
  })
  it('commits either cancellation or completion under a race without overwriting the winning terminal result',async()=> {
    const j=await enqueue(),c=(await jobs().claim('worker'))!;await jobs().start(c.lease)
    const results=await Promise.allSettled([jobs().cancel(j.id),jobs().complete(c.lease)]),state=(await jobs().get(j.id)).state
    expect(['cancel_requested','completed']).toContain(state)
    if(state==='completed') {expect(results.every(r=>r.status==='fulfilled')).toBe(true);expect((await jobs().cancel(j.id)).state).toBe('completed')}
    else {expect(results[1]).toMatchObject({status:'rejected',reason:{statusCode:409}});await jobs().acknowledgeCancelled(c.lease)}
    expect((await jobs().attempts(j.id))[0].ended_at).toBeInstanceOf(Date)
  })
})

describe('Atomic PostgreSQL execution output publication',()=> {
  it('publishes one private transcript together with the terminal job under duplicate completion delivery',async()=> {
    const j=await enqueue(),c=(await jobs().claim('publisher'))!;await jobs().start(c.lease)
    const output={state:'completed' as const,messages:[{role:'assistant' as const,content:'结果'}]}
    const published=await Promise.all(Array.from({length:8},()=>jobs().publish(c.lease,output)))
    expect(new Set(published.map(p=>p.published_run_id)).size).toBe(1)
    expect(published[0]).toMatchObject({state:'completed',published_run_id:expect.any(String)})
    const history=await conversations().history(j.agent_id,j.session_id!)
    expect(history.items.map(m=>[m.role,m.content])).toEqual([['user','准备一份方案'],['assistant','结果']])
    expect(history.revision).toBe('1');expect((await jobs().attempts(j.id))[0].state).toBe('completed')
    await expect(jobs().publish(c.lease,{...output,messages:[{role:'assistant',content:'改写旧结果'}]})).rejects.toMatchObject({statusCode:409})
    expect((await conversations().history(j.agent_id,j.session_id!)).revision).toBe('1')
  })
  it('rolls back transcript, session sequence and terminal state when any output insert fails',async()=> {
    const j=await enqueue(),c=(await jobs().claim('publisher'))!;await jobs().start(c.lease)
    await owner.query(`CREATE FUNCTION public.output_failure_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$;
      CREATE TRIGGER output_failure_fixture BEFORE INSERT ON public.messages FOR EACH ROW EXECUTE FUNCTION public.output_failure_fixture()`)
    const output={state:'completed' as const,messages:[{role:'assistant' as const,content:'不会丢失的结果'}]}
    try {
      await expect(jobs().publish(c.lease,output)).rejects.toThrow()
      expect((await jobs().get(j.id)).state).toBe('running');expect((await jobs().attempts(j.id))[0].state).toBe('running')
      expect(await conversations().history(j.agent_id,j.session_id!)).toMatchObject({items:[],revision:'0'})
    } finally {await owner.query('DROP TRIGGER output_failure_fixture ON public.messages;DROP FUNCTION public.output_failure_fixture()')}
    expect((await jobs().publish(c.lease,output)).state).toBe('completed')
  })
  it('publishes one Agent group message without a duplicate system result or private tool transcript',async()=> {
    const {target,room,agent}=await groupFixture(),source=await rooms().postMessage(room.id,{requestId:'source',text:'请处理'})
    const j=await jobs().enqueue({requestId:'group-result',target,prompt:'私人执行上下文'}),c=(await jobs().claim('publisher'))!;await jobs().start(c.lease)
    // Human request keys cannot occupy the Agent publication namespace.
    await rooms().postMessage(room.id,{requestId:'execution:'+j.id,text:'普通人员消息'})
    const output={state:'completed' as const,messages:[{role:'toolResult' as const,content:'不公开的工具输出',toolName:'read'}],roomText:'最终交付',replyToMessageId:source.id}
    const receipt=await jobs().publish(c.lease,output);expect((await jobs().publish(c.lease,output)).published_room_message_id).toBe(receipt.published_room_message_id)
    const page=await rooms(bobScope).messages(room.id)
    expect(page.items).toHaveLength(3)
    expect(page.items[2]).toMatchObject({sender_type:'agent',sender_id:agent.id,text:'最终交付',reply_to_message_id:source.id,execution_job_id:j.id,execution_attempt:1,execution_state:'completed'})
    expect(JSON.stringify(page)).not.toContain('不公开');expect(JSON.stringify(page)).not.toContain('私人执行上下文')
    expect((await rooms().getMessage(room.id,receipt.published_room_message_id!)).sender_id).toBe(agent.id)
  })
  it('rejects cross-room reply targets and rolls back group sequence when publication fails',async()=> {
    const {target,room}=await groupFixture(),outside=await rooms().createRoom({name:'其他群'}),reply=await rooms().postMessage(outside.id,{requestId:'outside',text:'other'})
    const j=await jobs().enqueue({requestId:'bad-reply',target,prompt:'x'}),c=(await jobs().claim('publisher'))!;await jobs().start(c.lease)
    const output={state:'completed' as const,messages:[],roomText:'结果'}
    await expect(jobs().publish(c.lease,{...output,replyToMessageId:reply.id})).rejects.toMatchObject({statusCode:404})
    expect((await rooms().getRoom(room.id)).last_sequence).toBe(0)
    await owner.query(`CREATE FUNCTION public.room_output_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$;
      CREATE TRIGGER room_output_failure BEFORE INSERT ON public.team_room_messages FOR EACH ROW EXECUTE FUNCTION public.room_output_failure()`)
    try {await expect(jobs().publish(c.lease,output)).rejects.toThrow();expect((await rooms().getRoom(room.id)).last_sequence).toBe(0);expect((await jobs().get(j.id)).state).toBe('running')}
    finally {await owner.query('DROP TRIGGER room_output_failure ON public.team_room_messages;DROP FUNCTION public.room_output_failure()')}
    expect((await jobs().publish(c.lease,output)).state).toBe('completed')
  })
  it('does not publish late success after cancellation, revocation or lease loss',async()=> {
    const j=await enqueue('cancelled-output'),c=(await jobs().claim('publisher'))!;await jobs().start(c.lease);await jobs().cancel(j.id)
    await expect(jobs().publish(c.lease,{state:'completed',messages:[{role:'assistant',content:'迟到成功'}]})).rejects.toMatchObject({statusCode:409})
    expect((await jobs().publish(c.lease,{state:'cancelled',messages:[{role:'assistant',content:'停止前的部分内容'}]})).state).toBe('cancelled')
    const next=await enqueue('expired-output'),expired=(await jobs().claim('publisher'))!;await jobs().start(expired.lease);await expire(next.id)
    await expect(jobs().publish(expired.lease,{state:'completed',messages:[]})).rejects.toMatchObject({statusCode:409})
    expect((await conversations().history(next.agent_id,next.session_id!)).items).toEqual([])
    const {room,agent,target}=await groupFixture(),group=await jobs().enqueue({requestId:'revoked-output',target,prompt:'x'}),gc=(await jobs().claim('publisher'))!;await jobs().start(gc.lease)
    await rooms(bobScope).removeAgent(room.id,agent.id,1)
    expect((await jobs().publish(gc.lease,{state:'completed',messages:[],roomText:'不应发布'})).state).toBe('interrupted')
    expect((await rooms().messages(room.id)).items).toEqual([]);expect((await jobs().get(group.id)).published_room_message_id).toBeUndefined()
  })
  it('rechecks a group grant after publication waits on workspace mutation',async()=> {
    const {room,agent,target}=await groupFixture(),j=await jobs().enqueue({requestId:'waiting-output',target,prompt:'x'}),c=(await jobs().claim('publisher'))!;await jobs().start(c.lease)
    const locked=deferred<void>(),release=deferred<void>()
    const revoke=database.withScope(aliceScope,async client=> {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337955))',[aliceScope.organizationId+':'+room.workspace_id]);locked.resolve()
      await release.promise;await client.query('DELETE FROM public.team_room_agents WHERE room_id=$1 AND agent_id=$2',[room.id,agent.id])
    })
    await locked.promise
    const publication=jobs().publish(c.lease,{state:'completed',messages:[],roomText:'不应发布'})
    try {await waitForLock()} finally {release.resolve()}
    await revoke;expect((await publication).state).toBe('interrupted');expect((await rooms().messages(room.id)).items).toEqual([])
  })
})

describe('PostgreSQL execution runner using the existing runtime handle contract',()=> {
  it('runs a prepared adapter only after start and saves its streamed transcript once',async()=> {
    const j=await enqueue(),submit=vi.fn(),dispose=vi.fn(async()=>{})
    const runner=new PostgresExecutionRunner(jobs(),{workerId:'runner',prepare:async context=> {
      expect((await jobs().get(context.job.id)).state).toBe('leased');return prepared(successfulRuntime(),submit,dispose)
    }})
    const result=await runner.runNext();expect(result).toMatchObject({id:j.id,state:'completed',published_run_id:expect.any(String)})
    expect(submit).toHaveBeenCalledTimes(1);expect(dispose).toHaveBeenCalledTimes(1)
    expect(submit.mock.calls[0][0]).toMatchObject({query:'准备一份方案',deadlineAt:expect.any(Number)})
    expect((await conversations().history(j.agent_id,j.session_id!)).items.map(m=>m.role)).toEqual(['user','assistant','toolCall','toolResult','assistant'])
    expect(()=>getDatabase()).toThrow()
  })
  it('retries preparation failure without submitting, and stops a cancelled preparation before submit',async()=> {
    const j=await enqueue(),failed=new PostgresExecutionRunner(jobs(),{workerId:'prepare',prepare:async()=>{throw new Error('not ready')}})
    expect((await failed.runNext())?.state).toBe('retry_wait');await ready(j.id)
    const entered=deferred<void>(),release=deferred<void>(),submit=vi.fn(),disposed=deferred<void>()
    const runner=new PostgresExecutionRunner(jobs(),{workerId:'prepare',prepare:async()=>{entered.resolve();await release.promise;return prepared(successfulRuntime(),submit,vi.fn(async()=>disposed.resolve()))}})
    const task=runner.runNext();await entered.promise;await jobs().cancel(j.id);release.resolve()
    expect((await task)?.state).toBe('cancelled');await disposed.promise;expect(submit).not.toHaveBeenCalled()
    expect((await conversations().history(j.agent_id,j.session_id!)).items).toEqual([])
  })
  it('waits for runtime termination before publishing cancellation and preserves partial output',async()=> {
    const j=await enqueue(),seen=deferred<void>(),done=deferred<RuntimeTurnResult>(),cancel=vi.fn(async()=>{done.resolve({error:'cancelled'})})
    const handle:RuntimeSubmitHandle={runId:'fixture',result:done.promise,cancel,events:(async function*(){
      yield {type:'text_delta' as const,runId:'fixture',source:'fixture',delta:'已有部分内容'};seen.resolve();await done.promise
    })()}
    const runner=new PostgresExecutionRunner(jobs(),{workerId:'running',heartbeatMs:10,stopGraceMs:100,prepare:async()=>prepared(handle)})
    const task=runner.runNext();await seen.promise;await jobs().cancel(j.id)
    expect((await task)?.state).toBe('cancelled');expect(cancel).toHaveBeenCalledTimes(1)
    expect((await conversations().history(j.agent_id,j.session_id!)).items.map(m=>m.content)).toEqual(['准备一份方案','已有部分内容'])
  })
  it('does not claim cancellation succeeded when the runtime never confirms stopping',async()=> {
    const j=await enqueue(),seen=deferred<void>(),done=deferred<RuntimeTurnResult>()
    const handle:RuntimeSubmitHandle={runId:'fixture',result:done.promise,cancel:async()=>{},events:(async function*(){seen.resolve();await done.promise})()}
    const runner=new PostgresExecutionRunner(jobs(),{workerId:'stuck',heartbeatMs:10,stopGraceMs:20,prepare:async()=>prepared(handle)})
    const task=runner.runNext();await seen.promise;await jobs().cancel(j.id)
    try {expect((await task)?.state).toBe('cancel_requested');expect((await conversations().history(j.agent_id,j.session_id!)).items).toEqual([])}
    finally {done.resolve({error:'stopped by test cleanup'})}
  })
  it('does not replay the runtime when publication fails before or after commit',async()=> {
    for(const committed of [false,true]) {
      const j=await enqueue('publication-'+committed),repo=jobs(),publish=repo.publish.bind(repo),submit=vi.fn()
      vi.spyOn(repo,'publish').mockImplementationOnce(async(lease,output)=>{if(committed) await publish(lease,output);throw new Error('lost database response')})
      const runner=new PostgresExecutionRunner(repo,{workerId:'publish',prepare:async()=>prepared(successfulRuntime(),submit)})
      expect((await runner.runNext())?.state).toBe('completed');expect(submit).toHaveBeenCalledTimes(1)
      expect((await conversations().history(j.agent_id,j.session_id!)).revision).toBe('1')
    }
  })
  it('stops a timed-out runtime and persists a cancelled result with a timeout reason',async()=> {
    const j=await enqueue(),done=deferred<RuntimeTurnResult>()
    const handle:RuntimeSubmitHandle={runId:'fixture',result:done.promise,cancel:async()=>{done.resolve({error:'cancelled'})},events:(async function*(){await done.promise})()}
    const runner=new PostgresExecutionRunner(jobs(),{workerId:'timeout',timeoutMs:500,heartbeatMs:10,stopGraceMs:100,prepare:async()=>prepared(handle)})
    expect(await runner.runNext()).toMatchObject({id:j.id,state:'cancelled',failure_code:'execution_timeout'})
    expect((await conversations().history(j.agent_id,j.session_id!)).revision).toBe('1')
  })
  it('does not automatically retry a runtime submit failure after start was committed',async()=> {
    const j=await enqueue(),runner=new PostgresExecutionRunner(jobs(),{workerId:'submit',prepare:async()=>({session:{type:'fixture',id:'fixture'},source:'fixture',
      submit:()=>{throw new Error('submission outcome unknown')},dispose:async()=>{}})})
    expect(await runner.runNext()).toMatchObject({id:j.id,state:'failed',attempt:1})
    expect(await jobs().claim('retry')).toBeNull()
  })
  it('removes discarded model-retry text and reasoning from the committed transcript',async()=> {
    const j=await enqueue(),handle:RuntimeSubmitHandle={runId:'fixture',result:Promise.resolve({outputText:'保留最终'}),cancel:async()=>{},events:(async function*(){
      yield {type:'text_delta' as const,runId:'fixture',source:'fixture',delta:'保留作废'}
      yield {type:'reasoning_delta' as const,runId:'fixture',source:'fixture',delta:'作废推理'}
      yield {type:'model_retry' as const,runId:'fixture',source:'fixture',state:'retrying' as const,attempt:1,discardTextChars:2,discardReasoningChars:4}
      yield {type:'text_delta' as const,runId:'fixture',source:'fixture',delta:'最终'}
    })()}
    const runner=new PostgresExecutionRunner(jobs(),{workerId:'retry-stream',prepare:async()=>prepared(handle)})
    expect((await runner.runNext())?.state).toBe('completed')
    expect((await conversations().history(j.agent_id,j.session_id!)).items.map(m=>m.content)).toEqual(['准备一份方案','保留最终'])
  })
  it('refuses to report successful delivery if an unconnected artifact transport returned files',async()=> {
    await enqueue();const handle=successfulRuntime();handle.result=Promise.resolve({outputText:'见附件',workFiles:[{path:'a.txt',size:1,sha256:'a'.repeat(64),data:'YQ=='}]})
    const runner=new PostgresExecutionRunner(jobs(),{workerId:'files',prepare:async()=>prepared(handle)})
    expect((await runner.runNext())?.state).toBe('failed')
  })
})
