import {afterEach,describe,expect,it,vi} from 'vitest'
import { NATIVE_RUNTIME_UNSUPPORTED } from '@synbeat/types'
import {signRunGrant,runGrantPublicKeyPem} from '@synbeat/security'
import {PassThrough} from 'node:stream'
import {mkdir,mkdtemp,realpath,rm,readdir,stat,rename,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createNativeExecution,type LocalExecutionFactory,type LocalExecutionInput} from './nativeExecution.js'

const launches=vi.hoisted(()=>[] as Array<{root:string;timeoutMs:number;stop:ReturnType<typeof vi.fn>}>)
vi.mock('@synbeat/local-runtime',()=>({createNativeSandbox:async()=>({
 async launch(input:{runRoot:string;timeoutMs:number}){
  let finish!:(exit:{exitCode:number;signal:null})=>void
  const wait=new Promise<{exitCode:number;signal:null}>(resolve=>{finish=resolve})
  const stop=vi.fn(async()=>{finish({exitCode:0,signal:null});await wait})
  launches.push({root:input.runRoot,timeoutMs:input.timeoutMs,stop})
  return {stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),wait,stop,resourceRoot:input.runRoot}
 }
})}))
const nativeCalls=vi.hoisted(()=>[] as Array<NonNullable<Parameters<typeof import('./localModelChannel.js').localModelChannel>[0]['nativeTool']>>)
const modelCalls=vi.hoisted(()=>[] as Array<Parameters<typeof import('./localModelChannel.js').localModelChannel>[0]['forward']>)
vi.mock('./localModelChannel.js',async importOriginal=>{
 const original=await importOriginal<typeof import('./localModelChannel.js')>()
 return {...original,localModelChannel:async(input:Parameters<typeof original.localModelChannel>[0])=>{
  if(input.nativeTool)nativeCalls.push(input.nativeTool)
  modelCalls.push(input.forward)
  return original.localModelChannel(input)
 }}
})
const roots:string[]=[],factories:LocalExecutionFactory[]=[]
afterEach(async()=>{for(const f of factories.splice(0))await f.close?.();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});launches.splice(0);vi.useRealTimers()})
async function fixture(options:{idleMs?:number;maxLifetimeMs?:number;maxEnvironments?:number;runGrantPublicKey?:string;harnesses?:readonly string[]}={}){
 const root=await realpath(await mkdtemp(join(tmpdir(),'ax-pool-test-')));roots.push(root)
 const stateRoot=join(root,'state'),workspace=join(root,'workspace');await mkdir(stateRoot);await mkdir(workspace)
 const factory=createNativeExecution({authorizeWindowsExecution:()=>{},executable:process.execPath,entrypoint:'/runtime/bin.js',preload:'/runtime/preload.js',runtimeRoots:[],protectedRoots:[],stateRoot,forward:async()=>new Response('fixture'),...options});factories.push(factory)
 const request=(agentId='agent',patch:Partial<LocalExecutionInput>={}):LocalExecutionInput=>({runId:crypto.randomUUID(),sessionId:'session',organizationId:'org',userId:'user',profile:{id:agentId,name:'Agent',harnessKind:'pi',harnessConfigJson:'{}',llmProvider:'fixture',llmModel:'fixture',capabilitiesJson:'[]',avatarDataUrl:null,createdBy:'user',createdAt:'fixed',updatedAt:'fixed',revision:1},workspace,readOnly:false,query:'hello',history:[],systemPrompt:'safe',skills:[],...patch})
 return{factory,request,stateRoot}
}
describe('native environment residency',()=>{
 it('forwards MCP through the host without projecting MCP URLs into the native grant',async()=>{
  const f=await fixture(),mcpTool=vi.fn(async()=>({status:'completed'})),input=f.request('agent',{mcpTool})
  const execution=await f.factory(input),signal=new AbortController().signal,operation={operation:'mcp',action:'servers'}
  expect(execution.initialize.agent.harnessConfig.nativeMcp).toBe(true)
  expect(execution.initialize.grant.payload.mcps).toBeUndefined()
  await nativeCalls.at(-1)!({operation:'mcp',input:operation,callId:'call'},signal)
  expect(mcpTool).toHaveBeenCalledWith(operation,'call',signal)
 })
 it('uses the host task gateway and does not reuse its environment for another run',async()=>{
  const f=await fixture(),forwardModel=vi.fn(async()=>new Response('sql-model')),request=f.request('agent',{forwardModel})
  const first=await f.factory(request),bytes=new TextEncoder().encode('{"model":"fixture"}'),signal=new AbortController().signal
  expect(await (await modelCalls.at(-1)!('chat',bytes,signal,{})).text()).toBe('sql-model')
  expect(forwardModel).toHaveBeenCalledWith('chat',bytes,signal,{})
  expect(first.initialize.grant.payload.deviceModel).toBeUndefined()
  await first.release!(true)
  const second=await f.factory({...request,runId:crypto.randomUUID()})
  expect(second.process).not.toBe(first.process)
  await second.release!(false)
 })
 it('refuses a native runtime binding before launching the managed process',async()=>{
  const f=await fixture(),request=f.request()
  request.profile.nativeRuntimeConnectionId='codex-connection'
  await expect(f.factory(request)).rejects.toThrow(NATIVE_RUNTIME_UNSUPPORTED)
  expect(launches).toHaveLength(0)
 })
 it('reads the current mode for each native tool without restarting the process',async()=>{
  const f=await fixture(),outside=join(f.stateRoot,'outside.txt')
  await writeFile(outside,'fixture')
  let mode:'request'|'auto'|'full'='full'
  const approve=vi.fn(async()=>false),getPermissionMode=vi.fn(async()=>mode)
  const run=await f.factory(f.request('agent',{getPermissionMode,approveNativeTool:approve}))
  const execute=nativeCalls.at(-1)!,signal=new AbortController().signal
  expect(await execute({operation:'read',path:outside},signal)).toMatchObject({base64:Buffer.from('fixture').toString('base64')})
  mode='request'
  await expect(execute({operation:'read',path:outside},signal)).rejects.toThrow('not approved')
  mode='auto'
  expect(await execute({operation:'read',path:outside},signal)).toMatchObject({base64:Buffer.from('fixture').toString('base64')})
  expect(getPermissionMode).toHaveBeenCalledTimes(3)
  expect(approve).toHaveBeenCalledOnce()
  expect(launches).toHaveLength(1)
  await run.cleanup()
 })
 it('has no default two-agent or eight-agent capacity ceiling for distinct workspaces',{timeout:30_000},async()=>{
  const f=await fixture(),runs=[]
  for(let i=0;i<10;i++){
    const request=f.request(`agent-${i}`),workspace=join(f.stateRoot,'..',`workspace-${i}`);await mkdir(workspace)
    runs.push(await f.factory({...request,workspace}))
  }
  expect(launches).toHaveLength(10)
  await Promise.all(runs.map(run=>run.release!(false)))
 })

 it('uses owner lifetime for private processes and renews the same signed scope',async()=>{
  const f=await fixture(),request=f.request(),run=await f.factory(request)
  expect(launches[0].timeoutMs).toBe(0)
  expect(run.initialize.agent.harnessConfig.subagentsEnabled).toBe(true)
  const before=run.initialize.grant.payload
  await new Promise(resolve=>setTimeout(resolve,2))
  const after=run.renew!().grant.payload
  const scope=({issuedAt:_i,expiresAt:_e,...rest}:typeof before)=>rest
  expect(scope(after)).toEqual(scope(before));expect(Date.parse(after.expiresAt)).toBeGreaterThan(Date.parse(before.expiresAt))
  await run.cleanup();expect(()=>run.renew!()).toThrow('no longer active')
 })

 it.skipIf(process.platform==='win32').each(['hermes','opencode'] as const)('enables native %s delegation and residency for private execution',async(harness)=>{
  const f=await fixture({harnesses:['pi',harness]}),request=f.request()
  request.profile.harnessKind=harness
  const run=await f.factory(request)
  expect(run.initialize.agent.harnessConfig.subagentsEnabled).toBe(true)
  expect(run.initialize.keepAlive).toBe(true)
  expect(await run.release!(true)).toBe(true)
  const next=await f.factory({...request,runId:crypto.randomUUID()})
  expect(next.process).toBe(run.process)
  expect(next.initialize.grant.payload.runId).not.toBe(run.initialize.grant.payload.runId)
  await next.release!(false)
 })

 it.skipIf(process.platform==='win32')('reuses a DSH process and Messages capability without Pi-only configuration',async()=>{
  const f=await fixture({harnesses:['pi','dsh']}),request=f.request()
  request.profile.harnessKind='dsh'
  const first=await f.factory(request)
  expect(first.initialize.grant.payload.harness).toBe('dsh')
  expect(first.initialize.keepAlive).toBe(true)
  expect(first.initialize.agent.modelGateway?.baseUrl).toBe('https://model.synbeat.invalid')
  expect(first.initialize.agent.harnessConfig).not.toHaveProperty('maxTokens')
  expect(first.initialize.agent.harnessConfig).not.toHaveProperty('reasoningEffort')
  expect(await first.release!(true)).toBe(true)
  const second=await f.factory({...request,runId:crypto.randomUUID()})
  expect(second.process).toBe(first.process)
  await second.release!(false)
 })
 it('selects Anthropic for private Pi and rotates the environment when protocol changes',async()=>{
  const f=await fixture(),request=f.request('agent',{modelProviderKind:'anthropic'})
  const first=await f.factory(request)
  expect(first.initialize.agent.llmProvider).toBe('anthropic')
  expect(first.initialize.agent.modelGateway?.baseUrl).toBe('https://model.synbeat.invalid')
  expect(await first.release!(true)).toBe(true)
  const second=await f.factory({...request,runId:crypto.randomUUID(),modelProviderKind:'openai'})
  expect(second.process).not.toBe(first.process)
  expect(second.initialize.agent.llmProvider).toBe('openai')
  expect(second.initialize.agent.modelGateway?.baseUrl).toBe('https://model.synbeat.invalid/v1')
  await second.release!(false)
 })
 it('refuses DSH when the verified runtime only declares Pi',async()=>{
  const f=await fixture(),request=f.request();request.profile.harnessKind='dsh'
  await expect(f.factory(request)).rejects.toThrow(process.platform==='win32'?'Windows 预览版目前只支持 Pi':'更新应用')
  expect(launches).toHaveLength(0)
 })
 it('reuses the same process with a fresh grant and cleans the lease on close',async()=>{
  const f=await fixture(),first=await f.factory(f.request())
  expect(first.reused).toBe(false);expect(await first.release!(true)).toBe(true)
  const second=await f.factory(f.request())
  expect(second.reused).toBe(true);expect(second.process).toBe(first.process)
  expect(second.initialize.grant.payload.runId).not.toBe(first.initialize.grant.payload.runId)
  await first.cleanup()
  expect(launches[0].stop).not.toHaveBeenCalled()
  await second.release!(true)
  await f.factory.close!()
  expect(launches[0].stop).toHaveBeenCalled()
  expect(await readdir(f.stateRoot)).toEqual([])
  await expect(stat(launches[0].root)).rejects.toMatchObject({code:'ENOENT'})
 })
 it('rebuilds on session, permission, model, prompt and Skill changes',{timeout:30_000},async()=>{
  for(const change of ['session','permission','model','prompt','skills']){
   const f=await fixture(),before=f.request(),first=await f.factory(before);await first.release!(true)
   const next=f.request()
   if(change==='session')next.sessionId='other'
   if(change==='permission')next.readOnly=true
   if(change==='model')next.profile.llmModel='other'
   if(change==='prompt')next.systemPrompt='updated memory'
   if(change==='skills')next.skills=[{skill:{id:'skill',agentId:'agent',itemId:'item',version:'1',sha256:'a'.repeat(64),name:'Skill',description:'',boundAt:'fixed'},entries:[]}]
   const second=await f.factory(next)
   expect(second.reused).toBe(false);expect(second.process).not.toBe(first.process)
   await second.release!(false)
  }
 })
 it('revalidates workspace identity before reusing a resident process',async()=>{
  const f=await fixture(),request=f.request(),first=await f.factory(request)
  await first.release!(true)
  await rename(request.workspace,request.workspace+'-old');await mkdir(request.workspace)
  await expect(f.factory(f.request())).rejects.toThrow()
  expect(launches[0].stop).toHaveBeenCalled()
  const fresh=await f.factory(f.request());expect(fresh.reused).toBe(false)
  await fresh.release!(false)
 })
 it('retires an aged environment before authorizing another turn',async()=>{
  const f=await fixture({maxLifetimeMs:1000}),first=await f.factory(f.request())
  await first.release!(true)
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+2000)
  try{const next=await f.factory(f.request());expect(next.reused).toBe(false);expect(launches[0].stop).toHaveBeenCalled();await next.release!(false)}finally{clock.mockRestore()}
 })
 it('bounds idle residents, evicts least recently used and expires idle resources',async()=>{
  const f=await fixture({idleMs:100,maxEnvironments:2})
  const request=(agent:string)=>f.request(agent,{workspace:join(f.stateRoot,'..',agent)})
  for(const name of ['a','b','c'])await mkdir(request(name).workspace)
  const a=await f.factory(request('a'));await a.release!(true)
  const b=await f.factory(request('b'));await b.release!(true)
  const again=await f.factory(request('a'));await again.release!(true)
  const c=await f.factory(request('c'));await c.release!(true)
  expect(launches[1].stop).toHaveBeenCalled()
  await vi.waitFor(()=>expect(launches[0].stop).toHaveBeenCalled())
  await vi.waitFor(()=>expect(launches[2].stop).toHaveBeenCalled())
 })
 it('rejects excess busy environments and retires failed or invalidated ones',async()=>{
  const f=await fixture({maxEnvironments:1})
  const first=await f.factory(f.request('a'))
  await expect(f.factory(f.request('a'))).rejects.toThrow('busy')
  await expect(f.factory(f.request('b'))).rejects.toThrow('这个空间正在执行其他任务')
  const otherWorkspace=join(f.stateRoot,'..','other');await mkdir(otherWorkspace)
  await expect(f.factory(f.request('b',{workspace:otherWorkspace}))).rejects.toThrow('正忙')
  expect(await first.release!(false)).toBe(false)
  const clean=await f.factory(f.request('a'));await clean.release!(true)
  await f.factory.invalidate!('a')
  const next=await f.factory(f.request('a'));expect(next.reused).toBe(false)
  await next.release!(true)
 })
 it.each(['deepseek','anthropic'])('preserves the Hub grant and group-only %s snapshot through the native execution boundary',async provider=>{
  vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout']})
  const f=await fixture({runGrantPublicKey:runGrantPublicKeyPem()}),request=f.request()
  request.workspaceId='group-workspace'
  const now=Date.now(),agent={name:'Group Agent',llmProvider:provider,llmModel:'fixture',harnessConfig:{subagentsEnabled:true,nativeToolMode:'full'},modelGateway:{baseUrl:provider==='anthropic'?'https://model.synbeat.invalid':'https://model.synbeat.invalid/v1',tokenAlias:'run-grant'}}
  const grant=signRunGrant({version:1,organizationId:'org',workspaceId:request.workspaceId,agentId:request.profile.id,systemSessionId:request.sessionId,runId:request.runId,attempt:1,harness:'pi',permissionMode:'workspace-write',workspace:{access:'write',mountPath:'/workspace'},skills:[],network:{mode:'model-only',allowedDomains:['model.synbeat.invalid']},secrets:[{alias:'run-grant',allowedHosts:['model.synbeat.invalid']}],limits:{cpu:1,memoryMb:512,diskMb:512,pids:64,timeoutSeconds:60},policyDecisionId:'hub',issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+60000).toISOString()})
  request.authorization={grant,agent}
  const acquired=await f.factory(request)
  expect(acquired.initialize.grant).toEqual(grant);expect(acquired.initialize.agent).toEqual({...agent,harnessConfig:{...agent.harnessConfig,subagentsEnabled:false,nativeMcp:false,nativeToolMode:'request'}})
  expect(launches[0].timeoutMs).toBe(0)
  expect(await acquired.release!(true)).toBe(true)
  await vi.advanceTimersByTimeAsync(30000)
  const nextId=crypto.randomUUID(),nextGrant=signRunGrant({...grant.payload,runId:nextId,issuedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString()})
  const next=await f.factory({...request,runId:nextId,authorization:{grant:nextGrant,agent}})
  expect(next.process).toBe(acquired.process)
  await acquired.cleanup()
  await vi.advanceTimersByTimeAsync(30001)
  expect(launches[0].stop).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(30000)
  await vi.waitFor(()=>expect(launches[0].stop).toHaveBeenCalledOnce())
  expect(await next.release!(true)).toBe(false)
  await expect(f.factory({...request,runId:'another-run'})).rejects.toThrow('does not match')
  await expect(f.factory({...request,authorization:undefined})).rejects.toThrow('does not match')
 })

})
