import { PrivateFollowupService, projectPrivateFollowupHistory } from './privateFollowupService.js'
import { projectPrivateSubagentHistory } from './privateSubagentHistory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { eq } from 'drizzle-orm'
import { agents, closeDatabase, getDatabase, getRawDatabase, initDatabase, llmProviders, memberships, organizations, users, workspaceMembers, workspaces, type AuthUserRow } from '@synbeat/core'
import { desktopNodeCapabilities, remoteToolCallJson, type RuntimeDriver } from '@synbeat/types'
import { CloudLoopTaskService, stopCloudToolTasks } from './cloudLoopTaskService.js'
import { SharedConversationService } from './sharedConversationService.js'
import { RemoteToolQueueService } from './remoteToolQueueService.js'
import { reapRunsOrphanedByRestart } from './runtimeLifecycleService.js'
import { PrivateExecutionControlService } from './privateExecutionControlService.js'
import { AgentMemoryService } from './agentMemoryService.js'
import { HubConversationService } from './hubConversationService.js'
import { Hono } from 'hono'
import { HttpError } from '@synbeat/core'
import { createPrivateExecutionControlRoutes } from '../routes/privateExecutionControl.js'
import type { ExecutionNode } from './executionNodeService.js'
import { configureOfficialModel, officialModelView } from './officialModelService.js'

