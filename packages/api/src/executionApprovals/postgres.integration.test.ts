import {randomBytes,randomUUID} from 'node:crypto'
import {beforeAll,beforeEach,afterAll,describe,it,expect} from 'vitest'
import {createAccessToken,getPasswordHashAsync,getDatabase,type AuthUserRow} from '@synbeat/core'
import {approvalActionDigest} from '@synbeat/harness'
import {createPostgresPool,migratePostgres,grantPostgresKnowledgeRole,grantPostgresConversationRole,grantPostgresCollaborationRole,
  grantPostgresExecutionRole,grantPostgresIdentityRole,grantPostgresExecutionMaintenanceRole,PostgresDatabase,PostgresIdentityStore,
  PostgresConversationStore,PostgresCollaborationStore,PostgresExecutionStore,PostgresExecutionMaintenance,PostgresApprovalStore,
  postgresTenantTables,type TenantScope} from '@synbeat/core/postgres'
import {PostgresApprovalService} from '../services/postgresApprovalService.js'
import {createPostgresIdentityApp} from '../postgresApp.js'

const adminUrl=process.env.SYNBEAT_PG_TEST_ADMIN_URL
if(!adminUrl||!['127.0.0.1','localhost','[::1]'].includes(new URL(adminUrl).hostname)) throw new Error('Run pnpm test:postgres on an isolated local server.')
const name='synbeat_approval_'+randomBytes(6).toString('hex'),ownerRole=name+'_owner',dataRole=name+'_data',identityRole=name+'_identity',maintenanceRole=name+'_maintenance'
const password=randomBytes(24).toString('hex'),roles:string[]=[]
let control:ReturnType<typeof createPostgresPool>,owner:typeof control,data:typeof control,accounts:typeof control,maintenancePool:typeof control
let database:PostgresDatabase,identity:PostgresIdentityStore,maintenance:PostgresExecutionMaintenance,app:ReturnType<typeof createPostgresIdentityApp>,runtimeUrl:string,created=false
let alice:AuthUserRow,bob:AuthUserRow,eve:AuthUserRow,aliceScope:TenantScope,bobScope:TenantScope,eveScope:TenantScope,otherScope:TenantScope
let aliceToken:string,bobToken:string,eveToken:string,otherToken:string
const approvals=(scope=aliceScope)=>new PostgresApprovalStore(database,scope)
const jobs=(scope=aliceScope)=>new PostgresExecutionStore(database,scope)
const conversations=(scope=aliceScope)=>new PostgresConversationStore(database,scope)
const rooms=(scope=aliceScope)=>new PostgresCollaborationStore(database,scope)
const request=(path:string,body?:unknown,token=aliceToken)=>app.request('/api'+path,{method:body===undefined?'GET':'POST',
  headers:{Authorization:`Bearer ${token}`,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})})
