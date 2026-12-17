import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { publishNodeArtifacts } from './nodeArtifactService.js'
import { createExecutionNodeRoutes } from '../routes/executionNodes.js'
import { roomSharedDir } from '../workspacePaths.js'
import { agents, HttpError, workspaceMembers, closeDatabase, getDatabase, getRawDatabase, initDatabase, memberships, runs, teamRoomMembers, teamRooms, users, workspaces, type AuthUserRow } from '@synbeat/core'
import { MAC_DESKTOP_NODE_CAPABILITIES,desktopNodeCapabilities,localModelBase,modelFamily } from '@synbeat/types'
import type { NodeRunEnvelope, RunGrantV1 } from '@synbeat/types'
import { issueRunGrant } from '../security/runGrant.js'
import { createNodeRuntimeHandle } from './nodeRuntimeHandle.js'
import { RoomExecutionAdmission } from './roomExecutionAdmission.js'
import { ExecutionNodeService, NODE_LEASE_MS, nodeSupportsHarness } from './executionNodeService.js'

const owner={id:1,username:'alice',__jwtPayload:{org_id:'org'},__membership:{organizationId:'org',role:'member'}} as unknown as AuthUserRow
const other={...owner,id:2,username:'bob'} as AuthUserRow
const device='desktop-11111111-1111-4111-8111-111111111111'
let time=Date.now(),service:ExecutionNodeService
beforeEach(()=>{
  closeDatabase();initDatabase(':memory:');time=Date.now();service=new ExecutionNodeService(()=>time)
  const db=getDatabase(),at=new Date(time).toISOString()
  db.insert(users).values([{id:1,publicId:'alice',username:'alice',passwordHash:'x',createdAt:at},{id:2,publicId:'bob',username:'bob',passwordHash:'x',createdAt:at}]).run()
  db.insert(memberships).values([{id:'m1',organizationId:'org',userId:1,role:'member',status:'active',createdAt:at},{id:'m2',organizationId:'org',userId:2,role:'member',status:'active',createdAt:at}]).run()
  db.insert(workspaces).values({id:'ws',organizationId:'org',slug:'ws',name:'Workspace',kind:'project',visibility:'organization',status:'active',createdBy:'alice',createdAt:at,updatedAt:at}).run()
  db.insert(agents).values({id:'agent',organizationId:'org',name:'Agent',harnessKind:'pi',createdBy:'alice'}).run()
  db.insert(teamRooms).values({id:'room',organizationId:'org',workspaceId:'ws',name:'Room',createdBy:'alice',createdByUserId:1,status:'active',createdAt:at,updatedAt:at}).run()
  db.insert(teamRoomMembers).values([{id:'r1',organizationId:'org',roomId:'room',subjectType:'user',subjectId:'1',role:'owner',status:'active',addedByUserId:1,addedBy:'alice',joinedAt:at,updatedAt:at},{id:'r2',organizationId:'org',roomId:'room',subjectType:'user',subjectId:'2',role:'member',status:'active',addedByUserId:1,addedBy:'alice',joinedAt:at,updatedAt:at},{id:'ra',organizationId:'org',roomId:'room',subjectType:'agent',subjectId:'agent',role:'member',status:'active',addedByUserId:1,addedBy:'alice',joinedAt:at,updatedAt:at}]).run()
})
afterEach(()=>closeDatabase())
function fixture(runId='run-1',harness:'pi'|'dsh'|'opencode'|'hermes'='pi',providerKind='deepseek'){
  getRawDatabase().prepare("UPDATE agents SET harness_kind=? WHERE id='agent'").run(harness)
  const registration=service.register(owner,device,'Fixture',harness==='pi'?undefined:desktopNodeCapabilities(['pi',harness]))
  const node=service.authenticate(owner,registration.nodeId,registration.epoch,registration.token)
  service.bind(owner,node,'room','agent',true)
  getDatabase().insert(runs).values({id:runId,organizationId:'org',sessionId:'session',workspaceId:'ws',state:'running'}).run()
  const payload:RunGrantV1={version:1,organizationId:'org',workspaceId:'ws',agentId:'agent',systemSessionId:'session',runId,attempt:1,harness,executionTarget:{kind:'desktop-node',nodeId:node.id,roomId:'room'},permissionMode:'workspace-write',workspace:{access:'write',mountPath:'/workspace'},skills:[],network:{mode:'model-only',allowedDomains:['model.synbeat.invalid']},secrets:[{alias:'run-grant',allowedHosts:['model.synbeat.invalid']},{alias:'model-provider:provider',allowedHosts:['127.0.0.1']}],limits:{cpu:1,memoryMb:512,diskMb:512,pids:64,timeoutSeconds:600},policyDecisionId:'test',issuedAt:new Date(time).toISOString(),expiresAt:new Date(time+600_000).toISOString()}
  const envelope:NodeRunEnvelope={version:1,nodeId:node.id,epoch:'',roomId:'room',requesterUserId:1,providerId:'provider',grant:issueRunGrant(payload),agent:{name:'Agent',llmProvider:providerKind,llmModel:'fixture',harnessConfig:{},modelGateway:{baseUrl:localModelBase(harness,providerKind),tokenAlias:'run-grant'}},submit:{type:'submit',query:'Group only',systemPrompt:'Group instructions',history:[]},contextFiles:[]}
  service.enqueue(envelope)
  return {node,registration,envelope}
}
function sibling(f:ReturnType<typeof fixture>,agentId:string,runId:string){
 const db=getDatabase(),at=new Date(time).toISOString()
 if(!db.select().from(agents).all().some(agent=>agent.id===agentId)){
  db.insert(agents).values({id:agentId,organizationId:'org',name:agentId,harnessKind:'pi',createdBy:'alice'}).run()
  db.insert(teamRoomMembers).values({id:`member-${agentId}`,organizationId:'org',roomId:'room',subjectType:'agent',subjectId:agentId,role:'member',status:'active',addedByUserId:1,addedBy:'alice',joinedAt:at,updatedAt:at}).run()
  service.bind(owner,f.node,'room',agentId,true)
 }
 db.insert(runs).values({id:runId,organizationId:'org',sessionId:runId,workspaceId:'ws',state:'running'}).run()
 const envelope={...f.envelope,grant:issueRunGrant({...f.envelope.grant.payload,agentId,runId,systemSessionId:runId})}
 service.enqueue(envelope);return envelope
}
describe('durable desktop dispatch',()=>{
  it('registers Windows Pi nodes and rejects mismatched platform capabilities',()=>{
    const capabilities=desktopNodeCapabilities(['pi'],'win32',false,false,false,true)
    const registration=service.register(owner,device,'Windows fixture',capabilities)
    const node=service.authenticate(owner,registration.nodeId,registration.epoch,registration.token)
    expect(nodeSupportsHarness(node,'pi')).toBe(true)
    expect(nodeSupportsHarness(node,'dsh')).toBe(false)
    expect(()=>service.register(owner,device,'Invalid Windows',{...capabilities,sandbox:'macos-seatbelt'})).toThrow('Unsupported device execution capabilities')
    expect(()=>service.register(owner,device,'Invalid engines',{...capabilities,harnesses:['pi','dsh']})).toThrow('Unsupported device execution capabilities')
  })
  it('keeps a Windows device online without granting execution before local consent',()=>{
    const registration=service.register(owner,device,'Windows pending',desktopNodeCapabilities(['pi'],'win32'))
    const node=service.authenticate(owner,registration.nodeId,registration.epoch,registration.token)
    expect(nodeSupportsHarness(node,'pi')).toBe(false)
    expect(()=>service.bind(owner,node,'room','agent',true)).toThrow()
  })
  it('projects only the claimed run shared folder, including published files, and stops after revocation',async()=>{
    const previous=process.env.SYNBEAT_WORKSPACE_DIR,root=realpathSync(mkdtempSync(join(tmpdir(),'ax-shared-input-')));process.env.SYNBEAT_WORKSPACE_DIR=root
    try{
      const {node,registration}=fixture();service.poll(node,{})
      const shared=roomSharedDir('ws');mkdirSync(join(shared,'published','old-run'),{recursive:true})
      writeFileSync(join(shared,'published','old-run','notes.md'),'published fixture')
      writeFileSync(join(root,'private.txt'),'private fixture')
      // Directory junctions exercise the same exclusion on Windows without Developer Mode.
      if(process.platform==='win32')symlinkSync(root,join(shared,'escape-directory'),'junction')
      else symlinkSync(join(root,'private.txt'),join(shared,'escape.txt'))
      const app=new Hono();app.onError((error,c)=>c.json({detail:error.message},error instanceof HttpError?error.statusCode as 403:500))
      app.use('*',async(c,next)=>{c.set('user',owner as any);await next()});app.route('/',createExecutionNodeRoutes({getLlmProvider:()=>undefined}))
      const headers={'x-synbeat-node-epoch':registration.epoch,'x-synbeat-node-token':registration.token}
      const response=await app.request(`/nodes/${node.id}/runs/run-1/shared-files`,{headers})
      expect(response.status).toBe(200)
      const result=await response.json() as {items:Array<{path:string;data:string}>;omitted:string[]}
      expect(result.items.map(file=>file.path)).toEqual(['published/old-run/notes.md'])
      expect(Buffer.from(result.items[0].data,'base64').toString()).toBe('published fixture')
      expect(result.omitted).toEqual([])
      expect((await app.request(`/nodes/${node.id}/runs/unowned/shared-files`,{headers})).status).toBe(409)
      service.bind(owner,node,'room','agent',false)
      expect((await app.request(`/nodes/${node.id}/runs/run-1/shared-files`,{headers})).status).toBe(409)
    }finally{if(previous===undefined)delete process.env.SYNBEAT_WORKSPACE_DIR;else process.env.SYNBEAT_WORKSPACE_DIR=previous;rmSync(root,{recursive:true,force:true})}
  })
  it('requires protocol v2 registration and per-run cursors, rejecting the removed single-run protocol',async()=>{
    const {node,registration}=fixture()
    const app=new Hono();app.onError((error,c)=>c.json({detail:error.message},error instanceof HttpError?error.statusCode as 422:500))
    app.use('*',async(c,next)=>{c.set('user',owner as any);await next()});app.route('/',createExecutionNodeRoutes({getLlmProvider:()=>undefined}))
    const headers={'Content-Type':'application/json','x-synbeat-node-epoch':registration.epoch,'x-synbeat-node-token':registration.token}
    expect((await app.request('/nodes/register',{method:'POST',headers,body:JSON.stringify({version:1,deviceId:device,capabilities:desktopNodeCapabilities(['pi'])})})).status).toBe(422)
    expect((await app.request(`/nodes/${node.id}/poll`,{method:'POST',headers,body:JSON.stringify({commandCursor:0})})).status).toBe(422)
    expect((await app.request(`/nodes/${node.id}/poll`,{method:'POST',headers,body:JSON.stringify({commandCursors:{'run-1':-1}})})).status).toBe(422)
    const response=await app.request(`/nodes/${node.id}/poll`,{method:'POST',headers,body:JSON.stringify({commandCursors:{}})})
    expect(response.status).toBe(200)
    const body=await response.json() as Record<string,unknown>
    expect(body).not.toHaveProperty('run');expect(body).not.toHaveProperty('commands')
    expect(body.runs).toMatchObject([{runId:'run-1'}])
    expect(registration.version).toBe(2)
  })

  it('claims different agents concurrently, fences the same agent, and isolates leases and command cursors',()=>{
    const f=fixture('run-1','pi','deepseek')
    // A second idle agent is ready even while the first has an enqueued run.
    sibling(f,'second','run-2');sibling(f,'third','run-3');sibling(f,'agent','run-later')
    const first=service.poll(f.node,{})
    expect(first.runs?.map(item=>item.runId)).toEqual(['run-1','run-2','run-3'])
    expect(service.delivery('run-later')?.state).toBe('queued')
    service.command('run-1',{type:'cancel',reason:'only-one'})
    service.command('run-2',{type:'cancel',reason:'only-two'})
    const next=service.poll(f.node,{'run-1':1,'run-2':0,'run-3':0})
    expect(next.runs?.every(item=>!item.run)).toBe(true)
    expect(next.runs?.find(item=>item.runId==='run-1')?.commands).toEqual([])
    expect(next.runs?.find(item=>item.runId==='run-2')?.commands).toHaveLength(1)
    service.cancel('run-1')
    service.append(f.node,'run-1',[{sequence:1,event:{type:'result',result:{error:'cancelled'},runtimeSession:{type:'pi',id:'session'}}},{sequence:2,event:{type:'status',state:'completed'}}])
    const continued=service.poll(f.node,{'run-2':1,'run-3':0})
    expect(continued.runs?.map(item=>item.runId)).toEqual(['run-2','run-3','run-later'])
    expect(service.delivery('run-2')?.state).toBe('claimed')
    getRawDatabase().prepare('UPDATE desktop_execution_runs SET lease_until=? WHERE run_id=?').run(new Date(time-1).toISOString(),'run-3')
    expect(service.poll(f.node,{'run-2':1,'run-3':0,'run-later':0}).runs?.map(item=>item.runId)).toEqual(['run-2','run-later'])
    expect(service.delivery('run-3')?.state).toBe('interrupted')
    expect(service.delivery('run-2')?.state).toBe('claimed')
  })
  it('does not claim a desktop Run until a global execution slot is available',()=>{
    const {node}=fixture(),admission=new RoomExecutionAdmission(()=>time)
    for(let i=0;i<4;i++)expect(admission.reserveJob(`cloud-${i}`,undefined,'cloud-runner')).toBe('reserved')
    expect(service.poll(node,{}).runs[0]?.run).toBeUndefined()
    expect(service.delivery('run-1')).toMatchObject({state:'queued',epoch:null})
    admission.releaseJob('cloud-0')
    expect(service.poll(node,{}).runs[0]?.run?.grant.payload.runId).toBe('run-1')
    expect(admission.reserveJob('extra',undefined,'runner')).toBe('capacity')
    service.append(node,'run-1',[{sequence:1,event:{type:'result',runtimeSession:{type:'pi',id:'session'},result:{outputText:'done'}}},{sequence:2,event:{type:'status',state:'completed'}}])
    expect(admission.reserveJob('extra',undefined,'runner')).toBe('reserved')
  })

  it('requires renewed local consent after the group selects a different workspace',()=>{
    const {node}=fixture(),db=getRawDatabase()
    db.prepare("INSERT INTO conversation_workspace_selections(id,organization_id,workspace_id,updated_at) VALUES ('room:room','org','ws-new','2026-01-01')").run()
    expect(service.availability('org','room','agent',1)).toMatchObject({state:'unavailable',reason:'workspace_changed'})
    service.bind(owner,node,'room','agent',true)
    expect(db.prepare("SELECT workspace_id FROM desktop_binding_workspaces WHERE room_id='room'").get()).toEqual({workspace_id:'ws-new'})
    expect(service.availability('org','room','agent',1,'ws')).toMatchObject({state:'unavailable',reason:'workspace_changed'})
    expect(service.availability('org','room','agent',1,'ws-new')).not.toMatchObject({reason:'workspace_changed'})
  })

  it('requires the declared engine capability before binding',()=>{
    const {node}=fixture()
    getRawDatabase().prepare("UPDATE agents SET harness_kind='dsh' WHERE id='agent'").run()
    expect(()=>service.bind(owner,node,'room','agent',true)).toThrow()
    const registration=service.register(owner,device,'DSH device',MAC_DESKTOP_NODE_CAPABILITIES)
    const upgraded=service.authenticate(owner,registration.nodeId,registration.epoch,registration.token)
    expect(service.bind(owner,upgraded,'room','agent',true).enabled).toBe(true)
    expect(()=>service.register(owner,device,'forged',{...MAC_DESKTOP_NODE_CAPABILITIES,harnesses:['pi','dsh','arbitrary']})).toThrow()
  })
  it.each(['opencode','hermes'])('binds %s only when the device advertises that engine',harness=>{
    const {node}=fixture()
    getRawDatabase().prepare('UPDATE agents SET harness_kind=? WHERE id=?').run(harness,'agent')
    expect(()=>service.bind(owner,node,'room','agent',true)).toThrow('不支持该引擎')
    const registration=service.register(owner,device,'All engines',desktopNodeCapabilities(['pi','dsh','opencode','hermes']))
    const upgraded=service.authenticate(owner,registration.nodeId,registration.epoch,registration.token)
    expect(service.bind(owner,upgraded,'room','agent',true).enabled).toBe(true)
  })
  it('requires both owner identity and instance-specific credentials',()=>{
    const {registration}=fixture()
    expect(()=>service.authenticate(other,registration.nodeId,registration.epoch,registration.token)).toThrow()
    expect(()=>service.authenticate(owner,registration.nodeId,'old',registration.token)).toThrow()
    expect(()=>service.authenticate(owner,registration.nodeId,registration.epoch,'wrong')).toThrow()
    expect(()=>service.bind(other,service.authenticate(owner,registration.nodeId,registration.epoch,registration.token),'room','agent',true)).toThrow()
  })
  it('binds only an owned Pi Agent currently in the selected group',()=>{
    const {node}=fixture()
    expect(()=>service.bind(owner,node,'missing','agent',true)).toThrow()
    getRawDatabase().prepare("UPDATE agents SET harness_kind='dsh' WHERE id='agent'").run()
    expect(()=>service.bind(owner,node,'room','agent',true)).toThrow('不支持该引擎')
  })
  it('keeps offline queued tasks on the chosen device and claims once with a fresh lease',()=>{
    const {node}=fixture();time+=NODE_LEASE_MS+100
    expect(service.live('run-1')?.state).toBe('queued')
    const first=service.poll(node,{}),second=service.poll(node,{})
    expect(first.runs[0]?.run?.grant.payload.runId).toBe('run-1');expect(second.runs).toEqual(first.runs)
    expect(service.delivery('run-1')).toMatchObject({state:'claimed',epoch:node.epoch})
  })
  it('replays identical dispatch and event deliveries without duplicate effects, rejects changed contents or gaps',()=>{
    const {node,envelope}=fixture();service.enqueue(envelope);service.poll(node,{})
    const ready={sequence:1,event:{type:'ready' as const,runId:'run-1',runtimeSession:{type:'pi',id:'session'},environmentReuse:true}}
    expect(service.append(node,'run-1',[ready])).toEqual({ack:1});expect(service.append(node,'run-1',[ready])).toEqual({ack:1})
    expect(service.append(node,'run-1',[{sequence:1,event:{environmentReuse:true,runtimeSession:{id:'session',type:'pi'},runId:'run-1',type:'ready'}}])).toEqual({ack:1})
    expect(service.events('run-1',0)).toHaveLength(1)
    expect(()=>service.append(node,'run-1',[{...ready,event:{...ready.event,runId:'other'}}])).toThrow('content changed')
    expect(()=>service.append(node,'run-1',[{...ready,sequence:3}])).toThrow('sequence')
    expect(()=>service.enqueue({...envelope,providerId:'other'})).toThrow('identity changed')
  })
  it('does not finish or revoke authorization before the cleanup barrier; rejects late new events',()=>{
    const {node}=fixture();service.poll(node,{})
    service.append(node,'run-1',[{sequence:1,event:{type:'result',runtimeSession:{type:'pi',id:'session'},result:{outputText:'done'}}}])
    expect(service.delivery('run-1')?.state).toBe('claimed')
    service.append(node,'run-1',[{sequence:2,event:{type:'status',state:'completed'}}])
    expect(service.delivery('run-1')?.state).toBe('completed')
    expect(getRawDatabase().prepare('SELECT status FROM run_grants WHERE run_id=?').get('run-1')).toMatchObject({status:'revoked'})
    expect(()=>service.append(node,'run-1',[{sequence:3,event:{type:'status',state:'running'}}])).toThrow()
    expect(service.append(node,'run-1',[{sequence:2,event:{type:'status',state:'completed'}}])).toEqual({ack:2})
  })
  it('fails a lost lease and fences results instead of replaying native work',()=>{
    const {node}=fixture();service.poll(node,{});time+=NODE_LEASE_MS+1
    expect(service.live('run-1')?.state).toBe('interrupted')
    expect(service.poll(node,{}).runs[0]?.run).toBeUndefined()
    expect(()=>service.append(node,'run-1',[{sequence:1,event:{type:'result',runtimeSession:{type:'pi',id:'session'},result:{outputText:'late'}}}])).toThrow()
  })
  it('rotates credentials on reconnect, interrupts a claimed Run, and never reassigns it',()=>{
    const {node,registration}=fixture();service.poll(node,{})
    const next=service.register(owner,device,'Reconnected')
    expect(next.nodeId).toBe(node.id);expect(next.epoch).not.toBe(registration.epoch)
    expect(()=>service.authenticate(owner,node.id,registration.epoch,registration.token)).toThrow()
    const nextNode=service.authenticate(owner,next.nodeId,next.epoch,next.token)
    expect(service.poll(nextNode,{}).runs[0]?.run).toBeUndefined();expect(service.delivery('run-1')?.state).toBe('interrupted')
  })
  it('cancels before claim without launching, and transports active cancellation before accepting completion',()=>{
    const first=fixture();service.cancel('run-1');expect(service.poll(first.node,{}).runs[0]?.run).toBeUndefined();expect(service.delivery('run-1')?.state).toBe('cancelled')
    const second=fixture('run-2');service.poll(second.node,{});service.cancel('run-2')
    expect(service.poll(second.node,{}).runs[0].commands.some(item=>item.command.type==='cancel')).toBe(true)
    service.append(second.node,'run-2',[{sequence:1,event:{type:'result',runtimeSession:{type:'pi',id:'session'},result:{error:'cancelled'}}},{sequence:2,event:{type:'status',state:'completed'}}])
    expect(service.delivery('run-2')?.state).toBe('cancelled')
  })
  it('blocks new work and model authority when the owner or Agent leaves the group, or login is revoked',()=>{
    const {node}=fixture();service.poll(node,{})
    getRawDatabase().prepare("UPDATE team_room_members SET status='removed' WHERE id='ra'").run()
    expect(service.live('run-1')?.state).toBe('interrupted')
    service.revoke(node)
    expect(()=>service.authenticate(owner,node.id,node.epoch,'anything')).toThrow()
  })
  it('does not re-deliver a Run reaped by Hub restart recovery',()=>{
    const {node}=fixture();getRawDatabase().prepare("UPDATE runs SET state='failed' WHERE id='run-1'").run()
    expect(service.poll(node,{}).runs[0]?.run).toBeUndefined();expect(service.delivery('run-1')?.state).toBe('interrupted')
  })
  it('drains every persisted event before publishing completion, including more than one polling batch',async()=>{
    const {node,envelope}=fixture(),approvals={cancelAllPending:async()=>{},createRequest:async()=>{throw new Error('Unexpected approval')},waitForDecision:async()=>{throw new Error('Unexpected approval')}} as any
    const handle=createNodeRuntimeHandle({envelope,service,approvals});service.poll(node,{})
    const items=Array.from({length:151},(_,index)=>({sequence:index+1,event:{type:'agent_event' as const,event:{type:'text_delta' as const,runId:'run-1',source:'pi',delta:String(index)+',',partial:''}}}))
    service.append(node,'run-1',items.slice(0,100));service.append(node,'run-1',items.slice(100))
    service.append(node,'run-1',[{sequence:152,event:{type:'result',runtimeSession:{type:'pi',id:'session'},result:{outputText:'done'}}},{sequence:153,event:{type:'status',state:'completed'}}])
    const observed=[];for await(const event of handle.events)if(event.type==='text_delta')observed.push(event.delta)
    expect(observed).toHaveLength(151);await expect(handle.result).resolves.toMatchObject({outputText:'done'})
  })
  it('emits a cancellation terminal event only after the claimed device confirms its completion barrier',async()=>{
    const {node,envelope}=fixture(),approvals={cancelAllPending:async()=>{}} as any
    const handle=createNodeRuntimeHandle({envelope,service,approvals});service.poll(node,{})
    let finished=false
    const cancelled=handle.cancel().then(()=>{finished=true})
    await new Promise(resolve=>setTimeout(resolve,20));expect(finished).toBe(false)
    service.append(node,'run-1',[{sequence:1,event:{type:'result',runtimeSession:{type:'pi',id:'session'},result:{error:'cancelled'}}},{sequence:2,event:{type:'status',state:'completed'}}])
    await cancelled
    const events=[];for await(const event of handle.events)events.push(event)
    expect(events.filter(event=>event.type==='run.cancelled')).toHaveLength(1)
    expect(service.delivery('run-1')?.state).toBe('cancelled')
  })
  it('cancels queued work without waiting for a device or human approval',async()=>{
    const {envelope}=fixture(),approvals={cancelAllPending:async()=>{}} as any
    const handle=createNodeRuntimeHandle({envelope,service,approvals});await handle.cancel()
    await expect(handle.result).resolves.toMatchObject({error:'cancelled'})
    const events=[];for await(const event of handle.events)events.push(event)
    expect(events.filter(event=>event.type==='run.cancelled')).toHaveLength(1)
  })
  it('rejects a different node or room in the signed execution target',()=>{
    const {envelope}=fixture()
    expect(()=>service.enqueue({...envelope,roomId:'another-room'})).toThrow('target mismatch')
    expect(()=>service.enqueue({...envelope,nodeId:'another-node'})).toThrow('target mismatch')
  })

  it('publishes only selected, verified files; the same publication is idempotent and cannot overwrite an existing version',async()=>{
    const previous=process.env.SYNBEAT_WORKSPACE_DIR,root=realpathSync(mkdtempSync(join(tmpdir(),'ax-publication-')));process.env.SYNBEAT_WORKSPACE_DIR=root
    try{
      const {node}=fixture();service.poll(node,{})
      getRawDatabase().prepare("UPDATE workspaces SET visibility='members' WHERE id='ws'").run()
      getDatabase().insert(workspaceMembers).values({id:'writer',organizationId:'org',workspaceId:'ws',userId:1,role:'owner',status:'active',createdBy:'alice',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()}).run()
      service.append(node,'run-1',[{sequence:1,event:{type:'result',runtimeSession:{type:'pi',id:'session'},result:{outputText:'done'}}},{sequence:2,event:{type:'status',state:'completed'}}])
      const bytes=Buffer.from('selected output'),file={path:'report.md',sha256:createHash('sha256').update(bytes).digest('hex'),size:bytes.length,data:bytes.toString('base64')}
      expect((await publishNodeArtifacts(owner,node,'run-1',[file])).published).toBe(1)
      expect((await publishNodeArtifacts(owner,node,'run-1',[file])).published).toBe(0)
      expect(readFileSync(join(roomSharedDir('ws'),'Agent/report.md'),'utf8')).toBe('selected output')
      await expect(publishNodeArtifacts(owner,node,'run-1',[{...file,path:'../private.txt'}])).rejects.toThrow('路径')
      await expect(publishNodeArtifacts(owner,node,'run-1',[{...file,sha256:'0'.repeat(64)}])).rejects.toThrow('校验')
      const changed=Buffer.from('changed'),version={...file,sha256:createHash('sha256').update(changed).digest('hex'),size:changed.length,data:changed.toString('base64')}
      await expect(publishNodeArtifacts(owner,node,'run-1',[version])).rejects.toThrow('不可覆盖')
      await expect(publishNodeArtifacts(other,node,'run-1',[file])).rejects.toThrow('拥有者')
      expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM desktop_execution_artifacts').get()).toMatchObject({n:1})
      expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM team_room_messages').get()).toMatchObject({n:1})
    }finally{if(previous===undefined)delete process.env.SYNBEAT_WORKSPACE_DIR;else process.env.SYNBEAT_WORKSPACE_DIR=previous;rmSync(root,{recursive:true,force:true})}
  })

  it('reuses one agent folder across runs, numbers changed filenames, and restores original source paths', async () => {
    const previous=process.env.SYNBEAT_WORKSPACE_DIR,root=realpathSync(mkdtempSync(join(tmpdir(),'ax-agent-share-')));process.env.SYNBEAT_WORKSPACE_DIR=root
    try {
      const f=fixture(),node=f.node
      getRawDatabase().prepare("UPDATE workspaces SET visibility='members' WHERE id='ws'").run()
      getDatabase().insert(workspaceMembers).values({id:'writer',organizationId:'org',workspaceId:'ws',userId:1,role:'owner',status:'active',createdBy:'alice',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()}).run()
      const complete=(id:string)=>{service.poll(node,{});service.append(node,id,[{sequence:1,event:{type:'result',runtimeSession:{type:'pi',id:'session'},result:{outputText:'done'}}},{sequence:2,event:{type:'status',state:'completed'}}])}
      const file=(content:string)=>{const bytes=Buffer.from(content);return {path:'notes/report.md',sha256:createHash('sha256').update(bytes).digest('hex'),size:bytes.length,data:bytes.toString('base64')}}
      complete('run-1')
      expect((await publishNodeArtifacts(owner,node,'run-1',[file('first')])).items[0].path).toBe('shared/Agent/notes/report.md')
      sibling(f,'agent','run-2');complete('run-2')
      expect((await publishNodeArtifacts(owner,node,'run-2',[file('second')])).items[0].path).toBe('shared/Agent/notes/report (2).md')
      expect((await publishNodeArtifacts(owner,node,'run-2',[file('second')])).published).toBe(0)
      expect(readFileSync(join(roomSharedDir('ws'),'Agent/notes/report.md'),'utf8')).toBe('first')
      const app=new Hono();app.use('*',async(c,next)=>{c.set('user',owner);await next()});app.route('/',createExecutionNodeRoutes({getLlmProvider:()=>null}))
      const response=await app.request(`/nodes/${node.id}/runs/run-2/artifacts`,{headers:{'x-synbeat-node-epoch':f.registration.epoch,'x-synbeat-node-token':f.registration.token}})
      expect(await response.json()).toEqual({items:[{path:'notes/report.md',sha256:file('second').sha256,size:6}]})
      sibling(f,'another','run-3');getRawDatabase().prepare("UPDATE agents SET name='Agent' WHERE id='another'").run();complete('run-3')
      expect((await publishNodeArtifacts(owner,node,'run-3',[file('third')])).items[0].path).toBe('shared/Agent (2)/notes/report.md')
    } finally {if(previous===undefined)delete process.env.SYNBEAT_WORKSPACE_DIR;else process.env.SYNBEAT_WORKSPACE_DIR=previous;rmSync(root,{recursive:true,force:true})}
  })

  it('refuses a linked publication directory without writing through it',async()=>{
    const previous=process.env.SYNBEAT_WORKSPACE_DIR,root=realpathSync(mkdtempSync(join(tmpdir(),'ax-publication-link-')));process.env.SYNBEAT_WORKSPACE_DIR=root
    try{
      const {node}=fixture();service.poll(node,{})
      getRawDatabase().prepare("UPDATE workspaces SET visibility='members' WHERE id='ws'").run()
      getDatabase().insert(workspaceMembers).values({id:'writer',organizationId:'org',workspaceId:'ws',userId:1,role:'owner',status:'active',createdBy:'alice',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()}).run()
      service.append(node,'run-1',[{sequence:1,event:{type:'result',runtimeSession:{type:'pi',id:'session'},result:{outputText:'done'}}},{sequence:2,event:{type:'status',state:'completed'}}])
      const outside=join(root,'keep.txt');writeFileSync(outside,'preserved');symlinkSync(root,join(roomSharedDir('ws'),'Agent'),process.platform==='win32'?'junction':'dir')
      const bytes=Buffer.from('blocked');await expect(publishNodeArtifacts(owner,node,'run-1',[{path:'report.md',sha256:createHash('sha256').update(bytes).digest('hex'),size:bytes.length,data:bytes.toString('base64')}])).rejects.toThrow('目录')
      expect(readFileSync(outside,'utf8')).toBe('preserved')
    }finally{if(previous===undefined)delete process.env.SYNBEAT_WORKSPACE_DIR;else process.env.SYNBEAT_WORKSPACE_DIR=previous;rmSync(root,{recursive:true,force:true})}
  })

  it('authorizes only Messages for a DSH Run and rejects provider protocol changes',async()=>{
    const {node,registration}=fixture('run-dsh','dsh');service.poll(node,{})
    const provider={id:'provider',organizationId:'org',visibility:'organization',createdBy:'alice',enabled:true,kind:'deepseek',baseUrl:'http://127.0.0.1/v1',apiKey:'fixture'}
    const transport=vi.fn(async(_url:any,_init?:RequestInit)=>new Response('data: fixture',{headers:{'Content-Type':'text/event-stream'}}))
    const app=new Hono();app.onError((error,c)=>c.json({detail:error.message},error instanceof HttpError?error.statusCode as 403:500))
    app.use('*',async(c,next)=>{c.set('user',owner as any);await next()});app.route('/',createExecutionNodeRoutes({getLlmProvider:()=>provider},transport))
    const call=(family:string)=>app.request(`/nodes/${node.id}/runs/run-dsh/model/${family}`,{method:'POST',headers:{'Content-Type':'application/json','anthropic-version':'2023-06-01','anthropic-beta':'mid-conversation-tool-changes-2026-07-01',Cookie:'private','x-synbeat-node-epoch':registration.epoch,'x-synbeat-node-token':registration.token},body:JSON.stringify({model:'fixture',messages:[]})})
    expect((await call('chat')).status).toBe(422)
    expect((await call('responses')).status).toBe(422)
    const response=await call('messages');expect(response.status).toBe(200);await response.text()
    expect(transport).toHaveBeenCalledOnce()
    const forwarded=new Headers(transport.mock.calls[0][1]?.headers)
    expect(forwarded.get('anthropic-version')).toBe('2023-06-01')
    expect(forwarded.get('anthropic-beta')).toBe('mid-conversation-tool-changes-2026-07-01')
    expect(forwarded.get('cookie')).toBeNull()
    provider.kind='openai';expect((await call('messages')).status).toBe(403)
  })
  it.each((['pi','dsh','opencode','hermes'] as const).flatMap(harness=>['openai','anthropic'].map(kind=>({harness,kind}))))('brokers $kind with $harness from the shared configuration',async({harness,kind})=>{
    const {node,registration}=fixture('matrix',harness,kind);service.poll(node,{})
    const provider={id:'provider',organizationId:'org',visibility:'organization',createdBy:'alice',enabled:true,kind,baseUrl:'http://127.0.0.1/v1',apiKey:'fixture'}
    const transport=vi.fn(async()=>new Response('ok'))
    const app=new Hono();app.onError((error,c)=>c.json({detail:error.message},error instanceof HttpError?error.statusCode as 403:500))
    app.use('*',async(c,next)=>{c.set('user',owner as any);await next()});app.route('/',createExecutionNodeRoutes({getLlmProvider:()=>provider},transport))
    const call=(family:string)=>app.request(`/nodes/${node.id}/runs/matrix/model/${family}`,{method:'POST',headers:{'Content-Type':'application/json','x-synbeat-node-epoch':registration.epoch,'x-synbeat-node-token':registration.token},body:JSON.stringify({model:'fixture',messages:[]})})
    const family=modelFamily(harness,kind),response=await call(family)
    expect(response.status).toBe(200);await response.text()
    expect((await call(family==='messages'?'chat':'messages')).status).toBe(422)
    expect(transport).toHaveBeenCalledOnce()
  })

  it('brokers only the claimed Run model and original provider host, and revokes an open upstream on cancellation',async()=>{
    const {node,registration}=fixture();service.poll(node,{})
    const provider={id:'provider',userId:1,kind:'deepseek',enabled:true,apiKey:'synthetic-only',baseUrl:'http://127.0.0.1/v1',models:['fixture']}
    const transport=vi.fn(async(_url:any,_init?:RequestInit)=>new Response('data: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}}))
    const app=new Hono();app.onError((error,c)=>c.json({detail:error.message},error instanceof HttpError?error.statusCode as 403:500))
    app.use('*',async(c,next)=>{c.set('user',owner as any);await next()});app.route('/',createExecutionNodeRoutes({getLlmProvider:()=>provider},transport))
    const call=(model='fixture',family='chat')=>app.request(`/nodes/${node.id}/runs/run-1/model/${family}`,{method:'POST',headers:{'Content-Type':'application/json','x-synbeat-node-epoch':registration.epoch,'x-synbeat-node-token':registration.token},body:JSON.stringify({model,messages:[]})})
    const response=await call();expect(response.status).toBe(200);expect(response.headers.get('x-accel-buffering')).toBe('no');await response.text()
    expect((await call('other-model')).status).toBe(403);expect((await call('fixture','messages')).status).toBe(422)
    provider.baseUrl='http://localhost/v1';expect((await call()).status).toBe(403);provider.baseUrl='http://127.0.0.1/v1'
    let aborted=false
    transport.mockImplementationOnce(async(_url:any,init?:RequestInit)=>new Promise<Response>((_resolve,reject)=>init!.signal!.addEventListener('abort',()=>{aborted=true;reject(new Error('cancelled'))},{once:true})))
    const pending=call();await vi.waitFor(()=>expect(transport).toHaveBeenCalledTimes(2));service.cancel('run-1')
    await(await pending).text();expect(aborted).toBe(true)
    expect((await call()).status).toBeGreaterThanOrEqual(400)
  })

})
