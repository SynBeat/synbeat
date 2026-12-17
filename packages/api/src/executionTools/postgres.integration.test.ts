import {randomBytes} from 'node:crypto'
import {beforeAll,beforeEach,afterAll,describe,it,expect,vi} from 'vitest'
import {getDatabase} from '@synbeat/core'
import {canonicalJson,encodeRunGrantCapability,signRunGrant} from '@synbeat/security'
import {remoteToolCallJson,type RunGrantV1,type RemoteToolCall,type RemoteToolOperation,type SignedRunGrant} from '@synbeat/types'
import {createHash} from 'node:crypto'
import {createPostgresPool,migratePostgres,grantPostgresKnowledgeRole,grantPostgresConversationRole,grantPostgresCollaborationRole,
  grantPostgresExecutionRole,grantPostgresExecutionMaintenanceRole,PostgresDatabase,PostgresExecutionMaintenance,PostgresConversationStore,
  PostgresCollaborationStore,PostgresExecutionStore,PostgresEnvironmentStore,PostgresToolExecutionStore,postgresTenantTables,type TenantScope,type ToolCallReceipt} from '@synbeat/core/postgres'
import {PostgresToolAuthorizationService} from '../services/postgresToolAuthorization.js'
import {PostgresSandboxOrchestrator} from '../services/postgresSandboxOrchestrator.js'
import {createPostgresToolRun} from '../services/postgresToolRun.js'
import {MockSandboxProvider} from '../worker/mockSandboxProvider.js'
import type {SandboxLaunchSpec,SandboxToolChannel} from '../worker/sandboxProvider.js'