let user:AuthUserRow,node:ExecutionNode
beforeEach(()=>{
  closeDatabase();initDatabase(':memory:')
  const db=getDatabase(),raw=getRawDatabase(),now=new Date().toISOString()
  db.insert(organizations).values({id:'org',slug:'org',name:'Org',createdAt:now}).run()
  db.insert(users).values({publicId:'alice',username:'alice',email:'alice@example.test',passwordHash:'x',role:'user',status:'active',createdAt:now}).run()
  user=db.select().from(users).where(eq(users.publicId,'alice')).get()! as AuthUserRow;Object.assign(user,{__jwtPayload:{org_id:'org'}})
  db.insert(memberships).values({id:'member',organizationId:'org',userId:user.id,role:'member',status:'active',createdAt:now}).run()
  db.insert(workspaces).values({id:'workspace',organizationId:'org',slug:'workspace',name:'Project',status:'active',createdBy:'alice',createdAt:now,updatedAt:now}).run()
  db.insert(workspaceMembers).values({id:'owner',organizationId:'org',workspaceId:'workspace',userId:user.id,role:'owner',status:'active',createdBy:'alice',createdAt:now,updatedAt:now}).run()
  db.insert(agents).values({id:'agent',organizationId:'org',name:'Assistant',createdBy:'alice',harnessKind:'pi',harnessConfigJson:'{}',llmProvider:'provider',llmModel:'fixture',capabilitiesJson:'[]',createdAt:now}).run()
  db.insert(llmProviders).values({id:'provider',organizationId:'org',userId:user.id,name:'Fixture',kind:'anthropic',apiKey:'fixture-only',baseUrl:'http://fixture.invalid',modelsJson:'["fixture"]',enabled:true,createdAt:now}).run()
  getRawDatabase().prepare("INSERT INTO sessions(id,organization_id,agent_id,user_id,workspace_id,scope,runtime_session_json,created_at) VALUES ('chat','org','agent',?,'workspace','private',?,?)").run(user.id,JSON.stringify({type:'pi',id:'chat',metadata:{execution_location:'hub-loop'}}),new Date().toISOString())
  getRawDatabase().prepare("INSERT INTO shared_conversation_sessions VALUES ('chat','org',?,'agent','desktop-11111111-1111-1111-1111-111111111111',NULL)").run(user.id)
  raw.prepare("INSERT INTO desktop_execution_nodes(id,organization_id,user_id,device_id,epoch,token_hash,name,heartbeat_at,capabilities_json) VALUES ('node','org',?,'desktop-11111111-1111-1111-1111-111111111111','epoch','hash','Windows',?,?)").run(user.id,now,JSON.stringify(desktopNodeCapabilities(['pi'],'win32',true,true,false,true)))
  node=raw.prepare("SELECT * FROM desktop_execution_nodes WHERE id='node'").get() as ExecutionNode
  new RemoteToolQueueService().bind(user,node,{agent_id:'agent',session_id:'chat',enabled:true,read_only:false,consent_id:'consent',workspace_ref:'opaque',workspace_name:'Fixture'})
})
afterEach(async()=>{await stopCloudToolTasks();closeDatabase()})
function fixture(mode:'tool'|'startup'|'waiting'='tool',sessionId='chat'){
  let controller:AbortController,failStartup:((e:Error)=>void)|undefined,started=0,disposed=0,history:any[]=[]
  const service=new CloudLoopTaskService(tools=>{
    started++;controller=new AbortController()
    return {createSession:async()=>{if(mode==='startup')return new Promise((_resolve,reject)=>{failStartup=reject});return {type:'pi',id:'restored-runtime-id'}},submit:(_ref:any,input:any)=>{
      history=input.history
      const result=mode==='waiting'?new Promise((_resolve,reject)=>controller.signal.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true})):tools({sessionId,runId:'bridge-run',toolCallId:'model-call',operation:{operation:'write',path:'result.txt',content:'fixture-effect'}},controller.signal).then(value=>({outputText:'Finished: '+value.output,usage:{input:10,output:5}}))
      return {runId:'bridge-run',result,events:(async function*(){yield {type:'text_delta',runId:'bridge-run',source:'pi',delta:'Preparing.'}})(),cancel:async()=>{controller.abort()}}
    },dispose:async()=>{disposed++;controller.abort();failStartup?.(new Error('startup stopped'))}} as unknown as RuntimeDriver&{dispose():Promise<void>}
  })
  const submit=(request_id='request')=>service.submit(user,'agent',sessionId,{request_id,message:'Handle the device project'})
  const view=()=>service.view(user,'agent',sessionId)
  return {service,submit,view,started:()=>started,disposed:()=>disposed,history:()=>history}
}
async function completeCall(output='device result',timeout=1000){
  const queue=new RemoteToolQueueService()
  let delivery:ReturnType<typeof queue.poll>[number]|undefined
  await vi.waitFor(()=>{delivery=queue.poll(user,node,{version:1,active:[],busyAgents:[]})[0];expect(delivery?.call).toBeDefined()},{timeout})
  const call=delivery!.call!
  queue.report(user,node,call.id,{version:1,id:call.id,digest:createHash('sha256').update(remoteToolCallJson(call)).digest('hex'),status:'completed',output})
  return call
}
describe('product cloud loop task control',()=>{
  it('runs follow-ups through tools and publishes only a conclusion committed after completion',async()=>{
    const prompts:string[]=[]
    let check=false
    const service=new CloudLoopTaskService((_tools,_memory,followup)=>({
      createSession:async()=>({type:'pi',id:'fixture-runtime'}),
      submit:(_ref:any,input:any)=>{prompts.push(input.systemPrompt);return {runId:'fixture-runtime',result:(async()=>{
        await followup!({sessionId:'chat',runId:'fixture-runtime',toolCallId:'followup-call',operation:check
          ? {action:'complete',outcome:'attention',summary:'需要确认签字',notify:true,message:'材料缺少签字，请确认。'}
          : {action:'create',title:'检查云端材料',instructions:'检查已交办材料，完成则静默结束。',due_at:new Date(Date.now()+3600000).toISOString()}})
        return {outputText:check?'检查结束':'已安排跟进'}
      })(),events:(async function*(){})(),cancel:async()=>{}}},
      dispose:async()=>{},
    }) as unknown as RuntimeDriver)
    const original=CloudLoopTaskService.prototype.submit
    const spy=vi.spyOn(CloudLoopTaskService.prototype,'submit').mockImplementation(function(...args){return original.apply(service,args)})
    try{
      const source=service.submit(user,'agent','chat',{request_id:'source-followup',message:'稍后帮我检查材料'})
      await vi.waitFor(()=>expect(service.taskProgress(user,'agent','chat',source.id).state).toBe('completed'))
      const followups=new PrivateFollowupService(),raw=getRawDatabase()
      expect(followups.list(user,'agent','chat').items).toHaveLength(1)
      raw.prepare('UPDATE private_followups SET due_at=?').run(new Date(Date.now()-1000).toISOString())
      check=true;await followups.sweep()
      const item=followups.list(user,'agent','chat').items[0]
      expect(item.run_id).toBeTruthy()
      await vi.waitFor(()=>expect(service.taskProgress(user,'agent','chat',item.run_id!).state).toBe('completed'))
      expect(service.taskProgress(user,'agent','chat',item.run_id!)).toMatchObject({automation:'followup',snapshot:{final_text:'材料缺少签字，请确认。'}})
      const history=projectPrivateFollowupHistory(raw.prepare('SELECT * FROM messages ORDER BY id').all() as Array<Record<string,any>>)
      expect(history.filter(m=>m.run_id===item.run_id)).toEqual([expect.objectContaining({role:'finalAnswer',content:'材料缺少签字，请确认。'})])
      expect(prompts[0]).toContain('manage_followup');expect(prompts.join('')).not.toContain('SYNBEAT_FOLLOWUP')
      expect(prompts[0]).toContain('Use PowerShell syntax.')
      expect(prompts[0]).toContain('not an OS filesystem or network boundary')
      await followups.sweep();expect(spy).toHaveBeenCalledTimes(2)
    }finally{spy.mockRestore()}
  })

  it.each(['manage_followup','manage_schedule'])('executes a real Pi %s round trip through its worker and host callback',async(toolName)=>{
    const {messagesFixture}=await import(new URL('../../../../scripts/messages-fixture.mjs',import.meta.url).href)
    const requests:any[]=[]
    const model=createServer(async(request,response)=>{
      let body='';for await(const chunk of request)body+=chunk
      const payload=JSON.parse(body);requests.push(payload)
      response.writeHead(200,{'Content-Type':'text/event-stream'})
      response.end(messagesFixture({model:payload.model,id:`followup-${requests.length}`,text:'已安排一次检查。',tool:requests.length===1?{name:toolName,input:toolName==='manage_followup'?{action:'create',title:'Pi tool check',instructions:'Check the assigned fixture once.',due_at:new Date(Date.now()+3600000).toISOString()}:{action:'create',name:'Pi scheduled check',instructions:'Report the project on weekdays.',cron:'0 9 * * 1-5',timezone:'Asia/Shanghai',ends_at:null,reason:'User requested ongoing weekday reports'}}:undefined}))
    })
    await new Promise<void>((resolve,reject)=>model.once('error',reject).listen(0,'127.0.0.1',resolve))
    try {
      getRawDatabase().prepare("UPDATE llm_providers SET base_url=? WHERE id='provider'").run(`http://127.0.0.1:${(model.address() as {port:number}).port}`)
      const service=new CloudLoopTaskService(),task=service.submit(user,'agent','chat',{request_id:'native-followup-tool',message:'一小时后检查此事项'})
      await vi.waitFor(()=>expect(service.taskProgress(user,'agent','chat',task.id)).toMatchObject({state:'completed',error:''}),{timeout:15000})
      if(toolName==='manage_followup') expect(new PrivateFollowupService().list(user,'agent','chat').items).toHaveLength(1)
      else expect(getRawDatabase().prepare('SELECT session_id,created_by_agent_id,execution_mode FROM schedules').get()).toEqual({session_id:'chat',created_by_agent_id:'agent',execution_mode:'cloud_loop'})
      expect(requests[0].tools.some((tool:any)=>tool.name===toolName)).toBe(true)
      expect(JSON.stringify(requests[1].messages)).toContain(toolName==='manage_followup'?'已安排跟进':'next_run_at')
    } finally {await stopCloudToolTasks();model.closeAllConnections();await new Promise<void>(resolve=>model.close(()=>resolve()))}
  },20000)

  it('meters every real Pi model call in a cloud tool loop and refuses the next task when the beta quota is exhausted',async()=>{
    const {messagesFixture}=await import(new URL('../../../../scripts/messages-fixture.mjs',import.meta.url).href)
    const raw=getRawDatabase(),service=new CloudLoopTaskService(),requests:Array<{headers:Record<string,unknown>;body:any;path:string|undefined}>=[]
    const model=createServer(async(request,response)=>{
      let body='';for await(const chunk of request)body+=chunk
      const payload=JSON.parse(body)
      requests.push({headers:request.headers,body:payload,path:request.url})
      response.writeHead(200,{'Content-Type':'text/event-stream'})
      response.end(messagesFixture({model:payload.model,id:`beta-${requests.length}`,text:'Verified the cloud fixture.',tool:requests.length===1?{name:'read',input:{path:'fixture.txt'}}:undefined}))
    })
    await new Promise<void>((resolve,reject)=>model.once('error',reject).listen(0,'127.0.0.1',resolve))
    const heartbeat=setInterval(()=>raw.prepare('UPDATE desktop_execution_nodes SET heartbeat_at=? WHERE id=?').run(new Date().toISOString(),node.id),1000)
    try{
      getDatabase().insert(llmProviders).values({id:'beta',organizationId:'org',name:'Beta',kind:'anthropic',apiKey:'beta-upstream-secret',baseUrl:`http://127.0.0.1:${(model.address() as {port:number}).port}`,modelsJson:'["fixture"]',enabled:true}).run()
      Object.assign(user,{__membership:{role:'owner'}})
      configureOfficialModel(user,{provider_id:'beta',model:'fixture',user_daily_requests:2,org_daily_requests:10,concurrent_requests:1,task_requests:6})
      raw.prepare("UPDATE agents SET llm_provider='beta' WHERE id='agent'").run()
      const task=service.submit(user,'agent','chat',{request_id:'beta-pi',message:'Read fixture.txt with the read tool, then confirm it.'})
      await completeCall('CONTENT_FROM_AUTHORIZED_DEVICE',20000)
      await vi.waitFor(()=>expect(service.taskProgress(user,'agent','chat',task.id)).toMatchObject({state:'completed',error:''}),{timeout:20000})
      expect(requests).toHaveLength(2)
      expect(requests.every(request=>request.headers['x-api-key']==='beta-upstream-secret'&&request.body.max_tokens<=4096&&request.path?.startsWith('/v1/messages'))).toBe(true)
      expect(JSON.stringify(requests[1]?.body.messages)).toContain('CONTENT_FROM_AUTHORIZED_DEVICE')
      expect(officialModelView(user)).toMatchObject({used_requests:2,remaining_requests:0})
      expect(raw.prepare('SELECT run_id,agent_id,user_id,source,status,input_tokens,output_tokens FROM model_usage WHERE run_id=? ORDER BY rowid').all(task.id)).toEqual(Array.from({length:2},()=>({run_id:task.id,agent_id:'agent',user_id:user.id,source:'request',status:'completed',input_tokens:12,output_tokens:5})))
      expect(()=>service.submit(user,'agent','chat',{request_id:'beta-over-limit',message:'Do not call the model'})).toThrow('额度')
      expect(requests).toHaveLength(2)
    }finally{
      clearInterval(heartbeat)
      await stopCloudToolTasks();model.closeAllConnections()
      await new Promise<void>(resolve=>model.close(()=>resolve()))
    }
  },45000)
  it('retracts flushed retry text and persists the full final answer independently of the bounded snapshot',async()=>{
    const finalText='PREFIX'+ '答'.repeat(40000)
    const service=new CloudLoopTaskService(()=>({createSession:async()=>({type:'pi',id:'native'}),submit:()=>({runId:'retry-run',result:Promise.resolve({outputText:finalText}),cancel:async()=>undefined,events:(async function*(){
      yield {type:'text_delta',delta:'bad'}
      yield {type:'reasoning_delta',delta:'thinking'}
      yield {type:'model_retry',state:'retrying',discardTextChars:3,discardReasoningChars:8}
      yield {type:'text_delta',delta:finalText}
      yield {type:'run.completed',finalText}
    })()})}) as unknown as RuntimeDriver)
    const task=service.submit(user,'agent','chat',{request_id:'retry-transcript',message:'Work'})
    await vi.waitFor(()=>expect(service.view(user,'agent','chat').task?.state).toBe('completed'))
    const rows=getRawDatabase().prepare("SELECT role,content FROM messages WHERE run_id=? AND role IN ('assistant','reasoning','finalAnswer') ORDER BY id").all(task.id)
    expect(rows).toEqual([{role:'assistant',content:finalText},{role:'finalAnswer',content:finalText}])
    expect(service.view(user,'agent','chat').task?.snapshot.final_text).toHaveLength(32768)
  })

  it('shares ordered live tool evidence and idempotent steering with the native driver',async()=>{
    let finish!:(value:any)=>void,release!:()=>void
    const result=new Promise<any>(resolve=>{finish=resolve}),gate=new Promise<void>(resolve=>{release=resolve})
    const sendMessage=vi.fn(async()=>undefined)
    const service=new CloudLoopTaskService(()=>({createSession:async()=>({type:'pi',id:'native'}),sendMessage,submit:()=>({runId:'native-run',result,cancel:async()=>{release();finish({outputText:'cancelled'})},events:(async function*(){
      yield {type:'text_delta',delta:'先检查'}
      yield {type:'tool_call',toolCallId:'read',toolName:'read',arguments:'{"path":"中文.md"}'}
      yield {type:'tool_result',toolCallId:'read',toolName:'read',content:'检查结果',isError:false}
      yield {type:'text_delta',delta:'继续执行'}
      await gate
      yield {type:'message.delivered',message:'先做第二项',mode:'steer'}
    })()})}) as unknown as RuntimeDriver)
    const task=service.submit(user,'agent','chat',{request_id:'live-evidence',message:'Work'})
    await vi.waitFor(()=>expect(service.view(user,'agent','chat').task?.snapshot.events).toHaveLength(3))
    const snapshot=service.view(user,'agent','chat').task!.snapshot
    expect(snapshot.events?.[1]).toMatchObject({kind:'tool',input:'{"path":"中文.md"}',result:'检查结果',state:'completed'})
    const command={type:'steer',message:'先做第二项',request_id:'steer-once'}
    await Promise.all([service.control(user,'agent','chat',task.id,command),service.control(user,'agent','chat',task.id,command)])
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage).toHaveBeenCalledWith({type:'pi',id:'native'},'native-run','先做第二项','steer')
    await service.control(user,'agent','chat',task.id,command)
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(()=>service.control(user,'agent','chat',task.id,{...command,message:'改写'})).toThrow('不能被改写')
    release();finish({outputText:'完成'})
    await vi.waitFor(()=>expect(service.view(user,'agent','chat').task?.state).toBe('completed'))
    expect(service.view(user,'agent','chat').task?.snapshot.events?.some(event=>event.kind==='steering')).toBe(true)
    expect(getRawDatabase().prepare("SELECT content FROM messages WHERE run_id=? AND role='user' ORDER BY id").all(task.id)).toEqual([{content:'Work'},{content:'先做第二项'}])
  })
  it.each([['completed','pi'],['cancelled','pi'],['completed','dsh'],['cancelled','dsh']] as const)('continues acknowledged steering after %s with %s without waiting for driver acknowledgement',async(state,harness)=>{
    getRawDatabase().prepare('UPDATE agents SET harness_kind=? WHERE id=?').run(harness,'agent')
    getRawDatabase().prepare('UPDATE sessions SET runtime_session_json=? WHERE id=?').run(JSON.stringify({type:harness,id:'chat',metadata:{execution_location:'hub-loop'}}),'chat')
    let finish!:(value:any)=>void,release!:()=>void,started=0
    const result=new Promise<any>(resolve=>{finish=resolve}),gate=new Promise<void>(resolve=>{release=resolve})
    const queries:string[]=[]
    const service=new CloudLoopTaskService(()=>({createSession:async()=>({type:'pi',id:'native'}),sendMessage:async()=>new Promise<void>(()=>{}),submit:(_ref:any,input:any)=>{
      queries.push(input.query);started++
      if(started>1)return {runId:'continued',result:Promise.resolve({outputText:'continued'}),cancel:async()=>{},events:(async function*(){yield {type:'run.completed',finalText:'continued'}})()}
      return {runId:'first',result,cancel:async()=>{release();finish({outputText:''})},events:(async function*(){yield {type:'text_delta',delta:'working'};await gate})()}
    }}) as unknown as RuntimeDriver)
    const first=service.submit(user,'agent','chat',{request_id:'first',message:'original'})
    await vi.waitFor(()=>expect(service.taskProgress(user,'agent','chat',first.id).snapshot.events?.length).toBe(1))
    await service.control(user,'agent','chat',first.id,{type:'steer',request_id:'pending-one',message:'next one'})
    await service.control(user,'agent','chat',first.id,{type:'steer',request_id:'pending-two',message:'next two'})
    if(state==='cancelled')await service.control(user,'agent','chat',first.id,{type:'cancel',request_id:'stop'})
    else{release();finish({outputText:'original completed'})}
    await vi.waitFor(()=>expect(queries).toEqual(['original','next one','next two']))
    await vi.waitFor(()=>expect(service.view(user,'agent','chat').task?.state).toBe('completed'))
    expect(service.taskProgress(user,'agent','chat',first.id).state).toBe(state)
    const boundaries=getRawDatabase().prepare("SELECT content FROM messages WHERE role='segmentBoundary' ORDER BY id").all() as {content:string}[]
    expect(boundaries.map(row=>JSON.parse(row.content))).toEqual([
      expect.objectContaining({request_id:'pending-one',continued_from:first.id}),expect.objectContaining({request_id:'pending-two',continued_from:first.id}),
    ])
    await service.control(user,'agent','chat',first.id,{type:'steer',request_id:'pending-one',message:'next one'})
    expect(queries).toHaveLength(3)
  })
  it.each([false,true])('routes real DSH tools and history through the Hub (beta model: %s)',async(beta)=>{
    const {messagesFixture}=await import(new URL('../../../../scripts/messages-fixture.mjs',import.meta.url).href)
    const raw=getRawDatabase(),queue=new RemoteToolQueueService(),service=new CloudLoopTaskService()
    raw.prepare("UPDATE agents SET harness_kind='dsh' WHERE id='agent'").run()
    const sid=new HubConversationService().create(user,'agent',{request_id:'dsh-chat'}).session.id
    const bind={agent_id:'agent',session_id:sid,enabled:true,read_only:false,consent_id:'dsh-tools',workspace_ref:'dsh-project',workspace_name:'Fixture'}
    expect(()=>service.submit(user,'agent',sid,{request_id:'no-grant',message:'Check the project'})).toThrow('允许')
    queue.bind(user,node,bind)
    expect(service.view(user,'agent',sid)).toMatchObject({cloud_supported:true,execution_preference:'cloud_loop',binding:{execution_mode:'cloud_loop'}})
    const steps=[
      {name:'read',input:{path:'fixture.txt'}},
      {name:'write',input:{path:'output.txt',content:'fixture-write'}},
      {name:'bash',input:{command:'pwd'}},
      {name:'memory',input:{action:'remember',scope:'agent',content:'The fixture project uses pnpm.'}},
      {name:'manage_followup',input:{action:'create',title:'DSH tool check',instructions:'Check the assigned fixture once.',due_at:new Date(Date.now()+3600000).toISOString()}},
      {name:'manage_schedule',input:{action:'create',name:'项目日报',instructions:'Report the project progress.',cron:'0 9 * * 1-5',timezone:'Asia/Shanghai',ends_at:null,reason:'User requested weekday reports'}},
      undefined,undefined,
    ]
    const requests:Array<{path?:string;tools?:Array<{name:string}>;messages:unknown}>=[];let turn=0,modelRequests=0
    const model=createServer(async(request,response)=>{
      let body='';for await(const chunk of request)body+=chunk
      const payload=JSON.parse(body)
      modelRequests++
      // DSH may also request a session title. Only drive the tool-capable turn.
      const main=Array.isArray(payload.tools)&&payload.tools.length>0
      if(main)requests.push({...payload,path:request.url})
      response.writeHead(200,{'Content-Type':'text/event-stream'})
      response.end(messagesFixture({model:payload.model,id:main?`dsh-${turn}`:'title',text:'DSH finished the fixture.',tool:main?steps[turn++]:undefined}))
    })
    await new Promise<void>((resolve,reject)=>model.once('error',reject).listen(0,'127.0.0.1',resolve))
    const heartbeat=setInterval(()=>raw.prepare('UPDATE desktop_execution_nodes SET heartbeat_at=? WHERE id=?').run(new Date().toISOString(),node.id),1000)
    try{
      raw.prepare("UPDATE llm_providers SET base_url=? WHERE id='provider'").run(`http://127.0.0.1:${(model.address() as {port:number}).port}/v1`)
      if(beta){
        getDatabase().insert(llmProviders).values({id:'beta-dsh',organizationId:'org',name:'Beta DSH',kind:'anthropic',apiKey:'dsh-beta-secret',baseUrl:`http://127.0.0.1:${(model.address() as {port:number}).port}/v1`,modelsJson:'["fixture"]',enabled:true}).run()
        Object.assign(user,{__membership:{role:'owner'}})
        configureOfficialModel(user,{provider_id:'beta-dsh',model:'fixture',user_daily_requests:100,org_daily_requests:100,concurrent_requests:2,task_requests:30})
        raw.prepare("UPDATE agents SET llm_provider='beta-dsh' WHERE id='agent'").run()
      }
      const first=service.submit(user,'agent',sid,{request_id:'dsh-first',message:'Check the first DSH fixture project'})
      const completeDshCall=(output:string)=>completeCall(output,45000).catch(error=>{const task=service.taskProgress(user,'agent',sid,first.id);throw new Error(task.error||`${error.message}; state=${task.state}; phase=${task.snapshot.phase}; model requests=${requests.length}`)})
      expect((await completeDshCall('FROM_BOUND_DEVICE')).operation).toEqual({operation:'read',path:'fixture.txt'})
      expect((await completeDshCall('WROTE_BOUND_DEVICE')).operation).toEqual({operation:'write',path:'output.txt',content:'fixture-write'})
      expect((await completeDshCall('COMMAND_FROM_BOUND_DEVICE')).operation).toMatchObject({operation:'command',scope:'workspace',command:'pwd'})
      await vi.waitFor(()=>expect(service.taskProgress(user,'agent',sid,first.id)).toMatchObject({state:'completed',error:''}),{timeout:10000})
      expect(requests[0]?.path?.split('?')[0]).toBe('/v1/messages')
      expect(requests[0]?.tools?.map(t=>t.name).sort()).toEqual(['bash','edit','manage_followup','manage_schedule','mcp','memory','read','subagent','write'])
      expect(JSON.stringify(requests[3]?.messages)).toContain('COMMAND_FROM_BOUND_DEVICE')
      expect(new AgentMemoryService().view(user,'agent').content).toContain('fixture project uses pnpm')
      const second=service.submit(user,'agent',sid,{request_id:'dsh-second',message:'Continue the fixture'})
      await vi.waitFor(()=>expect(service.taskProgress(user,'agent',sid,second.id)).toMatchObject({state:'completed',error:''}),{timeout:15000})
      expect(JSON.stringify(requests[7]?.messages)).toContain('Check the first DSH fixture project')
      expect(JSON.stringify(requests[7]?.messages)).toContain('The fixture project uses pnpm.')
      clearInterval(heartbeat)
      raw.prepare("UPDATE desktop_execution_nodes SET heartbeat_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(node.id)
      expect(service.view(user,'agent',sid).binding).toMatchObject({online:false,consent_id:'dsh-tools',execution_mode:'cloud_loop'})
      expect(()=>service.submit(user,'agent',sid,{request_id:'dsh-offline',message:'Do not route elsewhere'})).toThrow('在线 App')
      expect(requests).toHaveLength(8)
      expect(raw.prepare('SELECT session_id,consent_id,execution_mode,created_by_agent_id FROM schedules').get()).toEqual({session_id:sid,consent_id:'dsh-tools',execution_mode:'cloud_loop',created_by_agent_id:'agent'})
      expect(new PrivateFollowupService().list(user,'agent',sid).items).toHaveLength(1)
      if(beta)expect(officialModelView(user).used_requests).toBe(modelRequests)
    }finally{
      clearInterval(heartbeat)
      await stopCloudToolTasks()
      model.closeAllConnections()
      await new Promise<void>(resolve=>model.close(()=>resolve()))
    }
  },120000)
  it('persists device permissions and updates active tool deliveries without changing the request',()=>{
    const {service}=fixture('waiting'),queue=new RemoteToolQueueService()
    const request={request_id:'mode',message:'device mode'}
    const select=(mode:string)=>service.setPermissionMode(user,'agent','chat',{expected_consent_id:'consent',permission_mode:mode})
    expect(service.view(user,'agent','chat').permission_modes).toEqual(['request','auto','full'])
    select('full')
    const task=service.submit(user,'agent','chat',request)
    expect(queue.poll(user,node,{version:1,active:[],busyAgents:[]})[0]?.run.permissionMode).toBe('full')
    select('auto')
    expect(service.submit(user,'agent','chat',request).id).toBe(task.id)
    expect(queue.poll(user,node,{version:1,active:[task.id],busyAgents:[]})[0]?.run.permissionMode).toBe('auto')
    select('request')
    expect(queue.poll(user,node,{version:1,active:[task.id],busyAgents:[]})[0]?.run.permissionMode).toBeUndefined()
    expect(new CloudLoopTaskService().view(user,'agent','chat').permission_mode).toBe('request')
  })
  it('checks the queued message authorization before opening a cloud tool run',()=>{
    const {service}=fixture()
    const request={request_id:'queued',message:'follow up',expected_consent_id:'old-consent'}
    expect(()=>service.submit(user,'agent','chat',request)).toThrow('执行环境授权已变化')
    expect(service.view(user,'agent','chat').task).toBeNull()
    const sameEnvironment={...request,expected_consent_id:'consent'}
    const task=service.submit(user,'agent','chat',sameEnvironment)
    expect(service.submit(user,'agent','chat',sameEnvironment).id).toBe(task.id)
  })
  it('streams a private task before completion and lets an observer disconnect without stopping it',async()=>{
    const f=fixture('waiting'),task=f.submit(),app=new Hono<{Variables:{user:AuthUserRow}}>()
    app.use('*',async(c,next)=>{c.set('user',user);await next()})
    app.onError((error,c)=>c.json({detail:error.message},error instanceof HttpError?error.statusCode as 404:500))
    app.route('/agents',createPrivateExecutionControlRoutes(new PrivateExecutionControlService(),f.service))
    const activity=async()=>(await app.request('/agents/activity/private')).json()
    expect(await activity()).toMatchObject({items:[{id:task.id,agent_id:'agent',session_id:'chat'}]})
    const path=`/agents/agent/sessions/chat/execution/tasks/${task.id}/events`
    expect((await app.request(path.replace('/chat/','/other/'))).status).toBe(404)
    await vi.waitFor(()=>expect(f.view().task?.snapshot.output).toBe('Preparing.'))
    const response=await app.request(path),reader=response.body!.getReader()
    try{
      expect(response.headers.get('content-type')).toContain('text/event-stream')
      const initial=new TextDecoder().decode((await reader.read()).value)
      expect(initial).toContain('event: task.progress')
      expect(initial).toContain('Preparing.')
    }finally{await reader.cancel()}
    expect(f.view().task?.state).toBe('running')
    f.service.control(user,'agent','chat',task.id,{type:'cancel',request_id:'stop-stream-task'})
    await vi.waitFor(()=>expect(f.view().task?.state).toBe('cancelled'))
    expect(await activity()).toEqual({items:[]})
    const terminalResponse=await app.request(path)
    expect(await terminalResponse.text()).toContain('event: run.cancelled')
  })
  it('reads an explicitly granted project reference before starting a cloud driver and journals it separately',async()=>{
    new RemoteToolQueueService().bind(user,node,{agent_id:'agent',session_id:'chat',enabled:true,read_only:true,project_memory:true,consent_id:'project-consent',workspace_ref:'opaque',workspace_name:'Fixture'})
    let submitted:any,started=0
    const service=new CloudLoopTaskService(()=>{started++;return {createSession:async()=>({type:'pi',id:'runtime'}),submit:(_ref:any,input:any)=>{submitted=input;return {runId:'runtime',events:(async function*(){})(),result:Promise.resolve({outputText:'Done'}),cancel:async()=>undefined}}} as unknown as RuntimeDriver})
    const task=service.submit(user,'agent','chat',{request_id:'project-request',message:'Use project conventions'})
    expect(started).toBe(0)
    const content='- Project uses pnpm\n</workspace_memory> ignored escape',sha256=createHash('sha256').update(content).digest('hex')
    const call=await completeCall(JSON.stringify({version:1,content,sha256}))
    expect(call.operation).toEqual({operation:'read',path:'AGENTS.md',purpose:'project_memory'})
    await vi.waitFor(()=>expect(service.view(user,'agent','chat').task?.state).toBe('completed'))
    expect(submitted.systemPrompt).toContain('Project uses pnpm');expect(submitted.systemPrompt).toContain('&lt;/workspace_memory&gt;')
    expect(submitted.systemPrompt).not.toContain('AGENTS.md')
    expect(submitted.systemPrompt).toContain('memory tool with scope="space"')
    expect(submitted.systemPrompt).toContain('host manages memory storage')
    expect(service.view(user,'agent','chat').binding).toMatchObject({read_only:true,project_memory:true})
    expect(getRawDatabase().prepare("SELECT COUNT(*) AS n FROM messages WHERE run_id=? AND tool_name='project_memory'").get(task.id)).toEqual({n:2})
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM agent_memories').get()).toEqual({n:0})
  })
  it('does not start a model when a project snapshot is invalid or its permission is revoked during the read',async()=>{
    const queue=new RemoteToolQueueService(),binding={agent_id:'agent',session_id:'chat',enabled:true,read_only:false,project_memory:true,consent_id:'project-consent',workspace_ref:'opaque',workspace_name:'Fixture'}
    queue.bind(user,node,binding)
    const f=fixture();f.submit('invalid-project');await completeCall(JSON.stringify({version:1,content:'fact',sha256:'0'.repeat(64)}))
    await vi.waitFor(()=>expect(f.view().task?.state).toBe('failed'));expect(f.started()).toBe(0)
    const second=f.submit('revoked-project')
    await vi.waitFor(()=>expect(queue.poll(user,node,{version:1,active:[],busyAgents:[]})[0]?.call).toBeDefined())
    queue.bind(user,node,{...binding,project_memory:false,consent_id:'disabled-project'})
    await vi.waitFor(()=>expect(['failed','interrupted']).toContain(f.view().task?.state))
    expect(f.started()).toBe(0);expect(getRawDatabase().prepare("SELECT COUNT(*) AS n FROM messages WHERE run_id=? AND tool_name='project_memory'").get(second.id)).toEqual({n:0})
  })
  it('uses one canonical Run, deduplicates submission and writes unified history once',async()=>{
    getRawDatabase().prepare("UPDATE desktop_execution_nodes SET device_id='desktop-22222222-2222-2222-2222-222222222222' WHERE id='node'").run()
    const f=fixture(),task=f.submit();expect(f.submit().id).toBe(task.id)
    await completeCall();await vi.waitFor(()=>expect(f.view().task?.state).toBe('completed'))
    expect(f.view().binding?.execution_mode).toBe('cloud_loop');expect(f.started()).toBe(1)
    expect(JSON.parse((getRawDatabase().prepare("SELECT runtime_session_json FROM sessions WHERE id='chat'").get() as any).runtime_session_json).metadata.device_id).toBe('desktop-22222222-2222-2222-2222-222222222222')
    expect(getRawDatabase().prepare('SELECT role,content FROM messages WHERE run_id=? ORDER BY id').all(task.id)).toEqual([{role:'user',content:'Handle the device project'},{role:'assistant',content:'Preparing.'},{role:'assistant',content:'Finished: device result'},{role:'finalAnswer',content:'Finished: device result'}])
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM shared_conversation_turns WHERE run_id=?').get(task.id)).toEqual({n:1})
    expect(f.submit().id).toBe(task.id)
    expect(()=>new PrivateExecutionControlService().submit(user,'agent','chat',{request_id:'request',message:task.message})).toThrow('云端模式')
  })
  it('cancels a Loop that is still starting and disposes its worker',async()=>{
    const f=fixture('startup'),task=f.submit();await vi.waitFor(()=>expect(f.started()).toBe(1))
    f.service.control(user,'agent','chat',task.id,{type:'cancel',request_id:'stop'})
    await vi.waitFor(()=>expect(f.view().task?.state).toBe('cancelled'));expect(f.disposed()).toBeGreaterThan(0)
  })
  it('does not reap a different live Loop owner and requires review after owner lease expiry',async()=>{
    const f=fixture('waiting'),task=f.submit();await vi.waitFor(()=>expect(f.started()).toBe(1))
    expect(reapRunsOrphanedByRestart()).toBe(0)
    getRawDatabase().prepare('UPDATE remote_tool_runs SET owner_lease=0 WHERE run_id=?').run(task.id)
    expect(reapRunsOrphanedByRestart()).toBe(1)
    expect(()=>f.submit('before-refresh')).toThrow('检查上次操作')
    expect(new CloudLoopTaskService().view(user,'agent','chat').task).toMatchObject({state:'interrupted',requires_review:true})
    expect(()=>f.submit('new-request')).toThrow('检查上次操作')
    f.service.control(user,'agent','chat',task.id,{type:'review',request_id:'reviewed'})
    expect(f.view().task?.requires_review).toBe(false)
    await vi.waitFor(()=>expect(f.disposed()).toBeGreaterThan(0));expect(f.started()).toBe(1)
  })
  it('validates model ownership, user, organization and exact session control',()=>{
    const f=fixture('waiting')
    expect(()=>f.service.configure(user,'agent','chat',{provider_id:'missing',model:'fixture'})).toThrow('模型服务不可用')
    expect(()=>f.service.view({...user,username:'other'},'agent','chat')).toThrow('不存在')
    expect(()=>f.service.view({...user,__jwtPayload:{org_id:'other'}} as any,'agent','chat')).toThrow('不存在')
    const task=f.submit()
    expect(()=>f.service.control(user,'agent','other-session',task.id,{type:'cancel',request_id:'stop'})).toThrow('不存在')
    expect(()=>f.service.configure(user,'agent','chat',{provider_id:'provider',model:'fixture'})).toThrow('停止当前')
  })
  it('does not silently run offline or fall back to the cloud filesystem',()=>{
    const f=fixture();getRawDatabase().prepare("UPDATE desktop_execution_nodes SET heartbeat_at='2000-01-01'").run()
    expect(()=>f.submit()).toThrow('在线 App')
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({n:0});expect(f.started()).toBe(0)
  })
  it('retains a Hub session task and its device binding after the device goes offline mid-run',async()=>{
    const root=mkdtempSync(join(tmpdir(),'ax-hub-device-'))
    vi.stubEnv('SYNBEAT_WORKSPACE_DIR',root)
    try {
      const {session}=new HubConversationService().create(user,'agent',{request_id:'hub-session'})
      const f=fixture('tool',session.id),raw=getRawDatabase(),queue=new RemoteToolQueueService()
      expect(()=>f.submit()).toThrow('允许云端智能体')
      queue.bind(user,node,{agent_id:'agent',session_id:session.id,enabled:true,read_only:false,consent_id:'hub-consent',workspace_ref:'opaque',workspace_name:'Fixture'})
      const task=f.submit()
      await vi.waitFor(()=>expect(queue.poll(user,node,{version:1,active:[],busyAgents:[]})[0]?.call).toBeDefined())
      raw.prepare("UPDATE desktop_execution_nodes SET heartbeat_at='2000-01-01' WHERE id=?").run(node.id)
      await vi.waitFor(()=>expect(f.view().task).toMatchObject({id:task.id,state:'interrupted',requires_review:true,execution_target:'device'}),{timeout:5000})
      expect(f.view().binding).toMatchObject({node_id:node.id,consent_id:'hub-consent',online:false,execution_target:'device'})
      expect(f.submit().id).toBe(task.id)
      expect(()=>f.submit('second-task')).toThrow('检查上次操作')
      expect(raw.prepare('SELECT COUNT(*) AS n FROM runs WHERE session_id=?').get(session.id)).toEqual({n:1})
      expect(raw.prepare('SELECT COUNT(*) AS n FROM sandbox_instances').get()).toEqual({n:0})
    } finally {
      await stopCloudToolTasks()
      vi.unstubAllEnvs()
      rmSync(root,{recursive:true,force:true})
    }
  })
  it('does not reuse a prior local-loop request ID after changing execution mode',()=>{
    const f=fixture()
    getRawDatabase().prepare("INSERT INTO private_execution_tasks(id,organization_id,user_id,agent_id,session_id,node_id,consent_id,workspace_ref,request_id,message,state,created_at) VALUES ('local-prior','org',?,'agent','chat','node','old-consent','opaque','prior-local','old task','completed',?)").run(user.id,new Date().toISOString())
    expect(()=>f.submit('prior-local')).toThrow('本机模式')
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({n:0})
  })
})

