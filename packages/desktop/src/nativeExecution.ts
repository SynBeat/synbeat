import { desktopEnvironmentIdleMs } from './environmentPolicy.js'
import { assertManagedRuntimeAgent } from '@synbeat/types'
import { modelFamily, localModelBase } from '@synbeat/types'
import { generateKeyPairSync, randomBytes, createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { LocalWorkspaceAuthority, ensurePrivateDirectory } from '@synbeat/local-workspace'
import { signRunGrant, verifySignedRunGrant } from '@synbeat/security'
import type { AgentMemoryReceipt, ExecutorAgentConfig, ExecutorCommand, Message, SignedRunGrant } from '@synbeat/types'
import {LocalDataError,type PrivateAgentProfile,type PrivateSkill} from './privateStore.js'
import type { NativeSandboxProcess } from '@synbeat/local-runtime'
import { localModelChannel } from './localModelChannel.js'
import { acquireRunLease, releaseRunLease } from './runLease.js'
import { executeNativeTool, localPermissionMode, type NativeToolApproval, type NativeToolOperation } from './nativeToolAuthority.js'

export interface LocalExecutionInput {
  runId:string;sessionId:string;organizationId:string;userId:string;profile:PrivateAgentProfile;workspace:string
  workspaceId?:string
  authorization?:{grant:SignedRunGrant;agent:ExecutorAgentConfig}
  readOnly:boolean;permissionMode?:string;query:string;history:Message[];systemPrompt:string
  getPermissionMode?(signal:AbortSignal):Promise<import("@synbeat/types").PrivateLoopPermissionMode>
  onModelRequest?():void
  /** Host-owned task gateway; credentials stay outside the child process. */
  forwardModel?(family:string,body:Uint8Array,signal:AbortSignal,headers?:Record<string,string>):Promise<Response>
  approveNativeTool?(request:NativeToolApproval,signal:AbortSignal):Promise<boolean>
  signal?:AbortSignal
  modelProviderKind?:string
  modelMetadata?:import('@synbeat/types').ModelCapability
  modelSupportsImages?:boolean
  modelSupportsReasoning?:boolean
  deviceId?:string
  mcpTool?(operation:unknown,callId:string,signal?:AbortSignal):Promise<unknown>
  scheduleTool?(operation:unknown,callId:string,signal?:AbortSignal):Promise<unknown>
  followupTool?(operation:unknown,callId:string,signal?:AbortSignal):Promise<unknown>
  memoryTool?(operation:unknown,signal?:AbortSignal):Promise<AgentMemoryReceipt>
  skills:Array<{skill:PrivateSkill;entries:Array<[string,Uint8Array]>}>
}
export interface LocalExecutionProcess {
  process:NativeSandboxProcess
  initialize:Extract<ExecutorCommand,{type:'initialize'}>
  renew?():Extract<ExecutorCommand,{type:'renew'}>
  reused?:boolean
  /** Called after the executor's completed barrier. False retires the whole environment. */
  release?(reuse:boolean):Promise<boolean>
  cleanup():Promise<void>
}
export type LocalExecutionFactory = ((input:LocalExecutionInput)=>Promise<LocalExecutionProcess>) & {
  close?():Promise<void>
  invalidate?(agentId:string):Promise<void>
}

// Short renewable authority lease; this is not a task execution deadline.
const RUN_LEASE_MS=600_000
interface Resident {
  agentId:string;workspace:string;fingerprint:string;created:number;lastUsed:number;busy:boolean;closed:boolean;pooled:boolean
  process:NativeSandboxProcess;channel:Awaited<ReturnType<typeof localModelChannel>>
  validate():Promise<void>
  initialize(request:LocalExecutionInput):Extract<ExecutorCommand,{type:'initialize'}>
  dispose():Promise<void>;timer?:ReturnType<typeof setTimeout>
}

/** Profile-owned pool. No tenant, permission or session boundary is ever shared. */
export function createNativeExecution(input:{executable:string;entrypoint:string;preload:string;runtimeRoots:string[];stateRoot:string;protectedRoots:string[];
  authorizeWindowsExecution?():void;
  runGrantPublicKey?:string;harnesses?:readonly string[];
  nativeEngines?:{opencodeBin?:string;hermesPython?:string};
  reuse?:boolean;idleMs?:number;maxEnvironments?:number;maxLifetimeMs?:number;
  forward(providerId:string,family:string,body:Uint8Array,signal:AbortSignal,runId?:string,headers?:Record<string,string>):Promise<Response>}):LocalExecutionFactory {
  const pair=generateKeyPairSync('ed25519')
  const publicKey=input.runGrantPublicKey||pair.publicKey.export({type:'spki',format:'pem'}).toString(),privateKey=pair.privateKey.export({type:'pkcs8',format:'pem'}).toString()
  const residents=new Map<string,Resident>()
  const idleMs=input.idleMs??desktopEnvironmentIdleMs(),maxEnvironments=input.maxEnvironments??Infinity,maxLifetimeMs=input.maxLifetimeMs??86_400_000
  if(input.maxEnvironments!==undefined&&(!Number.isSafeInteger(maxEnvironments)||maxEnvironments<1))throw new Error('Invalid native pool capacity.')
  for(const value of [idleMs,maxLifetimeMs])if(!Number.isSafeInteger(value)||value<1||value>86_400_000)throw new Error('Invalid native pool policy.')
  let closing=false,usage=0,tail=Promise.resolve()
  const serial=<T>(operation:()=>Promise<T>):Promise<T>=>{const next=tail.then(operation);tail=next.then(()=>undefined,()=>undefined);return next}
  const fingerprint=(request:LocalExecutionInput)=>createHash('sha256').update(JSON.stringify([
    request.organizationId,request.userId,request.sessionId,request.profile,request.workspace,request.readOnly,request.permissionMode||'default',
    request.authorization?.grant.payload.workDelegationId || null,
    request.authorization?.grant.payload.taskId || null,
    request.forwardModel ? request.runId : null,
    request.authorization?.agent.llmProvider||request.modelProviderKind,request.modelSupportsReasoning??null,request.modelMetadata,request.modelSupportsImages??null,request.authorization?undefined:request.systemPrompt,
    request.skills.map(({skill})=>[skill.itemId,skill.version,skill.sha256]),
  ])).digest('hex')
  const retire=async(resident:Resident)=>{
    resident.closed=true;if(resident.timer)clearTimeout(resident.timer)
    if(residents.get(resident.agentId)===resident)residents.delete(resident.agentId)
    await resident.dispose()
  }
  const create=async(request:LocalExecutionInput,pooled:boolean,hash:string):Promise<Resident>=>{
    request.signal?.throwIfAborted()
    const {createNativeSandbox}=await import('@synbeat/local-runtime')
    const runRoot=await realpath(await mkdtemp(process.platform==='win32'?join(tmpdir(),'ax-run-'):'/private/tmp/ax-run-'))
    ensurePrivateDirectory(runRoot)
    const assetRoot=join(runRoot,'skills');await mkdir(assetRoot,{mode:0o700})
    let channel:Awaited<ReturnType<typeof localModelChannel>>|undefined,leasePath:string|undefined,child:NativeSandboxProcess|undefined
    const owner={deviceId:request.deviceId||'desktop',organizationId:request.organizationId,userId:request.userId,workspaceId:request.workspaceId||`local-agent:${request.profile.id}`}
    const authority=new LocalWorkspaceAuthority({managedRoot:input.stateRoot,protectedRoots:input.protectedRoots})
    let binding:Awaited<ReturnType<typeof authority.bind>>|undefined
    try{
      leasePath=await acquireRunLease(input.stateRoot,`directory:${request.workspace}`,runRoot)
      const skills:Array<{id:string;version:string;sha256:string;path:string}>=[],materialized=new Set<string>()
      for(const {skill,entries} of request.skills){
        request.signal?.throwIfAborted()
        const path=join(assetRoot,skill.sha256)
        if(!materialized.has(skill.sha256)){
          await mkdir(path,{mode:0o700})
          for(const [relative,bytes]of entries){const target=join(path,relative);await mkdir(dirname(target),{recursive:true,mode:0o700});await writeFile(target,bytes,{mode:0o400,flag:'wx'})}
          materialized.add(skill.sha256)
        }
        skills.push({id:skill.itemId,version:skill.version,sha256:skill.sha256,path})
      }
      let currentRequest=request
      const capability=randomBytes(32).toString('base64url')
      channel=await localModelChannel({imageInput:(request.authorization?.agent.harnessConfig.modelSupportsImages??request.modelSupportsImages)===true,root:join(runRoot,'model'),capability,model:request.profile.llmModel,families:[modelFamily(request.profile.harnessKind,request.authorization?.agent.llmProvider||request.modelProviderKind||'deepseek')],reauthorizable:true,
        nativeTool:async(operation,signal)=>{
          signal.throwIfAborted()
          if(operation&&typeof operation==='object'&&(operation as {operation?:string}).operation==='mcp'){
            if(!currentRequest.mcpTool)throw new Error('MCP is unavailable for this execution.')
            const request=operation as {input?:unknown;callId:string}
            return currentRequest.mcpTool(request.input,request.callId,signal)
          }
          if(operation&&typeof operation==='object'&&(operation as {operation?:string}).operation==='schedule'){
            if(!currentRequest.scheduleTool)throw new Error('Schedule tool is unavailable for this execution.')
            const request=operation as {input?:unknown;callId:string}
            return currentRequest.scheduleTool(request.input,request.callId,signal)
          }
          if(operation&&typeof operation==='object'&&(operation as {operation?:string}).operation==='followup'){
            if(!currentRequest.followupTool)throw new Error('Follow-up tool is unavailable for this execution.')
            const request=operation as {input?:unknown;callId:string}
            return currentRequest.followupTool(request.input,request.callId,signal)
          }
          if(operation&&typeof operation==='object'&&(operation as {operation?:string}).operation==='memory'){
            if(!currentRequest.memoryTool)throw new Error('Memory is unavailable for this execution.')
            return currentRequest.memoryTool((operation as {input?:unknown}).input,signal)
          }
          return executeNativeTool({operation:operation as NativeToolOperation,workspace:currentRequest.workspace,readOnly:currentRequest.readOnly,sandboxWriteRoots:[join(runRoot,'home'),join(runRoot,'tmp')],readRoots:[...skills.map(skill=>skill.path),...input.runtimeRoots,...(process.platform==='darwin'?['/System','/usr','/bin','/sbin','/Library/Apple','/private/etc']:[])],mode:currentRequest.getPermissionMode?await currentRequest.getPermissionMode(signal):localPermissionMode(currentRequest.permissionMode),executable:input.executable,signal,sandboxCommand:child?.runCommand,approve:currentRequest.approveNativeTool})
        },
        forward:(family,bytes,signal,headers)=>{currentRequest.onModelRequest?.();return currentRequest.forwardModel
          ?currentRequest.forwardModel(family,bytes,signal,headers)
          :input.forward(currentRequest.profile.llmProvider,family,bytes,signal,currentRequest.runId,{...headers,'x-synbeat-run-id':currentRequest.runId,'x-synbeat-agent-id':currentRequest.profile.id})}})
      binding=await authority.bind(owner,{mode:'existing',path:request.workspace},request.readOnly?'read':'write')
      const sandbox=await createNativeSandbox({authorizeWindowsExecution:input.authorizeWindowsExecution,authority,stateRoot:input.stateRoot,runtimeReadRoots:input.runtimeRoots,protectedRoots:input.protectedRoots,runGrantPublicKey:publicKey,hostExecutable:input.executable})
      child=await sandbox.launch({internalListener:request.profile.harnessKind==='opencode',nativeEngines:input.nativeEngines,runRoot,leasePath,bindingId:binding.id,owner,executable:input.executable,args:[input.entrypoint],access:request.readOnly?'read':'write',timeoutMs:0,readOnlyRoots:[assetRoot],skills,modelChannel:{socket:channel.socket,preload:input.preload,capability}})
      request.signal?.throwIfAborted()
      let disposing:Promise<void>|undefined
      const resident:Resident={agentId:request.profile.id,workspace:request.workspace,fingerprint:hash,created:Date.now(),lastUsed:++usage,busy:true,closed:false,pooled,process:child,channel,
        validate:async()=>{await authority.resolve(binding!.id,owner,request.readOnly?'read':'write')},
        initialize:next=>{
          currentRequest=next
          const grant=next.authorization?.grant||signRunGrant({version:1,organizationId:next.organizationId,workspaceId:owner.workspaceId,agentId:next.profile.id,systemSessionId:next.sessionId,runId:next.runId,attempt:1,harness:next.profile.harnessKind,permissionMode:next.readOnly?'read-only':'workspace-write',workspace:{access:next.readOnly?'read':'write',mountPath:'/workspace'},skills:skills.map(({path:_path,...skill})=>skill),network:{mode:'model-only',allowedDomains:['model.synbeat.invalid']},secrets:[{alias:'run-grant',allowedHosts:['model.synbeat.invalid']}],limits:{cpu:1,memoryMb:2048,diskMb:512,pids:64,timeoutSeconds:600},policyDecisionId:'device-run',issuedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+RUN_LEASE_MS).toISOString()},{NODE_ENV:'production',SYNBEAT_RUN_GRANT_PRIVATE_KEY:privateKey})
          const config=JSON.parse(next.profile.harnessConfigJson) as Record<string,unknown>
          const reasoningEffort=['minimal','low','medium','high','xhigh','max'].includes(String(config.reasoningEffort))?config.reasoningEffort:'off'
          channel!.authorize(Date.parse(grant.payload.expiresAt))
          // Fixed socket capability stays in the native environment; Run authority is fresh every turn.
          const agent=next.authorization?.agent||{name:next.profile.name,llmProvider:next.modelProviderKind||'deepseek',llmModel:next.profile.llmModel,harnessConfig:next.profile.harnessKind==='dsh'?{subagentsEnabled:false,...(['low','medium','high'].includes(String(config.reasoningEffort))?{reasoningEffort:config.reasoningEffort}:{})}:next.profile.harnessKind==='pi'?{subagentsEnabled:true,maxTokens:config.maxTokens,reasoningEffort,...(typeof next.modelSupportsReasoning==='boolean'?{modelSupportsReasoning:next.modelSupportsReasoning}:{}),modelMetadata:next.modelMetadata}:{subagentsEnabled:false},modelGateway:{baseUrl:localModelBase(next.profile.harnessKind,next.modelProviderKind||'deepseek'),tokenAlias:'run-grant'}}
          return {type:'initialize',grant,keepAlive:pooled,agent:{...agent,harnessConfig:{...agent.harnessConfig,subagentsEnabled:!next.authorization&&['pi','dsh','hermes','opencode'].includes(next.profile.harnessKind),...(!next.authorization?{modelSupportsImages:next.modelSupportsImages,modelMetadata:next.modelMetadata}:{}),nativeMcp:Boolean(next.mcpTool),nativeToolMode:localPermissionMode(next.permissionMode)}}}
        },
        dispose:()=>disposing??=(async()=>{channel!.clear();try{if(binding)authority.revoke(binding.id,owner);await child!.stop()}finally{await channel!.close()}if(leasePath)await releaseRunLease(leasePath,runRoot);await rm(runRoot,{recursive:true,force:true})})(),
      }
      void child.wait.then(()=>retire(resident),()=>retire(resident)).catch(()=>undefined)
      return resident
    }catch(error){channel?.clear();try{if(binding)authority.revoke(binding.id,owner);if(child)await child.stop()}finally{await channel?.close()}if(leasePath)await releaseRunLease(leasePath,runRoot);await rm(runRoot,{recursive:true,force:true});throw error}
  }
  const factory:LocalExecutionFactory=request=>serial(async()=>{
    if(process.platform==='win32'){if(!input.authorizeWindowsExecution)throw new Error('Windows 本机执行授权不可用。');input.authorizeWindowsExecution()}
    assertManagedRuntimeAgent(request.profile)
    request.signal?.throwIfAborted()
    if(closing)throw new Error('Native execution is closed.')
    if(!['darwin','win32'].includes(process.platform))throw new Error('Native execution requires macOS or Windows.')
    if(process.platform==='win32'&&request.profile.harnessKind!=='pi')throw new Error('Windows 预览版目前只支持 Pi 引擎。')
    if(!(input.harnesses||['pi']).includes(request.profile.harnessKind)||!['pi','dsh','opencode','hermes'].includes(request.profile.harnessKind))throw new Error('当前应用的运行环境不支持这个引擎，请更新应用。')
    if(!request.profile.llmProvider || !request.profile.llmModel)throw new Error('请先选择模型服务与模型。')
    if(input.runGrantPublicKey){
      const grant=request.authorization?.grant,g=grant?.payload
      if(!grant||!g||!verifySignedRunGrant(grant,{NODE_ENV:'production',SYNBEAT_RUN_GRANT_PUBLIC_KEY:publicKey})||g.organizationId!==request.organizationId||g.workspaceId!==request.workspaceId||g.agentId!==request.profile.id||g.systemSessionId!==request.sessionId||g.runId!==request.runId||g.harness!==request.profile.harnessKind||g.teamWorkspace||g.mcps?.length||g.workspace.access!==(request.readOnly?'read':'write'))throw new Error('Group execution grant does not match the local projection.')
    }else if(request.authorization)throw new Error('Hub grants require a pinned execution key.')
    const hash=fingerprint(request)
    for(const old of residents.values())if(old.agentId!==request.profile.id&&old.workspace===request.workspace){if(old.busy)throw new Error('这个空间正在执行其他任务。');await retire(old)}
    let resident=residents.get(request.profile.id),reused=false
    if(resident){
      if(resident.busy)throw new Error('Native Agent environment is busy.')
      if(resident.closed||resident.fingerprint!==hash||Date.now()-resident.created>=maxLifetimeMs){await retire(resident);resident=undefined}
      else{try{await resident.validate()}catch(error){await retire(resident);throw error}reused=true;if(resident.timer)clearTimeout(resident.timer);resident.busy=true}
    }
    if(!resident){
      if(residents.size>=maxEnvironments){const idle=[...residents.values()].filter(e=>!e.busy).sort((a,b)=>a.lastUsed-b.lastUsed)[0];if(idle)await retire(idle);else throw new LocalDataError(409,'本机执行环境正忙，请稍后再试。')}
      resident=await create(request,input.reuse!==false,hash)
      residents.set(request.profile.id,resident)
    }
    const selected=resident
    let released=false
    let deadline:ReturnType<typeof setTimeout>|undefined
    let deadlineAt=Infinity
    try{
      request.signal?.throwIfAborted()
      const initialized=selected.initialize(request)
      // Environment lifetime spans turns; a Hub-authorized turn keeps its own hard deadline.
      if(request.authorization){
        const remaining=Math.min(initialized.grant.payload.limits.timeoutSeconds*1000,Date.parse(initialized.grant.payload.expiresAt)-Date.now())
        if(remaining<=0)throw new Error('Native run authorization expired.')
        deadlineAt=Date.now()+remaining
        deadline=setTimeout(()=>{void serial(async()=>{if(!released){released=true;await retire(selected)}}).catch(()=>undefined)},remaining);deadline.unref()
      }
      return {process:selected.process,initialize:initialized,reused,
        ...(!request.authorization?{renew:()=>{
          if(released||closing||selected.closed||!selected.busy)throw new Error('Native run is no longer active.')
          const grant=signRunGrant({...initialized.grant.payload,issuedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+RUN_LEASE_MS).toISOString()},{NODE_ENV:'production',SYNBEAT_RUN_GRANT_PRIVATE_KEY:privateKey})
          selected.channel.renew(Date.parse(grant.payload.expiresAt))
          return {type:'renew' as const,grant}
        }}:{}),
        release:reuse=>serial(async()=>{
          if(released)return false;released=true
          if(deadline)clearTimeout(deadline)
          const drained=selected.channel.clear()
          if(!reuse||!drained||closing||selected.closed||!selected.pooled||Date.now()>=deadlineAt||Date.now()-selected.created>=maxLifetimeMs){await retire(selected);return false}
          selected.busy=false;selected.lastUsed=++usage
          selected.timer=setTimeout(()=>{void serial(async()=>{if(!selected.busy)await retire(selected)}).catch(()=>undefined)},Math.min(idleMs,maxLifetimeMs-(Date.now()-selected.created)));selected.timer.unref()
          return true
        }),cleanup:()=>serial(async()=>{if(released)return;released=true;if(deadline)clearTimeout(deadline);await retire(selected)}),
      }
    }catch(error){if(deadline)clearTimeout(deadline);await retire(selected);throw error}
  })
  factory.invalidate=agentId=>serial(async()=>{const resident=residents.get(agentId);if(resident){if(resident.busy)throw new Error('Native Agent environment is busy.');await retire(resident)}})
  factory.close=()=>serial(async()=>{closing=true;await Promise.all([...residents.values()].map(retire))})
  return factory
}