const adminUrl=process.env.SYNBEAT_PG_TEST_ADMIN_URL
if(!adminUrl||!['127.0.0.1','localhost','[::1]'].includes(new URL(adminUrl).hostname)) throw new Error('Run pnpm test:postgres on a disposable local server.')
const name='synbeat_tools_'+randomBytes(7).toString('hex'),ownerRole=name+'_owner',dataRole=name+'_data',maintenanceRole=name+'_maintenance',password=randomBytes(24).toString('hex')
let control:ReturnType<typeof createPostgresPool>,owner:typeof control,data:typeof control,recovery:typeof control,database:PostgresDatabase,maintenance:PostgresExecutionMaintenance
let authorization:PostgresToolAuthorizationService,created=false
const roles:string[]=[],alice={id:1,publicId:'tool-alice'},bob={id:2,publicId:'tool-bob'}
const aliceScope:TenantScope={organizationId:'org-a',userId:alice.id},bobScope:TenantScope={organizationId:'org-a',userId:bob.id},otherScope:TenantScope={organizationId:'org-b',userId:alice.id}
const conversations=(scope=aliceScope)=>new PostgresConversationStore(database,scope)
const rooms=(scope=aliceScope)=>new PostgresCollaborationStore(database,scope)
const jobs=(scope=aliceScope)=>new PostgresExecutionStore(database,scope)
const store=(scope=aliceScope)=>new PostgresToolExecutionStore(database,scope)
beforeAll(async()=> {
  control=createPostgresPool(adminUrl!,{max:2})
  for(const role of [ownerRole,dataRole,maintenanceRole]) {await control.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);roles.push(role)}
  await control.query(`CREATE DATABASE "${name}" OWNER "${ownerRole}"`);created=true
  const url=new URL(adminUrl!);url.pathname='/'+name;url.username=ownerRole;url.password=password;owner=createPostgresPool(url.toString(),{max:5})
  await migratePostgres(owner);await grantPostgresKnowledgeRole(owner,dataRole);await grantPostgresConversationRole(owner,dataRole)
  await grantPostgresCollaborationRole(owner,dataRole);await grantPostgresExecutionRole(owner,dataRole);await grantPostgresExecutionMaintenanceRole(owner,maintenanceRole)
  url.username=dataRole;data=createPostgresPool(url.toString(),{max:8});database=await PostgresDatabase.connect(data)
  url.username=maintenanceRole;recovery=createPostgresPool(url.toString(),{max:2});maintenance=await PostgresExecutionMaintenance.connect(recovery)
  authorization=new PostgresToolAuthorizationService(database)
  await owner.query(`INSERT INTO public.users(id,public_id,username,password_hash) OVERRIDING SYSTEM VALUE VALUES(1,'tool-alice','tool_alice','fixture'),(2,'tool-bob','tool_bob','fixture');
    INSERT INTO public.organizations(id,slug,name) VALUES('org-a','tools-a','A'),('org-b','tools-b','B');
    INSERT INTO public.memberships(id,organization_id,user_id,role) VALUES('a-a','org-a',1,'owner'),('a-b','org-a',2,'member'),('b-a','org-b',1,'owner')`)
},60000)
beforeEach(async()=> {
  await owner.query(`TRUNCATE ${postgresTenantTables.map(t=>'public.'+t).join(',')} RESTART IDENTITY`)
  await owner.query("UPDATE public.users SET status='active';UPDATE public.memberships SET status='active'")
})
afterAll(async()=> {
  try {await data?.end();await recovery?.end();await owner?.end();if(created) await control.query(`DROP DATABASE "${name}"`);for(const role of roles) await control.query(`DROP ROLE "${role}"`)}
  finally {await control?.end()}
},30000)
async function fixture(options:{group?:boolean;readOnly?:boolean;start?:boolean}={}) {
  const actorScope=aliceScope,ownerScope=options.group?bobScope:aliceScope
  const agent=await conversations(ownerScope).createAgent({name:'Tools-'+randomBytes(4).toString('hex'),harnessKind:'pi',harnessConfig:{systemPrompt:'private'}})
  const room=options.group?await rooms().createRoom({name:'Tools room',userIds:[bob.id]}):null
  if(room) await rooms(bobScope).addAgent(room.id,agent.id)
  const session=room?null:await conversations().createSession(agent.id)
  const job=await jobs().enqueue({requestId:randomBytes(12).toString('hex'),target:room?{roomId:room.id,agentId:agent.id}:{sessionId:session!.id},prompt:'tool test'})
  const claim=(await jobs().claim('tools-worker',60000))!,context=await store().inspect(claim.lease),now=Date.now(),access=options.readOnly?'read' as const:'write' as const
  const payload:RunGrantV1={version:1,organizationId:actorScope.organizationId,workspaceId:context.workspaceId,agentId:agent.id,systemSessionId:context.systemSessionId,
    runId:job.id,attempt:claim.lease.attempt,harness:'tools-only',permissionMode:options.readOnly?'read-only':'workspace-write',workspace:{access,mountPath:'/workspace'},
    ...(room?{teamWorkspace:{access,mountPath:'/team' as const}}:{}),skills:[],secrets:[],network:{mode:'offline',allowedDomains:[]},
    limits:{cpu:1,memoryMb:512,diskMb:512,pids:256,timeoutSeconds:300},policyDecisionId:'fixture',issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+300000).toISOString(),
    toolExecution:{scope:{organizationId:actorScope.organizationId,userId:alice.publicId,agentId:agent.id,sessionId:context.systemSessionId,runId:job.id,
      nodeId:'cloud-sandbox',nodeEpoch:randomBytes(32).toString('hex'),consentId:room?job.id:'consent',workspaceRef:context.workspaceId},projectMemory:false,
      ...(room?{room:{roomId:room.id,jobId:job.id}}:{})}}
  const grant=await authorization.issue(actorScope,claim.lease,payload)
  if(options.start!==false) await jobs().start(claim.lease)
  const ref={jobId:job.id,attempt:claim.lease.attempt,toolGrantDigest:grant.payloadDigest}
  return {agent,room,session,job,claim,context,grant,payload,ref,actorScope,ownerScope}
}
type Fixture=Awaited<ReturnType<typeof fixture>>
const call=(f:Fixture,operation:RemoteToolOperation={operation:'read',path:'hello.txt'},id=randomBytes(10).toString('hex')):RemoteToolCall=>({version:1,id,scope:f.payload.toolExecution!.scope,deadlineAt:Date.parse(f.payload.expiresAt),operation})
async function reserve(f:Fixture,value=call(f)):Promise<ToolCallReceipt> {
  const result=await store(f.actorScope).reserve(f.ref,value)
  if(result.kind!=='reserved') throw new Error('Expected a new tool call')
  return result.receipt
}
const completed=(r:ToolCallReceipt)=>({version:1 as const,id:r.id,digest:r.digest,status:'completed' as const,output:'done'})
const spec=(f:Fixture):SandboxLaunchSpec=>({grant:f.grant,image:'tools@sha256:'+'a'.repeat(64),workspaceSource:'/fixture/'+f.context.systemSessionId,
  ...(f.room?{teamWorkspaceSource:'/shared-fixture'}:{}),skillSources:[]})
