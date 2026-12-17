import { hubSessionFixture } from './hubSessionFixture.js'
import '../../api/src/context.js'
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest'
import { PassThrough,Writable } from 'node:stream'
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { initDatabase,closeDatabase,getDatabase,getRawDatabase,organizations,users,memberships,workspaces,workspaceMembers,agents,HttpError,type AuthUserRow } from '../../core/dist/index.js'
import { PrivateExecutionControlService } from '../../api/src/services/privateExecutionControlService.js'
import { RemoteToolQueueService } from '../../api/src/services/remoteToolQueueService.js'
import { SharedConversationService } from '../../api/src/services/sharedConversationService.js'
import { AgentMemoryService } from '../../api/src/services/agentMemoryService.js'
import { CloudLoopTaskService } from '../../api/src/services/cloudLoopTaskService.js'
import { CloudSandboxService } from '../../api/src/services/cloudSandboxService.js'
import { DesktopGroupNode } from './groupNode.js'
import { createExecutionNodeRoutes } from '../../api/src/routes/executionNodes.js'
import { createPrivateExecutionControlRoutes } from '../../api/src/routes/privateExecutionControl.js'
import type { ExecutionNode } from '../../api/src/services/executionNodeService.js'
import { desktopNodeCapabilities, type ExecutorCommand,type ExecutorEvent } from '@synbeat/types'
import { DesktopPrivateData } from './privateData.js'
import { PrivateStore } from './privateStore.js'
import { privateAgentProfile } from './privateAgents.js'
import type { LocalExecutionFactory,LocalExecutionInput } from './nativeExecution.js'


// These group-only endpoints must not be touched by private task transport.
vi.mock('../../api/src/routes/desktopModel.js',()=>({createDesktopModelRoutes:()=>{throw new Error('Unexpected group model gateway')}}))
vi.mock('../../api/src/services/nodeArtifactService.js',()=>({publishNodeArtifacts:()=>{throw new Error('Unexpected group artifact publication')}}))

// This suite exercises task transport, consent and execution lifecycle, not OS DACL certification.
// Only its generated temporary roots bypass the external Windows ACL helper.
const storageFixtures=vi.hoisted(()=>({roots:[] as string[]}))
vi.mock('@synbeat/local-workspace',async importOriginal=>{
  const actual=await importOriginal<typeof import('@synbeat/local-workspace')>()
  const fs=await import('node:fs'),path=await import('node:path')
  const temporary=(target:string)=>storageFixtures.roots.some(root=>target===root||target.startsWith(root+path.sep))
  return {...actual,ensurePrivateDirectory:(target:string)=>{if(temporary(target))fs.mkdirSync(target,{recursive:true,mode:0o700});else actual.ensurePrivateDirectory(target)},assertPrivateStorage:(target:string)=>{if(!temporary(target))actual.assertPrivateStorage(target)}}
})