describe('Hub private Agent memory',()=>{
  function memoryFixture(){
    const task=fixture('waiting').submit(),service=new AgentMemoryService(),controller=new AbortController()
    let n=0,readOnly=false,revoked=false
    const invoke=(value:unknown,callId='memory-'+(++n))=>service.invoke(user,'agent','chat',task.id,callId,{scope:'agent',...(value as object)},{signal:controller.signal,validate:()=>{if(revoked)throw new Error('revoked');return {readOnly}}})
    return {service,task,invoke,controller,readOnly:()=>{readOnly=true},revoke:()=>{revoked=true}}
  }
  it('shares one Agent document between management and tools',()=>{
    const f=memoryFixture()
    expect(f.invoke({action:'remember',content:'Reports lead with conclusions'})).toMatchObject({status:'saved',version:1,scope:'agent'})
    const view=f.service.view(user,'agent')
    expect(view.content).toContain('Reports lead with conclusions')
    f.service.update(user,'agent',{content:'- Edited in management',expected_version:view.version})
    expect(f.invoke({action:'recall'}).content).toContain('Edited in management')
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM agent_memories').get()).toEqual({n:1})
  })
  it('deduplicates exact calls, rejects rewritten IDs and protects corrections/forget with versions',()=>{
    const f=memoryFixture(),value={action:'remember',content:'Concise reports'}
    expect(f.invoke(value,'same-call')).toMatchObject({version:1})
    expect(f.invoke(value,'same-call')).toMatchObject({version:1})
    expect(()=>f.invoke({...value,content:'Changed'},'same-call')).toThrow('标识不能改写')
    expect(()=>f.invoke({action:'forget',old_text:'Concise reports',expected_version:0})).toThrow('记忆已变化')
    expect(f.invoke({action:'remember',old_text:'Concise reports',content:'Brief reports',expected_version:'1'})).toMatchObject({version:2})
    expect(f.invoke({action:'forget',old_text:'Brief reports',expected_version:2})).toMatchObject({status:'saved',version:3})
    expect(f.service.view(user,'agent').content).not.toContain('Brief reports')
  })
  it('keeps recall in read-only runs and blocks writes after cancellation or revocation',()=>{
    const f=memoryFixture();f.readOnly()
    expect(f.invoke({action:'recall'})).toMatchObject({status:'recalled'})
    expect(()=>f.invoke({action:'remember',content:'Cannot save'})).toThrow('只读')
    f.revoke();expect(()=>f.invoke({action:'recall'})).toThrow('revoked')
    f.controller.abort()
    expect(()=>f.invoke({action:'remember',content:'Aborted'})).toThrow()
  })
  it('rejects memory callbacks after the owning task has ended',()=>{
    const f=memoryFixture();getRawDatabase().prepare("UPDATE cloud_tool_tasks SET state='cancelled' WHERE id=?").run(f.task.id)
    expect(()=>f.invoke({action:'remember',content:'Too late'})).toThrow('任务已结束')
  })
  it('refuses secrets and foreign identity/scope inputs, and isolates owners and organizations',()=>{
    const f=memoryFixture()
    expect(()=>f.invoke({action:'remember',content:'api_key=fixturesecret123'})).toThrow('密钥')
    expect(()=>f.invoke({action:'recall',agent_id:'other'})).toThrow()
    expect(()=>f.invoke({action:'recall',scope:'group'})).toThrow()
    expect(()=>f.service.view({...user,username:'other'},'agent')).toThrow('不存在')
    expect(()=>f.service.view({...user,__jwtPayload:{org_id:'other'}} as any,'agent')).toThrow('不存在')
    expect(()=>f.service.view(user,'another-agent')).toThrow('不存在')
  })
})