async function until(check:()=>boolean|Promise<boolean>) {
  for(let n=0;n<300;n++) {if(await check()) return;await new Promise(r=>setTimeout(r,10))}
  throw new Error('Expected tool state did not arrive')
}
class ToolProvider extends MockSandboxProvider {
  calls:RemoteToolCall[]=[];authorizations=0;deauthorizations=0;connections=0;mode:'normal'|'lost'|'waiting'='normal'
  afterExecute?:()=>Promise<void>
  files=new Map<string,string>()
  override async launch(id:string,input:SandboxLaunchSpec) {
    const handle=await super.launch(id,input)
    let current:SignedRunGrant=input.grant,active=true,rejectPending:((e:Error)=>void)|undefined
    const channel:SandboxToolChannel={
      authorize:async grant=>{if(active) throw new Error('still active');current=grant;active=true;this.authorizations++},
      deauthorize:async()=>{if(rejectPending) throw new Error('still working');active=false;this.deauthorizations++},
      close:async()=>{active=false;rejectPending?.(new Error('channel closed'));rejectPending=undefined},
      execute:async call=> {
        if(!active||canonicalJson(call.scope)!==canonicalJson(current.payload.toolExecution!.scope)) throw new Error('invalid tool scope')
        this.calls.push(call)
        if(call.operation.operation==='write') this.files.set(call.operation.path,call.operation.content)
        if(this.mode==='waiting') await new Promise<void>((_,reject)=>{rejectPending=reject})
        if(this.mode==='lost') throw new Error('response lost after write')
        await this.afterExecute?.()
        return {version:1,id:call.id,digest:createHash('sha256').update(remoteToolCallJson(call)).digest('hex'),status:'completed',
          output:call.operation.operation==='read'?this.files.get(call.operation.path)??'':'written'}
      },
    }
    return {...handle,connectTools:async()=>{this.connections++;return channel}}
  }
}
const orchestrator=(provider:ToolProvider)=>new PostgresSandboxOrchestrator(database,{checkActive:async()=>{throw new Error('model capability not expected')}},provider,
  {providerKey:'tools-node',workerId:'tools-worker',toolAuthorization:authorization})
const openRun=(f:Fixture,manager:PostgresSandboxOrchestrator,signal?:AbortSignal)=>createPostgresToolRun({authorization,grant:f.grant,lease:f.claim.lease,signal,
  open:async()=>(await manager.acquireTools(spec(f))).channel})