async function fixture(shared=false,signal?:AbortSignal) {
  const agent=await conversations(shared?bobScope:aliceScope).createAgent({name:shared?'Bob 的助理':'Alice 的助理',harnessKind:'pi'})
  const room=shared?await rooms().createRoom({name:'审批协作',userIds:[bob.id,eve.id]}):null
  if(room) await rooms(bobScope).addAgent(room.id,agent.id)
  const session=room?null:await conversations().createSession(agent.id)
  const target=room?{roomId:room.id,agentId:agent.id}:{sessionId:session!.id}
  const job=await jobs().enqueue({requestId:randomUUID(),prompt:'运行受控工具',target})
  const claimed=(await jobs().claim('approval-worker',60000))!;expect(claimed.job.id).toBe(job.id)
  await jobs().start(claimed.lease)
  const systemSessionId=session?.id??'room:'+room!.id+':'+agent.id
  const service=new PostgresApprovalService(approvals(),claimed.lease,systemSessionId,signal)
  const input={sessionId:systemSessionId,toolName:'bash',toolInput:{command:'echo 审批',cwd:'/workspace'},severity:'high' as const,summary:'执行命令',timeoutMs:300000}
  const pending=await service.createRequest(input,job.id)
  const path=room?'/hub/rooms/'+room.id+'/approvals':'/agents/'+agent.id+'/sessions/'+session!.id+'/approvals'
  return {agent,room,session,job,lease:claimed.lease,service,input,pending,path}
}
beforeAll(async()=> {
  control=createPostgresPool(adminUrl!,{max:2})
  for(const role of [ownerRole,dataRole,identityRole,maintenanceRole]) {await control.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);roles.push(role)}
  await control.query(`CREATE DATABASE "${name}" OWNER "${ownerRole}"`);created=true
  const url=new URL(adminUrl!);url.pathname='/'+name;url.username=ownerRole;url.password=password
  owner=createPostgresPool(url.toString(),{max:4});await migratePostgres(owner)
  await grantPostgresKnowledgeRole(owner,dataRole);await grantPostgresConversationRole(owner,dataRole);await grantPostgresCollaborationRole(owner,dataRole)
  await grantPostgresExecutionRole(owner,dataRole);await grantPostgresIdentityRole(owner,identityRole);await grantPostgresExecutionMaintenanceRole(owner,maintenanceRole)
  url.username=dataRole;runtimeUrl=url.toString();data=createPostgresPool(runtimeUrl,{max:8});database=await PostgresDatabase.connect(data)
  url.username=identityRole;accounts=createPostgresPool(url.toString(),{max:2});identity=await PostgresIdentityStore.connect(accounts)
  url.username=maintenanceRole;maintenancePool=createPostgresPool(url.toString(),{max:2});maintenance=await PostgresExecutionMaintenance.connect(maintenancePool)
  const passwordHash=await getPasswordHashAsync('approval-fixture')
  alice=await identity.register({username:'approval_alice',email:'a@example.test',passwordHash});bob=await identity.register({username:'approval_bob',email:'b@example.test',passwordHash});eve=await identity.register({username:'approval_eve',email:'e@example.test',passwordHash})
  await owner.query("INSERT INTO public.organizations(id,slug,name) VALUES ('org-a','a','A'),('org-b','b','B')")
  await owner.query(`INSERT INTO public.memberships(id,organization_id,user_id,role) VALUES ('aa','org-a',$1,'owner'),('ba','org-a',$2,'member'),('ea','org-a',$3,'admin'),('ab','org-b',$1,'owner')`,[alice.id,bob.id,eve.id])
  aliceScope={organizationId:'org-a',userId:alice.id};bobScope={organizationId:'org-a',userId:bob.id};eveScope={organizationId:'org-a',userId:eve.id};otherScope={organizationId:'org-b',userId:alice.id}
  const token=(user:AuthUserRow,org='org-a')=>createAccessToken({sub:user.username,uid:user.publicId,org_id:org,ver:0})
  aliceToken=await token(alice);bobToken=await token(bob);eveToken=await token(eve);otherToken=await token(alice,'org-b')
  app=createPostgresIdentityApp(identity,database,{name:'local',put:async()=>{throw new Error('unused')},get:async()=>null})
},60000)
beforeEach(async()=> {
  await owner.query(`TRUNCATE ${postgresTenantTables.map(t=>'public.'+t).join(',')} RESTART IDENTITY`)
  await owner.query("UPDATE public.users SET status='active';UPDATE public.memberships SET status='active'")
})
afterAll(async()=> {
  try {await data?.end();await accounts?.end();await maintenancePool?.end();await owner?.end();if(created) await control.query(`DROP DATABASE "${name}"`);for(const role of roles) await control.query(`DROP ROLE "${role}"`)} finally {await control?.end()}
},30000)