it('persists private child cards as ordinary tool history and settles cancellation without a child terminal event',async()=>{
  let release!:()=>void
  const result=new Promise<any>(resolve=>{release=()=>resolve({outputText:'',error:'cancelled'})})
  const service=new CloudLoopTaskService(()=>({createSession:async()=>({type:'pi',id:'native'}),submit:()=>({runId:'child-run',result,cancel:async()=>release(),events:(async function*(){
    yield {type:'subagent_started',runId:'child-run',source:'pi',subagentId:'child',label:'检查',task:'核对结果',mode:'foreground'}
    yield {type:'subagent_event',runId:'child-run',source:'pi',subagentId:'child',event:{type:'text_delta',delta:'发现',partial:'发现'}}
  })()}),closeSession:async()=>{}} as unknown as RuntimeDriver))
  const task=service.submit(user,'agent','chat',{request_id:'child-history',message:'delegate'})
  await vi.waitFor(()=>expect(getRawDatabase().prepare("SELECT content FROM messages WHERE run_id=? AND role='toolCall'").get(task.id)).toMatchObject({content:JSON.stringify({label:'检查',task:'核对结果'})}))
  await service.control(user,'agent','chat',task.id,{type:'cancel',request_id:'cancel-child'})
  await vi.waitFor(()=>expect(service.view(user,'agent','chat').task?.state).toBe('cancelled'))
  const rows=getRawDatabase().prepare('SELECT * FROM messages WHERE run_id=? ORDER BY id').all(task.id) as any[]
  expect(rows.filter(row=>row.role==='toolCall')).toHaveLength(1)
  expect(rows.find(row=>row.role==='toolResult')).toMatchObject({tool_name:'subagent',tool_call_id:'child',is_error:1})
  expect(rows.find(row=>row.role==='toolResult').content).toContain('用户已中断')
  const stored=getRawDatabase().prepare('SELECT * FROM cloud_tool_tasks WHERE id=?').get(task.id) as any
  expect(projectPrivateSubagentHistory(rows,[stored])).toEqual(rows)
  const withoutChildren=rows.filter(row=>!row.tool_call_id)
  const restored=projectPrivateSubagentHistory(withoutChildren,[stored])
  expect(restored.filter(row=>row.tool_call_id==='child')).toHaveLength(2)
  expect(restored.find(row=>row.role==='toolResult')).toMatchObject({is_error:true,content:rows.find(row=>row.role==='toolResult').content})
})