async function successor(f:Fixture):Promise<Fixture> {
  const job=await jobs().enqueue({requestId:randomBytes(12).toString('hex'),target:{sessionId:f.session!.id},prompt:'next tools'})
  const claim=(await jobs().claim('tools-worker',60000))!,context=await store().inspect(claim.lease),now=Date.now()
  const payload:RunGrantV1={...f.payload,runId:job.id,attempt:claim.lease.attempt,issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+300000).toISOString(),
    toolExecution:{...f.payload.toolExecution!,scope:{...f.payload.toolExecution!.scope,runId:job.id,nodeEpoch:randomBytes(32).toString('hex')}}}
  const grant=await authorization.issue(aliceScope,claim.lease,payload);await jobs().start(claim.lease)
  return {...f,job,claim,context,payload,grant,ref:{jobId:job.id,attempt:claim.lease.attempt,toolGrantDigest:grant.payloadDigest}}
}

describe('PostgreSQL tool authorization and durable calls',()=> {
  it('issues an independent capability without model credentials and refuses unstarted work',async()=> {
    expect(()=>getDatabase()).toThrow()
    const f=await fixture({start:false}),capability=encodeRunGrantCapability(f.grant)
    await expect(authorization.checkActive(capability)).rejects.toMatchObject({statusCode:403})
    await jobs().start(f.claim.lease)
    expect((await authorization.checkActive(capability)).context.jobId).toBe(f.job.id)
    expect((await owner.query('SELECT * FROM public.execution_grants')).rowCount).toBe(0)
    const repeated=await Promise.all(Array.from({length:5},()=>authorization.issue(aliceScope,f.claim.lease,f.payload)))
    expect(repeated.every(g=>g.payloadDigest===f.grant.payloadDigest)).toBe(true)
    expect((await owner.query('SELECT count(*)::int AS n FROM public.execution_tool_grants')).rows[0].n).toBe(1)
    await expect(authorization.issue(aliceScope,f.claim.lease,{...f.payload,toolExecution:{...f.payload.toolExecution!,scope:{...f.payload.toolExecution!.scope,userId:bob.publicId}}})).rejects.toThrow()
    await expect(authorization.checkActive(encodeRunGrantCapability(signRunGrant({...f.payload,harness:'pi',toolExecution:undefined})))).rejects.toMatchObject({statusCode:401})
  })
  it('dispatches once, caches an exact result and refuses changed or repeated dispatches',async()=> {
    const f=await fixture(),value=call(f,{operation:'write',path:'hello.txt',content:'hello'}),receipt=await reserve(f,value)
    await expect(store().reserve(f.ref,value)).rejects.toMatchObject({statusCode:409})
    await expect(store().finish(receipt,completed(receipt))).rejects.toMatchObject({statusCode:409})
    await store().dispatch(f.ref,receipt);await expect(store().dispatch(f.ref,receipt)).rejects.toMatchObject({statusCode:409})
    expect(await store().finish(receipt,completed(receipt))).toEqual(completed(receipt))
    expect(await store().finish(receipt,completed(receipt))).toEqual(completed(receipt))
    expect(await store().reserve(f.ref,value)).toEqual({kind:'cached',result:completed(receipt)})
    await expect(store().reserve(f.ref,{...value,operation:{operation:'write',path:'changed.txt',content:'hello'}})).rejects.toMatchObject({statusCode:409})
    await expect(store().finish(receipt,{...completed(receipt),output:'different'})).rejects.toMatchObject({statusCode:409})
  })
  it('serializes concurrent calls and keeps unfinished calls non-replayable across store instances',async()=> {
    const f=await fixture(),values=Array.from({length:8},()=>call(f)),results=await Promise.allSettled(values.map(v=>store().reserve(f.ref,v)))
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1)
    const saved=(await owner.query('SELECT id,call FROM public.execution_tool_calls')).rows[0]
    await expect(new PostgresToolExecutionStore(database,aliceScope).reserve(f.ref,saved.call)).rejects.toMatchObject({statusCode:409})
  })
  it('binds exact scope and deadline and refuses wrong receipts without changing the call',async()=> {
    const f=await fixture(),value=call(f)
    await expect(store().reserve(f.ref,{...value,scope:{...value.scope,sessionId:'other'}})).rejects.toThrow()
    await expect(store().reserve(f.ref,{...value,deadlineAt:value.deadlineAt+1})).rejects.toThrow()
    const receipt=await reserve(f,value)
    await expect(store().dispatch(f.ref,{...receipt,token:'a'.repeat(64)})).rejects.toThrow()
    await expect(store().interrupt({...receipt,token:'a'.repeat(64)})).rejects.toThrow()
    expect((await owner.query('SELECT state FROM public.execution_tool_calls')).rows[0].state).toBe('queued')
  })
  it('denies writes, computer commands and unconsented project memory without dispatch',async()=> {
    const f=await fixture({readOnly:true})
    for(const op of [{operation:'write',path:'a',content:'x'},{operation:'command',command:'pwd',scope:'computer',timeoutMs:1000},
      {operation:'read',path:'AGENTS.md',purpose:'project_memory'}] as RemoteToolOperation[]) {
      expect(await store().reserve(f.ref,call(f,op))).toMatchObject({kind:'cached',result:{status:'denied'}})
    }
    expect((await owner.query('SELECT dispatched_at FROM public.execution_tool_calls')).rows.every(r=>r.dispatched_at===null)).toBe(true)
  })
  it.each(['read','write'] as const)('records interrupted dispatched %s calls and blocks uncertain mutations',async operation=> {
    const f=await fixture(),receipt=await reserve(f,call(f,operation==='read'?{operation,path:'a'}:{operation,path:'a',content:'x'}))
    await store().dispatch(f.ref,receipt)
    const result=await store().interrupt(receipt)
    expect(result.status).toBe(operation==='read'?'denied':'uncertain')
    expect((await owner.query('SELECT status FROM public.execution_tool_grants')).rows[0].status).toBe(operation==='read'?'issued':'review')
    if(operation==='write') await expect(reserve(f)).rejects.toThrow()
    // A late success is retained as evidence, but cannot erase the uncertainty.
    expect(await store().finish(receipt,completed(receipt))).toEqual(result)
    expect((await owner.query('SELECT provider_result FROM public.execution_tool_calls')).rows[0].provider_result).toEqual(completed(receipt))
  })
  it.each([false,true])('closes calls atomically with cancellation (dispatched: %s)',async dispatched=> {
    const f=await fixture(),receipt=await reserve(f,call(f,{operation:'write',path:'a',content:'x'}))
    if(dispatched) await store().dispatch(f.ref,receipt)
    await jobs().cancel(f.job.id)
    expect((await owner.query('SELECT result FROM public.execution_tool_calls')).rows[0].result.status).toBe(dispatched?'uncertain':'denied')
    expect((await owner.query('SELECT status FROM public.execution_tool_grants')).rows[0].status).toBe('revoked')
    if(dispatched) expect((await store().finish(receipt,completed(receipt))).status).toBe('uncertain')
    else await expect(store().finish(receipt,completed(receipt))).rejects.toThrow()
    await expect(store().dispatch(f.ref,receipt)).rejects.toThrow()
  })
  it('recovers only stale calls with a function-only maintenance role and never replays them',async()=> {
    const f=await fixture(),receipt=await reserve(f)
    expect(await maintenance.recoverToolCalls()).toBe(0)
    await owner.query("UPDATE public.execution_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[f.job.id])
    expect(await maintenance.recoverToolCalls(1)).toBe(1);expect(await maintenance.recoverToolCalls(1)).toBe(0)
    expect((await owner.query('SELECT result FROM public.execution_tool_calls')).rows[0].result.status).toBe('denied')
    await expect(store().dispatch(f.ref,receipt)).rejects.toThrow()
    await expect(recovery.query('SELECT * FROM public.execution_tool_calls')).rejects.toMatchObject({code:'42501'})
    await expect(data.query('SELECT public.synbeat_recover_tool_calls(1)')).rejects.toMatchObject({code:'42501'})
  })
  it.each(['actor','owner','binding','configuration'])('revokes room tool use when %s access changes',async change=> {
    const f=await fixture({group:true}),receipt=await reserve(f)
    if(change==='actor') await owner.query("UPDATE public.memberships SET status='removed' WHERE organization_id='org-a' AND user_id=1")
    if(change==='owner') await owner.query("UPDATE public.users SET status='disabled' WHERE id=2")
    if(change==='binding') await rooms(bobScope).removeAgent(f.room!.id,f.agent.id,1)
    if(change==='configuration') await conversations(bobScope).updateAgent(f.agent.id,f.context.agent.version,{harnessConfig:{systemPrompt:'changed'}})
    await expect(store().dispatch(f.ref,receipt)).rejects.toThrow()
    await store().revoke(f.claim.lease)
    expect((await owner.query('SELECT result FROM public.execution_tool_calls')).rows[0].result.status).toBe('denied')
  })
  it('checks lease time again after waiting on an unchanged call row lock',async()=> {
    const f=await fixture(),receipt=await reserve(f),blocker=await owner.connect()
    await blocker.query('BEGIN');await blocker.query('SELECT 1 FROM public.execution_tool_calls WHERE id=$1 FOR UPDATE',[receipt.id])
    await owner.query("UPDATE public.execution_jobs SET lease_expires_at=clock_timestamp()+interval '150 milliseconds' WHERE id=$1",[f.job.id])
    const dispatching=store().dispatch(f.ref,receipt).then(()=>null,error=>error)
    try {await new Promise(r=>setTimeout(r,250));await blocker.query('COMMIT');expect(await dispatching).toMatchObject({statusCode:409})}
    finally {await blocker.query('ROLLBACK');blocker.release()}
    expect((await owner.query('SELECT state FROM public.execution_tool_calls')).rows[0].state).toBe('queued')
  })
  it('uses the existing sandbox tool protocol with durable dispatch and reuses it under a fresh SQL capability',async()=> {
    const f=await fixture(),provider=new ToolProvider(),manager=orchestrator(provider),first=await openRun(f,manager)
    try {
      const write=call(f,{operation:'write',path:'hello.txt',content:'saved'})
      expect((await first.execute(write)).status).toBe('completed')
      expect((await first.execute(write)).status).toBe('completed');expect(provider.calls).toHaveLength(1)
      await first.release();await jobs().complete(f.claim.lease)
      expect((await owner.query('SELECT purpose,state FROM public.execution_environments')).rows[0]).toEqual({purpose:'tools',state:'idle'})
      await expect(authorization.checkActive(encodeRunGrantCapability(f.grant))).rejects.toThrow()
      const next=await successor(f),second=await openRun(next,manager)
      expect(await second.execute(call(next))).toMatchObject({status:'completed',output:'saved'})
      expect(provider.launches).toHaveLength(1);expect(provider.connections).toBe(1);expect(provider.authorizations).toBe(1)
      await first.close();expect(provider.launches[0].state).toBe('running')
      await second.release();await jobs().complete(next.claim.lease)
      expect(provider.deauthorizations).toBe(2)
      expect((await owner.query('SELECT count(*)::int AS n FROM public.execution_environment_bindings')).rows[0].n).toBe(2)
    } finally {await first.close().catch(()=>undefined);await manager.close().catch(()=>undefined)}
  })
  it('does not open a provider for denied calls and stops a write whose response is lost without retrying',async()=> {
    const readonly=await fixture({readOnly:true}),provider=new ToolProvider(),manager=orchestrator(provider),denied=await openRun(readonly,manager)
    try {
      expect((await denied.execute(call(readonly,{operation:'write',path:'a',content:'x'}))).status).toBe('denied')
      expect(provider.launches).toHaveLength(0);await denied.close();await jobs().complete(readonly.claim.lease)
      const f=await fixture(),run=await openRun(f,manager);provider.mode='lost'
      const value=call(f,{operation:'write',path:'a',content:'changed'})
      expect((await run.execute(value)).status).toBe('uncertain')
      expect(provider.files.get('a')).toBe('changed');expect(provider.calls).toHaveLength(1)
      await expect(run.execute(value)).rejects.toThrow('ended')
      expect(provider.launches[0].state).toBe('destroyed')
      expect((await owner.query('SELECT status FROM public.execution_tool_grants WHERE job_id=$1',[f.job.id])).rows[0].status).toBe('review')
    } finally {await denied.close().catch(()=>undefined);await manager.close().catch(()=>undefined)}
  })
  it('stops in-flight tools on cancellation without waiting for an untrusted reply',async()=> {
    const f=await fixture(),provider=new ToolProvider(),manager=orchestrator(provider),abort=new AbortController(),run=await openRun(f,manager,abort.signal)
    provider.mode='waiting'
    const executing=run.execute(call(f,{operation:'write',path:'a',content:'x'}));void executing.catch(()=>{})
    try {
      await until(()=>provider.calls.length===1);await jobs().cancel(f.job.id);abort.abort()
      expect((await executing).status).toBe('uncertain');await run.close()
      expect(provider.launches[0].state).toBe('destroyed')
      expect((await owner.query('SELECT count(*)::int AS n FROM public.execution_workspace_fences WHERE released_at IS NULL')).rows[0].n).toBe(0)
    } finally {await run.close().catch(()=>undefined);await manager.close().catch(()=>undefined);await executing.catch(()=>undefined)}
  })
  it.each(['before-reserve','after-reserve'] as const)('confirms preparation cancellation during acquisition %s',async stage=> {
    const f=await fixture(),provider=new ToolProvider(),manager=orchestrator(provider),abort=new AbortController(),run=await openRun(f,manager,abort.signal)
    const original=PostgresEnvironmentStore.prototype.reserve
    const spy=vi.spyOn(PostgresEnvironmentStore.prototype,'reserve').mockImplementationOnce(async function(this:PostgresEnvironmentStore,...args) {
      if(stage==='before-reserve') {await jobs().cancel(f.job.id);abort.abort();return original.apply(this,args)}
      const result=await original.apply(this,args)
      await jobs().cancel(f.job.id);abort.abort();return result
    })
    try {
      expect((await run.execute(call(f,{operation:'write',path:'a',content:'x'}))).status).toBe('denied')
      await expect(run.close()).resolves.toBeUndefined()
      expect(provider.launches).toHaveLength(0)
      expect((await owner.query('SELECT count(*)::int AS n FROM public.execution_workspace_fences WHERE released_at IS NULL')).rows[0].n).toBe(0)
    } finally {spy.mockRestore();await run.close().catch(()=>undefined);await manager.close().catch(()=>undefined)}
  })
  it('withholds a late provider result after the room Agent owner loses access',async()=> {
    const f=await fixture({group:true}),provider=new ToolProvider(),manager=orchestrator(provider),run=await openRun(f,manager)
    provider.afterExecute=async()=>{await owner.query("UPDATE public.users SET status='disabled' WHERE id=2")}
    try {
      const result=await run.execute(call(f,{operation:'write',path:'a',content:'changed'}))
      expect(result.status).toBe('uncertain');expect(result).not.toHaveProperty('output')
      expect(provider.files.get('a')).toBe('changed');expect(provider.launches[0].state).toBe('destroyed')
    } finally {await run.close().catch(()=>undefined);await manager.close().catch(()=>undefined)}
  })
  it('returns an already committed result when acknowledgement fails without repeating provider IO',async()=> {
    const f=await fixture(),provider=new ToolProvider(),manager=orchestrator(provider),run=await openRun(f,manager)
    const original=PostgresToolExecutionStore.prototype.finish
    const spy=vi.spyOn(PostgresToolExecutionStore.prototype,'finish').mockImplementationOnce(async function(this:PostgresToolExecutionStore,...args) {
      await original.apply(this,args);throw new Error('acknowledgement lost')
    })
    try {
      expect(await run.execute(call(f,{operation:'write',path:'a',content:'x'}))).toMatchObject({status:'completed',output:'written'})
      expect(provider.calls).toHaveLength(1);expect(provider.launches[0].state).toBe('destroyed')
    } finally {spy.mockRestore();await run.close().catch(()=>undefined);await manager.close().catch(()=>undefined)}
  })
  it('does not open a late environment when cancellation happens during durable registration',async()=> {
    const f=await fixture(),provider=new ToolProvider(),manager=orchestrator(provider),abort=new AbortController();let opened=0
    const run=await createPostgresToolRun({authorization,grant:f.grant,lease:f.claim.lease,signal:abort.signal,
      open:async()=>{opened++;return(await manager.acquireTools(spec(f))).channel}})
    const original=PostgresToolExecutionStore.prototype.reserve
    const spy=vi.spyOn(PostgresToolExecutionStore.prototype,'reserve').mockImplementationOnce(async function(this:PostgresToolExecutionStore,...args) {
      const result=await original.apply(this,args);abort.abort();return result
    })
    try {
      expect((await run.execute(call(f,{operation:'write',path:'a',content:'x'}))).status).toBe('denied')
      expect(opened).toBe(0);expect(provider.launches).toHaveLength(0)
    } finally {spy.mockRestore();await run.close().catch(()=>undefined);await manager.close().catch(()=>undefined)}
  })
  it('never opens the provider when durable registration fails',async()=> {
    const f=await fixture(),provider=new ToolProvider(),manager=orchestrator(provider),run=await openRun(f,manager)
    await owner.query(`CREATE FUNCTION public.reject_tool_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'tool fixture failure'; END $$;
      CREATE TRIGGER reject_tool_fixture BEFORE INSERT ON public.execution_tool_calls FOR EACH ROW EXECUTE FUNCTION public.reject_tool_fixture()`)
    try {
      await expect(run.execute(call(f,{operation:'write',path:'a',content:'x'}))).rejects.toThrow('tool fixture failure')
      expect(provider.launches).toHaveLength(0);expect((await owner.query('SELECT * FROM public.execution_tool_calls')).rowCount).toBe(0)
    } finally {
      await owner.query('DROP TRIGGER reject_tool_fixture ON public.execution_tool_calls;DROP FUNCTION public.reject_tool_fixture()')
      await run.close().catch(()=>undefined);await manager.close().catch(()=>undefined)
    }
  })
  it('refuses to retain a tool environment with a registered unfinished call',async()=> {
    const f=await fixture(),provider=new ToolProvider(),manager=orchestrator(provider)
    try {
      const acquired=await manager.acquireTools(spec(f));await reserve(f)
      await expect(acquired.channel.release()).rejects.toThrow()
      expect(provider.launches[0].state).toBe('destroyed')
    } finally {await manager.close().catch(()=>undefined)}
  })
  it('isolates tool arguments and receipts by tenant and requester and forbids direct result updates',async()=> {
    const f=await fixture(),receipt=await reserve(f)
    for(const scope of [bobScope,otherScope]) {
      expect(await database.withScope(scope,async c=>(await c.query('SELECT * FROM public.execution_tool_calls')).rows)).toEqual([])
      await expect(store(scope).active(f.ref)).rejects.toThrow()
    }
    await expect(data.query("UPDATE public.execution_tool_calls SET result='{}'::jsonb")).rejects.toMatchObject({code:'42501'})
    await expect(store().revoke({...f.claim.lease,token:'a'.repeat(64)})).rejects.toThrow()
    await owner.query("UPDATE public.users SET status='disabled' WHERE id=1")
    expect((await store().interrupt(receipt)).status).toBe('denied')
  })
})