describe('PostgreSQL execution approvals and runtime adapter',()=> {
  it('persists exact tool input and recovers decisions through an independent process connection without SQLite',async()=> {
    expect(()=>getDatabase()).toThrow()
    const f=await fixture();expect(f.pending.actionDigest).toBe(approvalActionDigest(f.pending.id,f.pending))
    const response=await request(f.path);expect(response.status).toBe(200);expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect((await response.json()).items).toMatchObject([{id:f.pending.id,agent_name:'Alice 的助理',job_id:f.job.id,tool_input:f.input.toolInput}])
    const second=createPostgresPool(runtimeUrl,{max:2})
    try {
      const store=new PostgresApprovalStore(await PostgresDatabase.connect(second),aliceScope)
      await store.decide(f.pending.id,'approved')
      expect(await f.service.waitForDecision(f.pending.id)).toBe('approved')
      expect((await(await request(f.path)).json()).items).toEqual([])
      expect((await owner.query('SELECT status,decided_by FROM public.execution_approvals WHERE id=$1',[f.pending.id])).rows[0]).toEqual({status:'approved',decided_by:alice.id})
    } finally {await second.end()}
  })
  it('checks the action digest sent by the conversation before saving a decision',async()=>{
    const f=await fixture(),path=f.path+'/'+f.pending.id
    expect((await request(path,{decision:'approved',action_digest:'wrong'})).status).toBe(409)
    expect((await request(path,{decision:'approved',action_digest:f.pending.actionDigest})).status).toBe(200)
    expect(await f.service.waitForDecision(f.pending.id)).toBe('approved')
  })
  it('authorizes shared decisions by current writers without exposing private session approvals',async()=> {
    const own=await fixture(),shared=await fixture(true)
    expect((await request(own.path,undefined,bobToken)).status).toBe(404)
    expect((await(await request(shared.path,undefined,eveToken)).json()).items).toMatchObject([{id:shared.pending.id,agent_name:'Bob 的助理'}])
    expect((await request(shared.path+'/'+shared.pending.id,{decision:'approved'},eveToken)).status).toBe(200)
    expect(await shared.service.waitForDecision(shared.pending.id)).toBe('approved')
    expect((await owner.query('SELECT decided_by FROM public.execution_approvals WHERE id=$1',[shared.pending.id])).rows[0].decided_by).toBe(eve.id)
    expect((await request(shared.path+'/'+own.pending.id,{decision:'approved'},eveToken)).status).toBe(404)
  })
  it('rejects cross-tenant, unbound URLs, caller-forged deciders and runtime self-approval',async()=> {
    const f=await fixture()
    expect((await request(f.path,undefined,otherToken)).status).toBe(404)
    expect((await request(f.path+'/'+f.pending.id,{decision:'approved'},bobToken)).status).toBe(404)
    expect((await request(f.path+'/'+f.pending.id,{decision:'approved',decided_by:bob.id})).status).toBe(422)
    expect((await request(f.path.replace(f.agent.id,'wrong')+'/'+f.pending.id,{decision:'approved'})).status).toBe(404)
    await expect(f.service.approve(f.pending.id,String(alice.id))).rejects.toMatchObject({statusCode:403})
    await expect(f.service.reject(f.pending.id)).rejects.toMatchObject({statusCode:403})
    for(const scope of [bobScope,eveScope,otherScope]) expect(await database.withScope(scope,async c=>(await c.query('SELECT id FROM public.execution_approvals')).rows)).toEqual([])
    await expect(accounts.query('SELECT * FROM public.execution_approvals')).rejects.toMatchObject({code:'42501'})
    await expect(maintenancePool.query('SELECT * FROM public.execution_approvals')).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.execution_approvals SET tool_input='{}' WHERE id=$1",[f.pending.id]))).rejects.toMatchObject({code:'42501'})
  })
  it('commits exactly one concurrent decision and reports stale clicks as conflicts',async()=> {
    const f=await fixture(true)
    const responses=await Promise.all([request(f.path+'/'+f.pending.id,{decision:'approved'}),request(f.path+'/'+f.pending.id,{decision:'rejected',reason:'不执行'},eveToken)])
    expect(responses.map(r=>r.status).sort()).toEqual([200,409])
    const saved=(await owner.query('SELECT status,decided_by FROM public.execution_approvals WHERE id=$1',[f.pending.id])).rows[0]
    expect(saved.decided_by).toBe(saved.status==='approved'?alice.id:eve.id)
    expect(await f.service.waitForDecision(f.pending.id)).toBe(saved.status)
    expect((await request(f.path+'/'+f.pending.id,{decision:'approved'})).status).toBe(409)
  })
  it('removes pending notifications atomically when cancellation is requested and refuses old decisions',async()=> {
    const f=await fixture()
    await jobs().cancel(f.job.id)
    expect((await owner.query('SELECT status FROM public.execution_approvals WHERE id=$1',[f.pending.id])).rows[0].status).toBe('cancelled')
    expect((await(await request(f.path)).json()).items).toEqual([])
    expect((await request(f.path+'/'+f.pending.id,{decision:'approved'})).status).toBe(409)
    expect(await f.service.waitForDecision(f.pending.id)).toBe('rejected')
  })
  it('refuses to reuse a previous approval after task completion even if it had been approved',async()=> {
    const f=await fixture();await approvals().decide(f.pending.id,'approved');await jobs().complete(f.lease)
    expect(await f.service.waitForDecision(f.pending.id)).toBe('rejected')
    expect((await owner.query('SELECT status FROM public.execution_approvals WHERE id=$1',[f.pending.id])).rows[0].status).toBe('approved')
  })
  it('rechecks workspace membership for a different human decider',async()=> {
    const f=await fixture(true)
    await rooms().changeMember(f.room!.workspace_id,eve.id,1,{role:'viewer'})
    expect((await request(f.path,undefined,eveToken)).status).toBe(404)
    expect((await request(f.path+'/'+f.pending.id,{decision:'approved'},eveToken)).status).toBe(404)
    expect(await approvals().observe(f.lease,f.pending.id)).toBe('pending')
    expect((await request(f.path+'/'+f.pending.id,{decision:'approved'},bobToken)).status).toBe(200)
  })
  it('hides old approvals after Agent removal and never revives them on re-addition',async()=> {
    const f=await fixture(true)
    await rooms(bobScope).removeAgent(f.room!.id,f.agent.id,1)
    expect((await(await request(f.path)).json()).items).toEqual([])
    expect(await f.service.waitForDecision(f.pending.id)).toBe('rejected')
    await rooms(bobScope).addAgent(f.room!.id,f.agent.id)
    expect((await request(f.path+'/'+f.pending.id,{decision:'approved'})).status).toBe(409)
  })
  it('invalidates decisions after Agent configuration changes',async()=> {
    const f=await fixture();await approvals().decide(f.pending.id,'approved')
    await conversations().updateAgent(f.agent.id,f.agent.version,{name:'改过配置的助理'})
    expect(await f.service.waitForDecision(f.pending.id)).toBe('rejected')
  })
  it('bounds input, rejects wrong execution/session and deduplicates internal creation receipts',async()=> {
    const f=await fixture()
    await expect(f.service.createRequest({...f.input,toolInput:{command:'x'.repeat(65537)}})).rejects.toMatchObject({statusCode:422})
    await expect(f.service.createRequest({...f.input,toolInput:{value:Infinity}})).rejects.toMatchObject({statusCode:422})
    await expect(f.service.createRequest({...f.input,sessionId:'different'})).rejects.toMatchObject({statusCode:409})
    await expect(f.service.createRequest(f.input,'different')).rejects.toMatchObject({statusCode:409})
    const input={...f.input,id:randomUUID(),actionDigest:'a'.repeat(64)}
    const results=await Promise.all(Array.from({length:6},()=>approvals().create(f.lease,input)))
    expect(new Set(results.map(r=>r.id)).size).toBe(1)
    await expect(approvals().create(f.lease,{...input,toolInput:{command:'different'}})).rejects.toMatchObject({statusCode:409})
    expect((await owner.query('SELECT count(*)::int AS n FROM public.execution_approvals')).rows[0].n).toBe(2)
  })
  it('expires by database time after waiting on a lock, not by a stale UI snapshot',async()=> {
    const f=await fixture(),short=await f.service.createRequest({...f.input,timeoutMs:150})
    const lock=await owner.connect();await lock.query('BEGIN');await lock.query('SELECT id FROM public.execution_jobs WHERE id=$1 FOR UPDATE',[f.job.id])
    const deciding=approvals().decide(short.id,'approved').then(()=>null,error=>error)
    try {await new Promise(r=>setTimeout(r,200))} finally {await lock.query('COMMIT');lock.release()}
    expect(await deciding).toMatchObject({statusCode:409})
    expect(await f.service.waitForDecision(short.id)).toBe('timeout')
    expect((await owner.query('SELECT status FROM public.execution_approvals WHERE id=$1',[short.id])).rows[0].status).toBe('timed_out')
  })
  it('persists local wait timeouts and cancels interrupted waits without granting permission',async()=> {
    const abort=new AbortController(),f=await fixture(false,abort.signal)
    expect(await f.service.waitForDecision(f.pending.id,1)).toBe('timeout')
    expect((await request(f.path+'/'+f.pending.id,{decision:'approved'})).status).toBe(409)
    const next=await f.service.createRequest(f.input),waiting=f.service.waitForDecision(next.id)
    abort.abort();expect(await waiting).toBe('rejected')
    expect((await owner.query('SELECT status FROM public.execution_approvals WHERE id=$1',[next.id])).rows[0].status).toBe('cancelled')
  })
  it('rechecks the approval deadline after an unchanged row lock is released',async()=> {
    const f=await fixture(),short=await f.service.createRequest({...f.input,timeoutMs:300})
    await approvals().decide(short.id,'approved')
    const lock=await owner.connect();await lock.query('BEGIN');await lock.query('SELECT id FROM public.execution_approvals WHERE id=$1 FOR UPDATE',[short.id])
    const observing=approvals().observe(f.lease,short.id)
    try {await new Promise(r=>setTimeout(r,350))} finally {await lock.query('COMMIT');lock.release()}
    expect(await observing).toBe('timed_out')
  })
  it('immediately cancels pending approvals on observation after requester revocation',async()=> {
    const f=await fixture()
    await f.service.createRequest({...f.input,toolName:'network_connection'})
    await owner.query("UPDATE public.memberships SET status='removed',access_version=access_version+1 WHERE organization_id='org-a' AND user_id=$1",[alice.id])
    expect(await f.service.waitForDecision(f.pending.id)).toBe('rejected')
    const rows=(await owner.query('SELECT status,decision_reason FROM public.execution_approvals WHERE job_id=$1',[f.job.id])).rows
    expect(rows).toHaveLength(2)
    expect(rows).toEqual(Array(2).fill({status:'cancelled',decision_reason:'execution_authority_changed'}))
    expect(await f.service.waitForDecision(f.pending.id)).toBe('rejected')
    expect(await maintenance.expireApprovals(1)).toBe(0)
  })
  it('allows bounded function-only cleanup after requester revocation without exposing arguments',async()=> {
    const f=await fixture()
    await f.service.createRequest({...f.input,toolName:'network_connection'})
    await owner.query("UPDATE public.memberships SET status='removed',access_version=access_version+1 WHERE organization_id='org-a' AND user_id=$1",[alice.id])
    // No active observer: maintenance must still clean up in bounded batches.
    expect((await owner.query("SELECT count(*)::int AS n FROM public.execution_approvals WHERE job_id=$1 AND status='pending'",[f.job.id])).rows[0].n).toBe(2)
    expect(await maintenance.expireApprovals(1)).toBe(1)
    expect(await maintenance.expireApprovals(1)).toBe(1)
    expect(await maintenance.expireApprovals(1)).toBe(0)
    await expect(maintenance.expireApprovals(201)).rejects.toMatchObject({statusCode:422})
    await expect(data.query('SELECT public.synbeat_expire_execution_approvals(1)')).rejects.toMatchObject({code:'42501'})
    expect((await owner.query('SELECT status FROM public.execution_approvals WHERE id=$1',[f.pending.id])).rows[0].status).toBe('cancelled')
  })
  it('pages approvals without mixing sessions and removes them from pending lists after expiry or lease loss',async()=> {
    const f=await fixture();await f.service.createRequest({...f.input,toolName:'read'});await f.service.createRequest({...f.input,toolName:'write'})
    const first=await(await request(f.path+'?limit=2')).json();expect(first.items).toHaveLength(2);expect(first.next_cursor).toBeTruthy()
    const second=await(await request(f.path+'?limit=2&after='+first.next_cursor)).json();expect(second.items).toHaveLength(1);expect(second.next_cursor).toBe(null)
    expect(new Set([...first.items,...second.items].map((r:any)=>r.id)).size).toBe(3)
    await owner.query("UPDATE public.execution_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[f.job.id])
    expect((await(await request(f.path)).json()).items).toEqual([])
    expect(await maintenance.expireApprovals(2)).toBe(2);expect(await maintenance.expireApprovals(2)).toBe(1)
  })
  it('allows the exact worker to cancel its approvals after account revocation',async()=> {
    const f=await fixture();await owner.query("UPDATE public.users SET status='disabled' WHERE id=$1",[alice.id])
    await f.service.cancelAllPending(f.input.sessionId)
    expect((await owner.query('SELECT status FROM public.execution_approvals WHERE id=$1',[f.pending.id])).rows[0].status).toBe('cancelled')
    await expect(approvals().cancel({...f.lease,token:'0'.repeat(64)})).rejects.toMatchObject({statusCode:409})
  })
  it('cannot cancel a successor task or use a guessed lease receipt',async()=> {
    const f=await fixture();await jobs().complete(f.lease)
    const job=await jobs().enqueue({requestId:randomUUID(),target:{sessionId:f.session!.id},prompt:'next'})
    const next=(await jobs().claim('next-worker',60000))!;expect(next.job.id).toBe(job.id);await jobs().start(next.lease)
    const service=new PostgresApprovalService(approvals(),next.lease,f.input.sessionId),pending=await service.createRequest(f.input)
    await f.service.cancelAllPending(f.input.sessionId)
    expect(await approvals().observe(next.lease,pending.id)).toBe('pending')
    await expect(approvals(otherScope).cancel(next.lease,pending.id)).rejects.toMatchObject({statusCode:409})
    await expect(approvals().cancel({...next.lease,token:'0'.repeat(64)},pending.id)).rejects.toMatchObject({statusCode:409})
  })
})
