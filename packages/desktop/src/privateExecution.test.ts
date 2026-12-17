import { hubSessionFixture, claimHubTaskFixture } from './hubSessionFixture.js'
import{afterEach,describe,expect,it,vi}from'vitest'
import{PassThrough,Writable}from'node:stream'
import{mkdtempSync,realpathSync,rmSync,writeFileSync}from'node:fs'
import{createHash}from'node:crypto'
import type{WorkAssistantDelegation}from'@synbeat/types'
import{tmpdir}from'node:os'
import{join}from'node:path'
import{DesktopPrivateData}from'./privateData.js'
import type{ExecutorCommand,ExecutorEvent}from'@synbeat/types'
import type{LocalExecutionFactory,LocalExecutionInput}from'./nativeExecution.js'
const services:DesktopPrivateData[]=[],roots:string[]=[]
function fixture(options:{renewable?:boolean;ackRenewal?:boolean;earlyDelivery?:boolean;deferDelivery?:boolean;manual?:boolean;warm?:boolean;timeoutMs?:number;factory?:LocalExecutionFactory;readHub?:(path:string)=>Promise<Response>;onSubmit?:(input:LocalExecutionInput)=>void}={}){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-exec-test-')));roots.push(root)
 const commands:ExecutorCommand[]=[],inputs:LocalExecutionInput[]=[]
 let emit:(event:ExecutorEvent)=>void=()=>{},exit:()=>void=()=>{}
 const cleanup=vi.fn(async()=>{})
 const releases:boolean[]=[]
 const factory:LocalExecutionFactory=options.factory|| (async input=>{
  inputs.push(input)
  const stdout=new PassThrough(),stderr=new PassThrough()
  let resolve!:(value:{exitCode:number;signal:null})=>void,closed=false
  const wait=new Promise<{exitCode:number;signal:null}>(r=>{resolve=r})
  emit=event=>stdout.write(JSON.stringify(event)+'\n')
  exit=()=>{if(closed)return;closed=true;stdout.end();stderr.end();resolve({exitCode:0,signal:null})}
  const stdin=new Writable({write(chunk,_encoding,callback){
   const command=JSON.parse(chunk.toString())as ExecutorCommand;commands.push(command)
   if(command.type==='initialize')queueMicrotask(()=>emit({type:'ready',runId:input.runId,runtimeSession:{type:'pi',id:'native'}}))
   if(command.type==='submit'&&!options.manual)queueMicrotask(()=>{
    options.onSubmit?.(input)
    emit({type:'agent_event',event:{type:'text_delta',runId:'native',source:'pi',delta:'done',partial:'done'}})
    emit({type:'result',result:{outputText:'done'},runtimeSession:{type:'pi',id:'native'}})
   })
   if(command.type==='message')queueMicrotask(()=>{if(options.earlyDelivery)emit({type:'agent_event',event:{type:'message.delivered',runId:'native',source:'pi',message:command.message,mode:command.mode}});emit({type:'message_ack',requestId:command.requestId,accepted:true});if(options.manual&&!options.deferDelivery){if(!options.earlyDelivery)emit({type:'agent_event',event:{type:'message.delivered',runId:'native',source:'pi',message:command.message,mode:command.mode}});emit({type:'agent_event',event:{type:'text_delta',runId:'native',source:'pi',delta:'插话后输出',partial:'插话后输出'}})}})
   if(command.type==='renew'&&options.ackRenewal!==false)queueMicrotask(()=>emit({type:'renewed',runId:input.runId,expiresAt:command.grant.payload.expiresAt}))
   if(command.type==='shutdown')queueMicrotask(exit)
   callback()
  }})
  return{process:{stdin,stdout,stderr,wait,stop:async()=>exit()},...(options.renewable?{renew:()=>({type:'renew' as const,grant:{payload:{runId:input.runId,expiresAt:new Date(Date.now()+600000).toISOString()}} as any})}:{}),release:options.warm?async reuse=>{releases.push(reuse);if(!reuse)exit();return reuse}:undefined,initialize:{type:'initialize',keepAlive:options.warm,grant:{payload:{runId:input.runId,expiresAt:new Date(Date.now()+(options.timeoutMs||600000)).toISOString()}as any,payloadDigest:'fixture',signature:'fixture'},agent:{name:'fixture',llmProvider:'fixture',llmModel:'fixture',harnessConfig:{}}},cleanup}
 })
 const service=new DesktopPrivateData({stateRoot:join(root,'profile'),filesRoot:join(root,'files'),user:{user_id:'a',username:'a',organization_id:'org',role:'user',membership_role:'member',email:''},readHub:options.readHub|| (async()=>Response.json({items:[]})),execution:factory});services.push(service)
 const call=async(path:string,method='GET',input?:unknown)=>{
 const agent=path.split('/')[5],session=path.split('/')[7]
 if(method==='GET'&&path.endsWith('/messages'))return Response.json({items:service.store.messages(agent,session)})
 if(method==='GET'&&path.endsWith('/runs'))return Response.json({items:service.store.runs(agent,session).map(r=>({...r,progress:(service as any).execution.progress(r.run_id)}))})
 if(path.endsWith('/submit')&&method==='POST'){
  const id=path.split('/')[5],sid=path.split('/')[7],v=input as any,profile=service.store.profile(id)
  const runId=claimHubTaskFixture(service.store,id,sid,v.message)
  const response=(service as any).execution.submit({profile,sessionId:sid,deviceId:'fixture',organizationId:'org',userId:'a',query:v.message,history:service.store.history(id,sid),workspaceId:v.workspace_id,workspace:(service as any).files.executionRoot(v.workspace_id),readOnly:false,permissionMode:'request',systemPrompt:'private instructions',skills:[]},undefined,{runId,memory:{prompt:'',invoke:async()=>({scope:'agent',status:'recalled',version:0,content:'',message:''})}})
  service.store.conversationSynced(sid,runId)
  return response
 }const r=await service.handle(new Request('synbeat://team'+path,{method,...(input?{headers:{'Content-Type':'application/json'},body:JSON.stringify(input)}:{})}));if(!r)throw new Error('Proxy fallback');return r}
 const setup=async()=>{const a=await(await call('/api/desktop/private/agents','POST',{name:'Agent',harness_config:{systemPrompt:'private instructions'}})).json()as any;const base=`/api/desktop/private/agents/${a.id}`;const s=hubSessionFixture(service.store,a.id);return{agent:a,session:s,base}}
 return{service,call,setup,commands,inputs,cleanup,releases,emit:(e:ExecutorEvent)=>emit(e),exit:()=>exit()}
}
afterEach(async()=>{vi.useRealTimers();for(const service of services.splice(0))await service.close();for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true})})
describe('private execution lifecycle',()=>{
 it('sends heartbeats and snapshots the current compaction phase during a quiet provider request',async()=>{
  vi.useFakeTimers()
  const f=fixture({manual:true}),{base,agent,session}=await f.setup()
  const response=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'long compaction',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(f.commands.some(command=>command.type==='submit')).toBe(true))
  f.emit({type:'agent_event',event:{type:'context_compaction.started',runId:'native',source:'pi',reason:'threshold'}})
  await vi.advanceTimersByTimeAsync(60000)
  const runs=await(await f.call(`${base}/sessions/${session.id}/runs`)).json() as any
  expect(runs.items[0].progress.phase).toBe('compacting')
  f.emit({type:'agent_event',event:{type:'context_compaction.completed',runId:'native',source:'pi',reason:'threshold',summary:'summary',tokensBefore:60000,estimatedTokensAfter:30000}})
  f.emit({type:'result',result:{outputText:'done'},runtimeSession:{type:'pi',id:'native'}})
  const stream=await response.text()
  expect(stream.split('event: run.heartbeat').length).toBeGreaterThan(4)
  expect(stream).toContain('event: context_compaction.started')
  const next=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'next',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(f.inputs).toHaveLength(2))
  expect(JSON.stringify(f.inputs[1].history)).not.toContain('context_compaction')
  f.emit({type:'result',result:{outputText:'done'},runtimeSession:{type:'pi',id:'native'}});await next.text()
 })

 it('continues beyond ten minutes with acknowledged owner lease renewals',async()=>{
  vi.useFakeTimers()
  const f=fixture({manual:true,renewable:true}),{base,agent,session}=await f.setup()
  const response=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'long task',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(f.commands.some(command=>command.type==='submit')).toBe(true))
  await vi.advanceTimersByTimeAsync(20*60*1000)
  expect(f.commands.filter(command=>command.type==='renew').length).toBeGreaterThan(5)
  expect(f.cleanup).not.toHaveBeenCalled()
  f.emit({type:'result',result:{outputText:'long task done'},runtimeSession:{type:'pi',id:'native'}})
  expect(await response.text()).toContain('event: run.completed')
 })
 it('stops at the existing lease deadline if renewal is not acknowledged',async()=>{
  vi.useFakeTimers()
  const f=fixture({manual:true,renewable:true,ackRenewal:false}),{base,agent,session}=await f.setup()
  const response=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'lost executor',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(f.commands.some(command=>command.type==='submit')).toBe(true))
  await vi.advanceTimersByTimeAsync(11*60*1000)
  expect(await response.text()).toContain('授权未能续期')
 })

 it('removes only a failed response buffer on model retry and keeps completed tool evidence',async()=>{
  const f=fixture({manual:true}),{base,agent,session}=await f.setup()
  const response=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'retry fixture',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(f.commands.some(command=>command.type==='submit')).toBe(true))
  const event=(event:any)=>f.emit({type:'agent_event',event:{runId:'native',source:'pi',...event}})
  event({type:'text_delta',delta:'prior action',partial:'prior action'})
  event({type:'tool_call',toolCallId:'read-1',toolName:'read',arguments:'{}'})
  event({type:'tool_result',toolCallId:'read-1',toolName:'read',content:'completed evidence',isError:false})
  event({type:'reasoning_delta',delta:'bad thinking',partial:'bad thinking'})
  event({type:'text_delta',delta:'incomplete',partial:'incomplete'})
  event({type:'model_retry',state:'retrying',attempt:1,maxAttempts:3,discardTextChars:10,discardReasoningChars:12})
  event({type:'text_delta',delta:'recovered answer',partial:'recovered answer'})
  event({type:'model_retry',state:'recovered',attempt:1})
  event({type:'run.completed',finalText:'recovered answer'})
  f.emit({type:'result',result:{outputText:'prior actionrecovered answer'},runtimeSession:{type:'pi',id:'native'}})
  expect(await response.text()).toContain('event: run.completed')
  const rows=(await(await f.call(`${base}/sessions/${session.id}/messages`)).json() as any).items
  expect(rows.some((row:any)=>row.content==='completed evidence')).toBe(true)
  expect(rows.some((row:any)=>row.content==='incomplete'||row.content==='bad thinking')).toBe(false)
  expect(rows.some((row:any)=>row.role==='assistant'&&row.content==='recovered answer')).toBe(true)
 })

 it('queues steering without splitting the current action until Pi consumes it',async()=>{
  const f=fixture({manual:true,deferDelivery:true}),{base,agent,session}=await f.setup()
  const response=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'start',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(f.commands.some(command=>command.type==='submit')).toBe(true))
  const runId=f.inputs[0].runId
  expect((await f.call(`${base}/sessions/${session.id}/steer/${runId}`,'POST',{instruction:'new direction',request_id:'client-steer-request'})).status).toBe(200)
  expect(f.commands.find(command=>command.type==='message')).toMatchObject({requestId:'client-steer-request'})
  f.emit({type:'agent_event',event:{type:'text_delta',source:'pi',runId:'native',delta:'old action finishes',partial:'old action finishes'}})
  let rows=(await(await f.call(`${base}/sessions/${session.id}/messages`)).json() as any).items
  expect(rows.some((row:any)=>row.role==='userQueued')).toBe(true)
  expect(rows.some((row:any)=>row.role==='segmentBoundary')).toBe(false)
  f.emit({type:'agent_event',event:{type:'message.delivered',source:'pi',runId:'native',message:'new direction',mode:'steer'}})
  f.emit({type:'agent_event',event:{type:'text_delta',source:'pi',runId:'native',delta:'new response',partial:'new response'}})
  f.emit({type:'result',result:{outputText:'new response'},runtimeSession:{type:'pi',id:'native'}})
  const stream=await response.text()
  expect(stream.indexOf('event: message.queued')).toBeLessThan(stream.indexOf('old action finishes'))
  expect(stream).toContain('"request_id":"client-steer-request"')
  expect(stream.indexOf('old action finishes')).toBeLessThan(stream.indexOf('event: message.accepted'))
  rows=(await(await f.call(`${base}/sessions/${session.id}/messages`)).json() as any).items
  expect(rows.findIndex((row:any)=>row.content==='old action finishes')).toBeLessThan(rows.findIndex((row:any)=>row.role==='user'&&row.content==='new direction'))
 })

 it.each(['text_delta','reasoning_delta'] as const)('keeps long %s streams with cumulative prefixes within the logical output budget',async(type)=>{
  const f=fixture({manual:true}),{base,agent,session}=await f.setup()
  const response=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'long reasoning',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(f.commands.some(command=>command.type==='submit')).toBe(true))
  let partial='',rawBytes=0
  for(let i=0;i<7000;i++){
   partial+='a'
   const event:ExecutorEvent={type:'agent_event',event:{type,runId:'native',source:'pi',delta:'a',partial}}
   rawBytes+=Buffer.byteLength(JSON.stringify(event));f.emit(event)
  }
  expect(rawBytes).toBeGreaterThan(8*1024*1024)
  f.emit({type:'result',result:{outputText:'done'},runtimeSession:{type:'pi',id:'native'}})
  const stream=await response.text()
  expect(stream).toContain('event: run.completed')
  expect(stream).not.toContain('智能体执行通道异常')
  const history=await(await f.call(`${base}/sessions/${session.id}/messages`)).json() as any
  expect(history.items.find((row:any)=>row.role===(type==='reasoning_delta'?'reasoning':'assistant'))?.content).toBe(partial)
 })

 it.each([false,true])('delivers local steering with an acknowledgement and persists the user message (early consumption: %s)',async(earlyDelivery)=>{
  const review=vi.fn(async()=>Response.json({choices:[{message:{content:'{"memories":[]}'}}]}))
  const f=fixture({manual:true,earlyDelivery}),{base,agent,session}=await f.setup()
  const response=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'hello',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(f.commands.some(command=>command.type==='submit')).toBe(true))
  const runId=f.inputs[0].runId
  expect(await(await f.call('/api/desktop/private/activity')).json()).toMatchObject({items:[{agent_id:agent.id,session_id:session.id,run_id:runId}]})
  f.emit({type:'agent_event',event:{type:'text_delta',runId:'native',source:'pi',delta:'插话前输出',partial:'插话前输出'}})
  expect((await f.call(`${base}/sessions/${session.id}/steer/${runId}`,'POST',{instruction:'先处理第二项'})).status).toBe(200)
  expect(f.commands).toContainEqual(expect.objectContaining({type:'message',mode:'steer',message:'先处理第二项'}))
  const messages=await(await f.call(`${base}/sessions/${session.id}/messages`)).json()as any
  expect(messages.items).toContainEqual(expect.objectContaining({role:'user',content:'先处理第二项'}))
  const before=messages.items.findIndex((row:any)=>row.content==='插话前输出'),boundary=messages.items.findIndex((row:any)=>row.role==='segmentBoundary'),user=messages.items.findIndex((row:any)=>row.content==='先处理第二项')
  expect(before).toBeLessThan(boundary);expect(boundary).toBeLessThan(user)
  expect((await f.call(`${base}/sessions/${session.id}/steer/stale`,'POST',{instruction:'stale'})).status).toBe(409)
  expect((await f.call(`${base}/sessions/${session.id}/steer/${runId}`,'POST',{instruction:'不要记住本轮内容'})).status).toBe(200)
  f.emit({type:'result',result:{outputText:'done'},runtimeSession:{type:'pi',id:'native'}})
  const stream=await response.text()
  expect(stream.indexOf('插话前输出')).toBeLessThan(stream.indexOf('event: message.accepted'))
  expect(stream.indexOf('event: message.accepted')).toBeLessThan(stream.indexOf('插话后输出'))
  const next=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'继续',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(f.inputs).toHaveLength(2))
  expect(JSON.stringify(f.inputs[1].history)).not.toContain('request_id')
  expect(JSON.stringify(f.inputs[1].history)).toContain('先处理第二项')
  f.emit({type:'result',result:{outputText:'done'},runtimeSession:{type:'pi',id:'native'}})
  await next.text()
 })

 it('persists the explicit final answer for reload without adding it to model history',async()=>{
  const f=fixture({manual:true}),{base,agent,session}=await f.setup()
  const response=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'hello',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(f.inputs).toHaveLength(1))
  f.emit({type:'agent_event',event:{type:'text_delta',runId:'native',source:'pi',delta:'commentary\nanswer',partial:'commentary\nanswer'}})
  f.emit({type:'agent_event',event:{type:'run.completed',runId:'native',source:'pi',finalText:'answer'}})
  f.emit({type:'result',result:{outputText:'commentary\nanswer'},runtimeSession:{type:'pi',id:'native'}})
  const streamed=await response.text()
  expect(streamed).toContain('"finalText":"answer"')
  expect(streamed).toMatch(/"duration_ms":\d+/)
  const rows=await(await f.call(`${base}/sessions/${session.id}/messages`)).json()as any
  expect(rows.messages||rows.items||rows).toEqual(expect.arrayContaining([expect.objectContaining({role:'finalAnswer',content:'answer'})]))
  const next=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'next',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(f.inputs).toHaveLength(2))
  expect(f.inputs[1].history?.some(row=>JSON.stringify(row.content)===JSON.stringify([{type:'text',text:'answer'}]))).toBe(false)
  f.emit({type:'result',result:{outputText:'next'},runtimeSession:{type:'pi',id:'native'}})
  await next.text()
 })

 it('persists the user and assistant turn and reuses that history for the next process',async()=>{
  const f=fixture(),{base,agent,session}=await f.setup()
  const send=()=>f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'hello',workspace_id:`local-agent:${agent.id}`})
  expect(await(await send()).text()).toContain('event: run.completed')
  expect(await(await f.call(`${base}/sessions/${session.id}/messages`)).json()).toMatchObject({items:[{role:'user',content:'hello'},{role:'assistant',content:'done'}]})
  expect(await(await send()).text()).toContain('event: run.completed')
  expect(f.inputs[1].history).toEqual([{role:'user',content:[{type:'text',text:'hello'}]},{role:'assistant',content:[{type:'text',text:'done'}]}])
  expect(f.cleanup).toHaveBeenCalledTimes(2)
 })
 it('stores provider reasoning before the answer and records host-clock startup phases once',async()=>{
  const f=fixture({manual:true}),{base,agent,session}=await f.setup()
  const response=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'work',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(f.commands.some(c=>c.type==='submit')).toBe(true))
  const runId=f.inputs[0].runId
  for(const phase of ['native_ready','model_request','model_activity'] as const)f.emit({type:'agent_event',event:{type:'runtime.timing',runId,source:'pi',phase,elapsedMs:10}})
  f.emit({type:'agent_event',event:{type:'reasoning_delta',runId,source:'pi',delta:'fixture reasoning',partial:'fixture reasoning'}})
  f.emit({type:'agent_event',event:{type:'text_delta',runId,source:'pi',delta:'answer',partial:'answer'}})
  f.emit({type:'result',result:{outputText:'answer'},runtimeSession:{type:'pi',id:'native'}})
  const stream=await response.text()
  expect(stream).toContain('event: reasoning_delta')
  expect((await(await f.call(`${base}/sessions/${session.id}/messages`)).json()as any).items.map((r:any)=>r.role)).toEqual(['user','reasoning','assistant'])
  const {timings}=((await(await f.call(`${base}/sessions/${session.id}/runs`)).json()as any).items[0])
  expect(Object.keys(timings).sort()).toEqual(['cleanup_done','executor_ready','factory_ready','first_text','model_activity','model_request','native_ready','result'].sort())
  expect(timings.factory_ready).toBeLessThanOrEqual(timings.executor_ready)
  expect(timings.model_request).toBeLessThanOrEqual(timings.model_activity)
  expect(timings.first_text).toBeLessThanOrEqual(timings.cleanup_done)
 })
 it('waits for native per-turn cleanup before returning a resident environment',async()=>{
  const f=fixture({manual:true,warm:true}),{base,agent,session}=await f.setup()
  const response=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'work',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(f.commands.some(c=>c.type==='submit')).toBe(true))
  f.emit({type:'result',result:{outputText:'done'},runtimeSession:{type:'pi',id:'native'}})
  expect(f.releases).toEqual([])
  expect((await f.call(base,'PATCH',{name:'blocked'})).status).toBe(409)
  f.emit({type:'status',state:'completed'})
  expect(await response.text()).toContain('event: run.completed')
  expect(f.releases).toEqual([true])
  f.exit()
 })
 it.each(['bash','memory','custom-tool'])('retains an environment after a completed %s call',async toolName=>{
  const f=fixture({manual:true,warm:true}),{base,agent,session}=await f.setup()
  const response=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'work',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(f.commands.some(c=>c.type==='submit')).toBe(true))
  f.emit({type:'agent_event',event:{type:'tool_call',runId:'native',source:'pi',toolCallId:'tool',toolName,arguments:'{}'}})
  f.emit({type:'agent_event',event:{type:'tool_result',runId:'native',source:'pi',toolCallId:'tool',toolName,content:'done',isError:false}})
  f.emit({type:'result',result:{outputText:'done'},runtimeSession:{type:'pi',id:'native'}})
  f.emit({type:'status',state:'completed'})
  expect(await response.text()).toContain('event: run.completed')
  expect(f.releases).toEqual([true])
  f.exit()
 })
 it.each(['read','bash'])('retires an environment when a %s result is missing at completion',async toolName=>{
  const f=fixture({manual:true,warm:true}),{base,agent,session}=await f.setup()
  const response=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'work',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(f.commands.some(c=>c.type==='submit')).toBe(true))
  f.emit({type:'agent_event',event:{type:'tool_call',runId:'native',source:'pi',toolCallId:'tool',toolName,arguments:'{}'}})
  f.emit({type:'result',result:{outputText:'done'},runtimeSession:{type:'pi',id:'native'}})
  f.emit({type:'status',state:'completed'})
  await response.text()
  expect(f.releases).toEqual([false])
 })
 it('enforces an independent deadline for a warm turn and retires it',async()=>{
  const f=fixture({manual:true,warm:true,timeoutMs:30}),{base,agent,session}=await f.setup()
  const response=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'work',workspace_id:`local-agent:${agent.id}`})
  const stream=await response.text()
  expect(stream).toContain('event: run.failed');expect(stream).toContain('执行超时')
  expect(f.releases).toEqual([false])
 })
 it('cancels provider preparation before a native process has been created',async()=>{
  let captured:LocalExecutionInput|undefined
  const f=fixture({factory:async input=>{captured=input;return new Promise((_resolve,reject)=>input.signal!.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true}))}})
  const {base,agent,session}=await f.setup()
  const response=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'work',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(captured).toBeDefined())
  expect((await f.call(`${base}/sessions/${session.id}/abort/${captured!.runId}`,'POST',{})).status).toBe(200)
  expect(captured!.signal!.aborted).toBe(true)
  expect(await response.text()).toContain('event: run.cancelled')
 })
 it('rejects post-result Agent events rather than returning a dirty channel to the pool',async()=>{
  const f=fixture({manual:true,warm:true}),{base,agent,session}=await f.setup()
  const response=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'work',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(f.commands.some(c=>c.type==='submit')).toBe(true))
  f.emit({type:'result',result:{outputText:'done'},runtimeSession:{type:'pi',id:'native'}})
  f.emit({type:'agent_event',event:{type:'text_delta',runId:'old',source:'pi',delta:'late',partial:'late'}})
  expect(await response.text()).toContain('event: run.failed')
  expect(f.releases).toEqual([false])
 })
 it('rejects concurrent Agent runs and deletes while execution is active',async()=>{
  const f=fixture({manual:true}),{base,agent,session}=await f.setup(),path=`${base}/sessions/${session.id}/submit`,body={message:'work',workspace_id:`local-agent:${agent.id}`}
  const active=await f.call(path,'POST',body)
  await vi.waitFor(()=>expect(f.inputs).toHaveLength(1))
  await expect(f.call(path,'POST',body)).rejects.toThrow('正在执行')
  expect((await f.call(base,'DELETE')).status).toBe(409)
  expect((await f.call(`${base}/sessions/${session.id}`,'DELETE')).status).toBe(409)
  f.exit();await active.text()
 })
 it('binds approvals to the selected session and exact action, then removes them after decision',async()=>{
  const f=fixture({manual:true}),{base,agent,session}=await f.setup()
  const active=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'work',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(f.commands.some(c=>c.type==='submit')).toBe(true))
  f.emit({type:'approval_request',request:{id:'approval',sessionId:session.id,actionDigest:'exact-action',toolName:'write',toolInput:{path:'report.md'},severity:'medium',summary:'Write report',createdAt:Date.now(),timeoutMs:60_000}})
  await vi.waitFor(async()=>expect((await(await f.call(`${base}/sessions/${session.id}/approvals`)).json()as any).items).toHaveLength(1))
  expect((await f.call(`${base}/sessions/other/approvals/approval`,'POST',{decision:'approved',action_digest:'exact-action'})).status).toBe(404)
  expect((await f.call(`${base}/sessions/${session.id}/approvals/approval`,'POST',{decision:'approved',action_digest:'exact-action'})).status).toBe(200)
  expect(f.commands).toContainEqual({type:'approval_decision',requestId:'approval',actionDigest:'exact-action',decision:'approved'})
  expect((await f.call(`${base}/sessions/${session.id}/approvals/approval`,'POST',{decision:'approved',action_digest:'exact-action'})).status).toBe(404)
  f.exit();await active.text()
 })
 it('cancels the correct run and ignores late completion',async()=>{
  const f=fixture({manual:true}),{base,agent,session}=await f.setup()
  const active=await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'work',workspace_id:`local-agent:${agent.id}`})
  await vi.waitFor(()=>expect(f.commands.some(c=>c.type==='submit')).toBe(true))
  const runId=f.inputs[0].runId
  expect((await f.call(`${base}/sessions/${session.id}/abort/not-mine`,'POST',{})).status).toBe(404)
  expect((await f.call(`${base}/sessions/${session.id}/abort/${runId}`,'POST',{})).status).toBe(200)
  expect(await active.text()).toContain('event: run.cancelled')
  expect((await(await f.call(`${base}/sessions/${session.id}/runs`)).json()as any).items[0].state).toBe('cancelled')
 })
 it('records launch failures without falling back to the Hub',async()=>{
  const f=fixture({factory:async()=>{throw new Error('launch failed')}}),{base,agent,session}=await f.setup()
  const result=await(await f.call(`${base}/sessions/${session.id}/submit`,'POST',{message:'work',workspace_id:`local-agent:${agent.id}`})).text()
  expect(result).toContain('event: run.failed')
  expect((await(await f.call(`${base}/sessions/${session.id}/runs`)).json()as any).items[0].state).toBe('failed')
 })
})