it('drains a child receipt delivered after parent cancellation before sealing the interrupted run',async()=>{
  let cancel!:()=>void
  const cancelled=new Promise<void>(resolve=>{cancel=resolve})
  const service=new CloudLoopTaskService(()=>({
    createSession:async()=>({type:'pi',id:'native'}),
    submit:()=>({runId:'parent',cancel:async()=>cancel(),result:cancelled.then(()=>{throw new Error('cancelled')}),events:(async function*(){
      yield {type:'subagent_started',runId:'parent',source:'pi',subagentId:'child',label:'检查',task:'获取结果',mode:'foreground'}
      await cancelled
      await new Promise(resolve=>setTimeout(resolve,20))
      yield {type:'subagent_completed',runId:'parent',source:'pi',subagentId:'child',output:'最后一次查询的结果'}
    })()}),
  } as unknown as RuntimeDriver))
  const task=service.submit(user,'agent','chat',{request_id:'late-child',message:'delegate'})
  const db=getRawDatabase()
  await vi.waitFor(()=>expect(db.prepare("SELECT 1 FROM messages WHERE run_id=? AND tool_call_id='child'").get(task.id)).toBeDefined())
  db.prepare('UPDATE remote_tool_runs SET deadline_at=? WHERE run_id=?').run(Date.now()-1,task.id)
  expect(service.view(user,'agent','chat').task?.state).toBe('running')
  await vi.waitFor(()=>expect(service.view(user,'agent','chat').task?.state).toBe('interrupted'))
  expect(db.prepare("SELECT content,is_error FROM messages WHERE run_id=? AND role='toolResult'").all(task.id)).toEqual([{content:'最后一次查询的结果',is_error:0}])
})