const groups:DesktopGroupNode[]=[]
const roots:string[]=[],devices:DesktopPrivateData[]=[],pollers:ReturnType<typeof setInterval>[]=[]
const deviceId='desktop-11111111-1111-1111-1111-111111111111'
beforeEach(()=>{closeDatabase();initDatabase(':memory:')})
afterEach(async()=>{for(const timer of pollers.splice(0))clearInterval(timer);for(const group of groups.splice(0))await group.close();for(const d of devices.splice(0))await d.close();closeDatabase();for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});storageFixtures.roots=[]})
async function fixture(mode:'complete'|'approval'|'running'='complete',localConsent=true,wire=false,cloudReady=false){
  const db=getDatabase(),raw=getRawDatabase(),now=new Date().toISOString()
  db.insert(organizations).values({id:'org',slug:'org',name:'Org',createdAt:now}).run()
  db.insert(users).values({publicId:'alice',username:'alice',email:'alice@example.test',passwordHash:'x',role:'user',status:'active',createdAt:now}).run()
  const user=db.select().from(users).where(eq(users.publicId,'alice')).get()! as AuthUserRow
  Object.assign(user,{__jwtPayload:{org_id:'org'}})
  db.insert(memberships).values({id:'member',organizationId:'org',userId:user.id,role:'member',status:'active',createdAt:now}).run()
  db.insert(workspaces).values({id:'workspace',organizationId:'org',slug:'workspace',name:'Project',status:'active',createdBy:'alice',createdAt:now,updatedAt:now}).run()
  db.insert(workspaceMembers).values({id:'owner',organizationId:'org',workspaceId:'workspace',userId:user.id,role:'owner',status:'active',createdBy:'alice',createdAt:now,updatedAt:now}).run()
  db.insert(agents).values({id:'agent',organizationId:'org',name:'Assistant',createdBy:'alice',harnessKind:'dsh',harnessConfigJson:'{}',capabilitiesJson:'[]',createdAt:now}).run()
  raw.prepare("INSERT INTO desktop_execution_nodes(id,organization_id,user_id,device_id,epoch,token_hash,name,heartbeat_at) VALUES ('node','org',?,?,'epoch','hash','Windows',?)").run(user.id,deviceId,now)
  raw.prepare('UPDATE desktop_execution_nodes SET capabilities_json=?').run(JSON.stringify(desktopNodeCapabilities(['pi','dsh'],'darwin',true)))
  let node=raw.prepare("SELECT * FROM desktop_execution_nodes WHERE id='node'").get() as ExecutionNode
  const control=new PrivateExecutionControlService(),history=new SharedConversationService()
  const sandboxes=new CloudSandboxService({enabled:cloudReady,env:{}})
  const memoryTraffic:Array<{method:string;body?:unknown}>=[];let loseMemoryAck=false
  const read=async(path:string)=>{
    if(path.endsWith('/execution')){const sid=decodeURIComponent(path.split('/').at(-2)!);return Response.json(new CloudLoopTaskService(undefined,sandboxes).view(user,'agent',sid))}
    if(path.endsWith('/sessions'))return Response.json({items:raw.prepare('SELECT * FROM sessions').all().map((r:any)=>({id:r.id,agent_id:r.agent_id,title:r.title,scope:'private',workspace_id:r.workspace_id,execution_kind:'hub-device',execution_device_id:deviceId,created_at:r.created_at,closed_at:null}))})
    if(path.endsWith('/runs'))return Response.json({items:raw.prepare('SELECT r.*,r.id AS run_id,t.ordinal AS history_order FROM runs r LEFT JOIN shared_conversation_turns t ON t.run_id=r.id ORDER BY t.ordinal').all()})
    if(path.endsWith('/messages'))return Response.json({items:raw.prepare('SELECT m.* FROM messages m JOIN runs r ON r.id=m.run_id ORDER BY m.id').all()})
    return Response.json({items:[]})
  }
  const starts:LocalExecutionInput[]=[],commands:ExecutorCommand[]=[]
  let stopCount=0
  let sendEvent:((event:ExecutorEvent)=>void)|undefined
  const factory:LocalExecutionFactory=async input=>{
    starts.push(input)
    const stdout=new PassThrough(),stderr=new PassThrough()
    let ended=false,resolve!:(v:{exitCode:number;signal:null})=>void
    const wait=new Promise<{exitCode:number;signal:null}>(r=>{resolve=r})
    const emit=(event:ExecutorEvent)=>stdout.write(JSON.stringify(event)+'\n')
    sendEvent=emit
    const exit=()=>{if(ended)return;ended=true;stdout.end();stderr.end();resolve({exitCode:0,signal:null})}
    const finish=()=>{
      emit({type:'agent_event',event:{type:'text_delta',source:'pi',runId:input.runId,delta:'项目处理完成',partial:'项目处理完成'}})
      emit({type:'result',result:{outputText:'项目处理完成'},runtimeSession:{type:'pi',id:input.sessionId}})
    }
    const stdin=new Writable({write(chunk,_encoding,done){
      const command=JSON.parse(chunk.toString()) as ExecutorCommand;commands.push(command)
      if(command.type==='initialize')queueMicrotask(()=>emit({type:'ready',runId:input.runId,runtimeSession:{type:'pi',id:input.sessionId}}))
      if(command.type==='submit')queueMicrotask(()=>{
        emit({type:'agent_event',event:{type:'text_delta',source:'pi',runId:input.runId,delta:'正在读取资料。',partial:'正在读取资料。'}})
        if(mode==='complete')finish()
        if(mode==='approval')emit({type:'approval_request',request:{id:'approval-a',sessionId:input.sessionId,toolName:'bash',toolInput:{command:'echo fixture'},severity:'high',summary:'需要执行命令',createdAt:Date.now(),timeoutMs:300000,actionDigest:'exact-action'}})
      })
      if(command.type==='approval_decision')queueMicrotask(finish)
      if(command.type==='shutdown')queueMicrotask(exit)
      done()
    }})
    return {process:{stdin,stdout,stderr,wait,stop:async()=>{stopCount++;exit()}},initialize:{type:'initialize',grant:{payload:{runId:input.runId,expiresAt:new Date(Date.now()+600000).toISOString()},payloadDigest:'fixture',signature:'fixture'} as any,agent:{name:'Fixture',llmProvider:'fixture',llmModel:'fixture',harnessConfig:{}}},cleanup:async()=>exit()}
  }
  const root=mkdtempSync(join(tmpdir(),'ax-private-control-'));roots.push(root);storageFixtures.roots.push(root)
  const data=new DesktopPrivateData({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId,user:{user_id:'alice',username:'alice',organization_id:'org',role:'user',membership_role:'member',email:''},sharedConversations:true,privateExecutionControl:true,execution:factory,readHub:read,writeHub:async(path,input)=>{
    if(path.endsWith('/execution/sandbox')){try{const sid=decodeURIComponent(path.split('/').at(-3)!);sandboxes.bind(user,'agent',sid,input.body);return Response.json(new CloudLoopTaskService(undefined,sandboxes).view(user,'agent',sid))}catch(e){if(e instanceof HttpError)return Response.json({detail:e.message},{status:e.statusCode});throw e}}
    return Response.json(history.upload(user,'org',{id:'agent',createdBy:'alice',harnessKind:'dsh'},'workspace',input.body))
  }})
  devices.push(data)
  data.store.saveProfile({...privateAgentProfile({name:'Assistant',harness_kind:'dsh',harness_config:{systemPrompt:'本机私人配置'}},'alice'),id:'agent'})
  data.store.markSharedAgent('agent')
  const session=hubSessionFixture(data.store,'agent')

  raw.prepare("INSERT INTO sessions(id,organization_id,agent_id,user_id,workspace_id,scope,runtime_session_json,created_at) VALUES (?,'org','agent',?,'workspace','private',?,?)").run(session.id,user.id,JSON.stringify({type:'dsh',id:session.id,metadata:{execution_location:'hub-device'}}),now)
  raw.prepare("INSERT INTO shared_conversation_sessions VALUES (?,'org',?,'agent',?,NULL)").run(session.id,user.id,deviceId)
  data.store.importHubConversation('agent',{...session,workspace_id:'workspace',execution_kind:'hub-device'})
  data.store.conversationSynced(session.id)
  const peer=data.privateTasks!
  const wireRequests:string[]=[]
  if(wire){
    const nodeApp=new Hono<{Variables:{user:AuthUserRow}}>()
    nodeApp.onError((error,c)=>c.json({detail:error.message},error instanceof HttpError?error.statusCode as 403:500))
    nodeApp.use('*',async(c,next)=>{c.set('user',user);await next()})
    nodeApp.route('/api/hub/runtime',createExecutionNodeRoutes({} as any))
    const group=new DesktopGroupNode({stateRoot:join(root,'group-state'),filesRoot:join(root,'group-files'),deviceId,user:{user_id:'alice',username:'alice',organization_id:'org',role:'user',membership_role:'member',email:''},privateTasks:peer,harnesses:['pi','dsh'],request:async(path,init)=>{wireRequests.push(path);return nodeApp.request('http://fixture.invalid'+path,init)},factory:()=>factory})
    groups.push(group)
    // This DSH transport fixture represents a Mac App, independently of the test host.
    const hostPlatform=process.platform
    try{Object.defineProperty(process,'platform',{value:'darwin'});await group.start()}
    finally{Object.defineProperty(process,'platform',{value:hostPlatform})}
    node=raw.prepare("SELECT * FROM desktop_execution_nodes WHERE id='node'").get() as ExecutionNode
  }else peer.connected({version:2,nodeId:'node',epoch:'epoch',token:'fixture',publicKey:'fixture',leaseMs:45000},async(suffix,body)=>{
    if(suffix==='/private-bindings')return control.bind(user,node,body)
    if(suffix.endsWith('/memory')){const taskId=suffix.split('/')[2],v=body as any;control.deviceMemoryAuthority(user,node,taskId);return v.type==='snapshot'?new AgentMemoryService().snapshot(user,'agent',session.id):new AgentMemoryService().invoke(user,'agent',session.id,taskId,v.call_id,v.operation,{signal:new AbortController().signal,deviceLoop:true,validate:()=>control.deviceMemoryAuthority(user,node,taskId)})}
    const match=/^\/private-tasks\/([^/]+)\/report$/.exec(suffix)
    if(match)return control.report(user,node,match[1],body)
    throw new Error('Unexpected device request')
  })
  if(localConsent)await peer.allow('agent',session.id,true)
  else control.bind(user,node,{agent_id:'agent',session_id:session.id,enabled:true,consent_id:'server-only',workspace_ref:session.workspace_id,workspace_name:'Project'})
  const app=new Hono<{Variables:{user:AuthUserRow}}>()
  app.onError((error,c)=>c.json({detail:error.message},error instanceof HttpError?error.statusCode as 403:500))
  app.use('*',async(c,next)=>{c.set('user',user);await next()})
  app.route('/api/agents',createPrivateExecutionControlRoutes(control))
  app.use('/api/agents/:id/sessions/:sid/*',async c=>c.json({detail:'本机普通执行入口仍受保护'},409))
  const base='/api/agents/agent/sessions/'+session.id+'/execution'
  const post=async(path:string,body:unknown)=>{
    const response=await app.request(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
    expect(response.status).toBe(200);return response.json() as Promise<any>
  }
  const poll=()=>{const result=control.poll(user,node,peer.pollInput());peer.accept(result as any);return result}
  if(!wire){const renewal=setInterval(()=>{try{poll()}catch{}},300);renewal.unref();pollers.push(renewal)}
  return {memoryTraffic,loseMemoryAck:(v:boolean)=>{loseMemoryAck=v},wireRequests,root,data,control,user,node,peer,session,starts,commands,post,poll,emit:(event:ExecutorEvent)=>sendEvent!(event),stopCount:()=>stopCount}
}
describe('Web to private App execution',()=>{
  it('routes native follow-up and schedule receipts through the claimed device task and rejects calls after cancellation',async()=>{
    const f=await fixture('running',true,true)
    const task=await f.post('/tasks',{message:'稍后检查材料',request_id:'followup-tool'})
    await vi.waitFor(()=>expect(f.starts).toHaveLength(1),{timeout:10000})
    const followup=f.starts[0].followupTool!
    expect(followup).toBeDefined()
    const operation={action:'create',title:'检查材料',instructions:'检查材料是否收到，只提醒一次。',due_at:new Date(Date.now()+3600000).toISOString()}
    const receipt=await followup(operation,'create-1')
    expect(receipt).toMatchObject({status:'pending'})
    expect(await followup(operation,'create-1')).toEqual(receipt)
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM private_followups').get()).toEqual({n:1})
    expect(f.wireRequests.some(path=>path.endsWith('/private-tasks/'+task.id+'/followup'))).toBe(true)
    await expect(followup({...operation,session_id:'foreign'},'bad')).rejects.toThrow('Unknown follow-up field')
    const schedule=f.starts[0].scheduleTool!
    expect(schedule).toBeDefined()
    const plan={action:'create',name:'项目日报',instructions:'汇总项目进度',cron:'0 9 * * 1-5',timezone:'Asia/Shanghai',ends_at:null,reason:'用户要求工作日报'}
    const saved=await schedule(plan,'plan-1')
    expect(saved).toMatchObject({status:'created',session_id:f.session.id})
    expect(await schedule(plan,'plan-1')).toEqual(saved)
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM schedules').get()).toEqual({n:1})
    expect(f.wireRequests.some(path=>path.endsWith('/private-tasks/'+task.id+'/schedule'))).toBe(true)
    await expect(schedule({...plan,session_id:'foreign'},'bad-plan')).rejects.toThrow('Unknown schedule field')
    await f.post('/tasks/'+task.id+'/control',{type:'cancel',request_id:'cancel-followup-run'})
    await expect(followup({action:'list'},'late')).rejects.toThrow()
    await expect(schedule({action:'list'},'late-plan')).rejects.toThrow()
  },30000)
  it('reports a rejected device steer visibly instead of silently dropping it',async()=>{
    const f=await fixture('approval'),task=await f.post('/tasks',{message:'Hold approval',request_id:'steer-rejection'})
    f.poll()
    await vi.waitFor(()=>expect((f.data as any).execution.approvals('agent',f.session.id)).toHaveLength(1),{timeout:15000})
    await f.post('/tasks/'+task.id+'/control',{type:'steer',message:'先做第二项',request_id:'steer-approval'})
    f.poll()
    await vi.waitFor(()=>expect(f.control.view(f.user,'agent',f.session.id).task?.snapshot.events?.some(event=>event.kind==='tool'&&event.name==='steer'&&event.state==='failed'&&event.result?.includes('插话未确认送达'))).toBe(true),{timeout:15000})
    expect(f.commands.some(command=>command.type==='message')).toBe(false)
    await f.post('/tasks/'+task.id+'/control',{type:'cancel',request_id:'stop-steer-test'});f.poll()
  },30000)

  it('selects a cloud project through the real App host route without starting or authorizing local execution',async()=>{
    const f=await fixture('complete',true,false,true),path=`synbeat://team/api/desktop/private/agents/agent/sessions/${f.session.id}/execution-environment`
    const result=await f.data.handle(new Request(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mode:'cloud_loop',execution_target:'cloud_sandbox',workspace_id:'workspace',read_only:true,project_memory:false})}))
    expect(result?.status).toBe(200);expect(await result!.json()).toMatchObject({preference:'cloud_loop',setup_required:false,current_id:f.session.workspace_id})
    expect(getRawDatabase().prepare('SELECT workspace_id,enabled,read_only FROM cloud_sandbox_bindings WHERE session_id=?').get(f.session.id)).toEqual({workspace_id:'workspace',enabled:1,read_only:1})
    expect(f.data.store.remoteConsent(f.session.id)?.enabled).toBe(0);expect(f.starts).toHaveLength(0)
  })
  it('switches through explicit local cloud-tool consent and blocks legacy submit and workspace changes',async()=>{
    const f=await fixture('complete',true)
    await f.peer.allow('agent',f.session.id,false)
    getRawDatabase().prepare('UPDATE desktop_execution_nodes SET capabilities_json=?').run(JSON.stringify(desktopNodeCapabilities(['pi','dsh'],'darwin',true,true)))
    f.data.enableCloudTools(async()=>({execute:async()=>({output:'fixture'}),release:async()=>undefined,close:async()=>undefined}))
    f.data.remoteTools!.connected({version:2,nodeId:'node',epoch:'epoch',token:'fixture',publicKey:'fixture',leaseMs:45000},async(suffix,body)=>{if(suffix==='/tool-bindings')return new RemoteToolQueueService().bind(f.user,f.node,body);throw new Error('Unexpected tool request')})
    const base='synbeat://team/api/desktop/private/agents/agent'
    const post=async(path:string,body:unknown)=>(await f.data.handle(new Request(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})))!
    const enabled=await post('/sessions/'+f.session.id+'/tool-execution',{enabled:true,read_only:true})
    expect(enabled.status,JSON.stringify(await enabled.json())).toBe(200)
    expect(f.data.store.cloudToolConsent(f.session.id)).toMatchObject({enabled:1,read_only:1})
    expect((await post('/sessions/'+f.session.id+'/submit',{message:'no legacy path',workspace_id:f.session.workspace_id})).status).toBe(409)
    expect((await post('/workspaces',{session_id:f.session.id,workspace_id:f.session.workspace_id})).status).toBe(405)
    expect(f.starts).toHaveLength(0)
    expect((await post('/sessions/'+f.session.id+'/tool-execution',{enabled:false,read_only:false})).status).toBe(200)
    expect(f.data.store.cloudToolConsent(f.session.id)?.enabled).toBe(0)
  },30000)
  it('runs one Web request once on the device and shares its original Run identity and final history',async()=>{
    const f=await fixture('complete',true,true)
    const task=await f.post('/tasks',{message:'整理项目',request_id:'web-request'})
    expect((await f.post('/tasks',{message:'整理项目',request_id:'web-request'})).id).toBe(task.id)
    // Let the actual device node poll and report over the HTTP routes.
    await vi.waitFor(()=>expect(f.starts).toHaveLength(1),{timeout:10000})
    await vi.waitFor(()=>expect(f.control.view(f.user,'agent',f.session.id).task?.state).toBe('completed'),{timeout:15000})
    expect(f.wireRequests.some(path=>path.endsWith('/poll'))).toBe(true)
    expect(f.wireRequests.some(path=>path.endsWith('/private-tasks/'+task.id+'/report'))).toBe(true)
    expect(f.starts[0].runId).toBe(task.id)
    expect(f.starts[0].systemPrompt).toContain('本机私人配置')
    expect(f.starts[0].workspaceId).toBe(f.session.workspace_id)
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM runs WHERE id=?').get(task.id)).toEqual({n:1})
    const history=getRawDatabase().prepare('SELECT content FROM messages WHERE run_id=? ORDER BY id').all(task.id) as Array<{content:string}>
    expect(history.map(m=>m.content).join(' ')).toContain('项目处理完成')
    f.peer.accept([{task:{...task,state:'running'},lease_until:new Date(Date.now()+45000).toISOString(),commands:[]}])
    await new Promise(resolve=>setTimeout(resolve,30));expect(f.starts).toHaveLength(1)
  },30000)
  it('refreshes permission from the Hub before each native device tool',async()=>{
    const f=await fixture('running')
    const binding=new CloudLoopTaskService().view(f.user,'agent',f.session.id).binding!
    const select=(mode:string)=>f.post('/permission-mode',{expected_consent_id:binding.consent_id,permission_mode:mode})
    await select('full')
    const task=await f.post('/tasks',{message:'持续处理项目',request_id:'permissions'})
    f.poll()
    await vi.waitFor(()=>expect(f.starts).toHaveLength(1),{timeout:10000})
    const current=f.starts[0].getPermissionMode!,signal=new AbortController().signal
    expect(await current(signal)).toBe('full')
    await select('request')
    expect(await current(signal)).toBe('request')
    await select('auto')
    expect(await current(signal)).toBe('auto')
    expect(f.starts).toHaveLength(1)
    await f.post('/tasks/'+task.id+'/control',{type:'cancel',request_id:'stop'})
    await expect(current(signal)).rejects.toThrow('授权已变化')
    f.poll()
  },30000)
  it('stops the local process when Web cancels an active task',async()=>{
    const f=await fixture('running'),task=await f.post('/tasks',{message:'持续处理项目',request_id:'cancel-task'})
    f.poll();await vi.waitFor(()=>expect(f.commands.some(c=>c.type==='submit')).toBe(true),{timeout:10000})
    await f.post('/tasks/'+task.id+'/control',{type:'cancel',request_id:'stop'});f.poll()
    await vi.waitFor(()=>expect(f.control.view(f.user,'agent',f.session.id).task?.state).toBe('cancelled'),{timeout:15000})
    expect(f.stopCount()).toBeGreaterThan(0)
    expect(f.data.store.runs('agent',f.session.id)[0].state).toBe('cancelled')
  },30000)
  it('refuses a Hub binding that never received matching local owner consent',async()=>{
    const f=await fixture('complete',false)
    await f.post('/tasks',{message:'不能绕过本机授权',request_id:'denied-task'});f.poll()
    await vi.waitFor(()=>expect(f.control.view(f.user,'agent',f.session.id).task?.state).toBe('interrupted'),{timeout:15000})
    expect(f.starts).toEqual([])
  },30000)
  it('retains a receipt across restart and refuses to claim the same task again',async()=>{
    const root=mkdtempSync(join(tmpdir(),'ax-private-receipt-'));roots.push(root);storageFixtures.roots.push(root)
    let store=new PrivateStore(root)
    store.saveProfile({...privateAgentProfile({name:'Assistant'},'alice'),id:'agent'})
    const session=hubSessionFixture(store,'agent')
    const task={id:'local-11111111-1111-1111-1111-111111111111',agent_id:'agent',session_id:session.id,node_id:'node',consent_id:'consent',workspace_ref:session.workspace_id,message:'不重复操作',state:'running' as const,created_at:new Date().toISOString(),ended_at:null,error:'',snapshot:{phase:'working',output:'',approvals:[]}}
    expect(store.claimRemoteTask(task)).toBe(true);store.close();store=new PrivateStore(root)
    try{expect(store.claimRemoteTask(task)).toBe(false);expect(store.remoteReceipt(task.id)?.finished).toBe(1)}finally{store.close()}
  },30000)
})
