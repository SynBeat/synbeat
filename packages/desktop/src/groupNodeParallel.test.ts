import {describe,it,expect,vi} from 'vitest'
import {mkdtempSync,realpathSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {PassThrough,Writable} from 'node:stream'
import {generateKeyPairSync,createHash} from 'node:crypto'
import {signRunGrant} from '@synbeat/security'
import {localModelBase,type NodeRunEnvelope,type ExecutorCommand,type RuntimeTurnResult} from '@synbeat/types'
import {DesktopGroupNode} from './groupNode.js'
import type {LocalExecutionFactory} from './nativeExecution.js'
async function fixture(){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-parallel-group-')))
 const keys=generateKeyPairSync('ed25519'),privateKey=keys.privateKey.export({type:'pkcs8',format:'pem'}).toString(),publicKey=keys.publicKey.export({type:'spki',format:'pem'}).toString()
 const envelopes=['first','second'].map(id=>{
  const grant=signRunGrant({version:1,organizationId:'org',workspaceId:'workspace',agentId:id,systemSessionId:`session-${id}`,runId:`run-${id}`,attempt:1,harness:'pi',executionTarget:{kind:'desktop-node',nodeId:'node',roomId:'room'},permissionMode:'workspace-write',workspace:{access:'write',mountPath:'/workspace'},skills:[],network:{mode:'model-only',allowedDomains:['model.synbeat.invalid']},secrets:[{alias:'run-grant',allowedHosts:['model.synbeat.invalid']}],limits:{cpu:1,memoryMb:512,diskMb:512,pids:64,timeoutSeconds:600},policyDecisionId:'fixture',issuedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+600000).toISOString()},{NODE_ENV:'production',SYNBEAT_RUN_GRANT_PRIVATE_KEY:privateKey})
  return {version:1,nodeId:'node',epoch:'epoch',roomId:'room',requesterUserId:1,providerId:'provider',grant,agent:{name:id,llmProvider:'anthropic',llmModel:'fixture',harnessConfig:{},modelGateway:{baseUrl:localModelBase('pi','anthropic'),tokenAlias:'run-grant'}},submit:{type:'submit',query:'fixture',systemPrompt:'fixture',history:[]},contextFiles:[]} as NodeRunEnvelope
 })
 const started=new Set<string>(),ended=new Set<string>(),stopped=new Set<string>(),results=new Map<string,RuntimeTurnResult>(),decisions=new Map<string,boolean>(),finish=new Map<string,()=>void>(),commands=new Map<string,Array<{sequence:number;command:ExecutorCommand}>>()
 const events=new Map<string,(event:unknown)=>void>(),releases=new Map<string,boolean>()
 const factory:LocalExecutionFactory=async input=>{
  expect(input.systemPrompt).toContain(`.synbeat/group/shared/${input.runId}/`)
  expect(readFileSync(join(input.workspace,'.synbeat/group/shared',input.runId,'published/previous/notes.md'),'utf8')).toBe('shared fixture')
  const id=input.profile.id,stdout=new PassThrough(),stderr=new PassThrough();let resolve!:(value:{exitCode:number;signal:null})=>void
  const wait=new Promise<{exitCode:number;signal:null}>(done=>{resolve=done})
  const emit=(value:unknown)=>stdout.write(JSON.stringify(value)+'\n')
  events.set(id,emit)
  const stop=async()=>{stopped.add(id);stdout.end();resolve({exitCode:0,signal:null})}
  const stdin=new Writable({write(chunk,_encoding,done){const command=JSON.parse(String(chunk));if(command.type==='initialize')queueMicrotask(()=>emit({type:'ready',runId:input.runId,runtimeSession:{type:'pi',id:input.sessionId},environmentReuse:false}));if(command.type==='submit'){
    started.add(id)
    void input.approveNativeTool!({toolName:'bash',toolInput:{command:id},summary:`Approve ${id}`,severity:'medium'},input.signal!).then(value=>decisions.set(id,value))
  }done()}})
  finish.set(id,()=>{emit({type:'result',runtimeSession:{type:'pi',id:input.sessionId},result:{outputText:`done ${id}`}});emit({type:'status',state:'completed'})})
  return {process:{stdin,stdout,stderr,wait,stop},initialize:{type:'initialize',grant:input.authorization!.grant,agent:input.authorization!.agent},release:async reuse=>{releases.set(id,reuse);await stop();return false},cleanup:stop}
 }
 const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',user:{organization_id:'org',user_id:'owner',username:'owner'} as never,factory:()=>factory,request:async(path,init)=>{
  const body=init?.body?JSON.parse(String(init.body)):{}
  if(path.endsWith('/register')){expect(body.version).toBe(2);expect(body.capabilities.groupConcurrency).toBe('per-agent');return Response.json({version:2,nodeId:'node',epoch:'epoch',token:'token',publicKey,leaseMs:45000})}
  if(path.endsWith('/poll'))return Response.json({leaseUntil:new Date(Date.now()+45000).toISOString(),runs:envelopes.filter(run=>!ended.has(run.grant.payload.runId)).map(run=>({runId:run.grant.payload.runId,...(Object.hasOwn(body.commandCursors,run.grant.payload.runId)?{}:{run}),commands:(commands.get(run.grant.payload.runId)||[]).filter(item=>item.sequence>(body.commandCursors[run.grant.payload.runId]||0))}))})
  if(path.endsWith('/events')){const id=decodeURIComponent(path.split('/').at(-2)!);for(const item of body.events){if(item.event.type==='result')results.set(id,item.event.result);if(item.event.type==='status'&&item.event.state==='completed')ended.add(id)}return Response.json({ack:body.events.at(-1).sequence})}
  if(path.endsWith('/shared-files'))return Response.json({items:[{path:'published/previous/notes.md',size:14,sha256:createHash('sha256').update('shared fixture').digest('hex'),data:Buffer.from('shared fixture').toString('base64')}],omitted:[]})
  if(path.endsWith('/memory'))return Response.json({workspace_id:'workspace',content:''})
  if(path==='/api/hub/rooms/room')return Response.json({workspace_id:'workspace'})
  return Response.json({})
 }})
 for(const id of ['first','second'])node.store.allow('room',id,id,true,'workspace')
 await node.start();await vi.waitFor(()=>expect(started.size).toBe(2),{timeout:3000})
 return {node,root,started,ended,stopped,results,decisions,finish,commands,events,releases}
}
describe('parallel group runs on one desktop',()=>{
 it('retains completed command turns and retires turns with missing tool results',async()=>{
  const f=await fixture()
  try{
   for(const id of ['first','second'])f.events.get(id)!({type:'agent_event',event:{type:'tool_call',runId:`run-${id}`,source:'pi',toolCallId:'tool',toolName:'bash',arguments:'{}'}})
   f.events.get('first')!({type:'agent_event',event:{type:'tool_result',runId:'run-first',source:'pi',toolCallId:'tool',toolName:'bash',content:'done',isError:false}})
   f.finish.get('first')!();f.finish.get('second')!()
   await vi.waitFor(()=>expect(f.releases.size).toBe(2))
   expect(f.releases.get('first')).toBe(true)
   expect(f.releases.get('second')).toBe(false)
  }finally{await f.node.close();rmSync(f.root,{recursive:true,force:true})}
 })
 it('starts both before either completes and keeps approvals/cancellation scoped to their run',async()=>{
  const f=await fixture()
  try{
   expect(f.ended.size).toBe(0);expect(f.node.hasActiveWork).toBe(true)
   const response=await f.node.handle(new Request('synbeat://team/api/desktop/group/rooms/room/approvals'))
   const items=(await response!.json()).items
   expect(items.map((item:{agent_id:string})=>item.agent_id).sort()).toEqual(['first','second'])
   const first=items.find((item:{agent_id:string})=>item.agent_id==='first')
   await f.node.handle(new Request(`synbeat://team/api/desktop/group/rooms/room/approvals/${first.id}`,{method:'POST',body:JSON.stringify({decision:'approved'})}))
   await vi.waitFor(()=>expect(f.decisions.get('first')).toBe(true))
   expect(f.decisions.has('second')).toBe(false)
   f.commands.set('run-second',[{sequence:1,command:{type:'cancel',reason:'only second'}}])
   await vi.waitFor(()=>expect(f.ended.has('run-second')).toBe(true),{timeout:3000})
   expect(f.results.get('run-second')?.error).toBe('cancelled')
   expect(f.stopped.has('first')).toBe(false);expect(f.node.hasActiveWork).toBe(true)
   f.finish.get('first')!()
   await vi.waitFor(()=>expect(f.ended.has('run-first')).toBe(true))
   expect(f.results.get('run-first')?.outputText).toBe('done first')
   expect(f.decisions.get('second')).toBe(false)
  }finally{await f.node.close();rmSync(f.root,{recursive:true,force:true})}
 })
 it('stops all parallel children and resolves all pending approvals on shutdown',async()=>{
  const f=await fixture()
  try{await f.node.close();expect([...f.stopped].sort()).toEqual(['first','second']);expect([...f.decisions.values()]).toEqual([false,false]);expect(f.node.hasActiveWork).toBe(false)}finally{await f.node.close();rmSync(f.root,{recursive:true,force:true})}
 })
})
