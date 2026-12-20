import type { DesktopDeviceFilePeer } from './deviceFilePeer.js'
import type { PrivateTaskPeer } from './privateTaskPeer.js'
import { waitForNativeDelivery, type NativeTaskPeer } from './nativeTaskPeer.js'
import type { DesktopRemoteToolPeer } from './remoteToolPeer.js'
import { compactExecutorEvent } from '@synbeat/types'
import { localModelBase } from '@synbeat/types'
import { AGENT_MEMORY_INSTRUCTIONS } from '@synbeat/types'
import { groupMemoryTool, approvedGroupMemoryPrompt } from './groupMemory.js'
import { createHash } from 'node:crypto'
import { hostname } from 'node:os'
import { createInterface } from 'node:readline'
import type { ExecutionNodeRegistration, ExecutorCommand, ExecutorEvent, NodePollResponse, NodeRunEnvelope, RuntimeTurnResult } from '@synbeat/types'
import { desktopNodeCapabilities } from '@synbeat/types'
import { verifySignedRunGrant } from '@synbeat/security'
import { GroupStore } from './groupStore.js'
import { PrivateFiles, localDownloadHeaders } from './privateFiles.js'
import { LocalDataError, type PrivateAgentProfile } from './privateStore.js'
import { skillEntries } from './privateSkills.js'
import type { LocalExecutionFactory, LocalExecutionProcess } from './nativeExecution.js'
import type { DesktopIdentity } from './hubClient.js'
import { LocalToolApprovals } from './localToolApprovals.js'

const digest=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex')
const resource=(room:string,agent:string)=>`${room}:${agent}`
interface Active {envelope:NodeRunEnvelope;controller:AbortController;child?:LocalExecutionProcess;done:Promise<void>;cancelled:boolean;leaseUntil:number;commandCursor:number;nativeApprovals:LocalToolApprovals;send(command:ExecutorCommand):void}

/** Outbound-only device client. No private profile, memory, skill binding or history access. */
export class DesktopGroupNode {
  readonly store:GroupStore
  private readonly files:PrivateFiles
  private registration?:ExecutionNodeRegistration
  private factory?:LocalExecutionFactory
  private readonly active=new Map<string,Active>()
  private closePromise?:Promise<void>
  private closing=false
  private loop?:Promise<void>
  private wakePoll?:()=>void
  private nativeSubmitted=false
  notifyNativeSubmission() {
    if(this.closing)return
    if(this.wakePoll)this.wakePoll()
    else this.nativeSubmitted=true
  }
  private readonly abortRequests=new AbortController()
  constructor(private readonly input:{stateRoot:string;filesRoot:string;deviceId:string;user:DesktopIdentity;harnesses?:readonly string[];
    request(path:string,init?:RequestInit):Promise<Response>;
    privateTasks?:PrivateTaskPeer;
    nativeTasks?:NativeTaskPeer;
    windowsNativeExecution?:boolean;
    remoteTools?:DesktopRemoteToolPeer;
    remoteFiles?:DesktopDeviceFilePeer;
    onDiagnostic?(message:string):void;
    factory(registration:ExecutionNodeRegistration,forward:(runId:string,family:string,body:Uint8Array,signal:AbortSignal,headers?:Record<string,string>)=>Promise<Response>):LocalExecutionFactory}){
    this.store=new GroupStore(input.stateRoot);this.files=new PrivateFiles(input.filesRoot)
  }
  private async json(path:string,body:unknown,headers:Record<string,string>={},signal?:AbortSignal,timeoutMs=12_000){
    const response=await this.input.request('/api/hub/runtime'+path,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body),signal:AbortSignal.any([this.abortRequests.signal,AbortSignal.timeout(timeoutMs),...(signal?[signal]:[])])})
    if(!response.ok){let detail='无法连接执行服务。';try{detail=String((await response.json() as {detail?:string}).detail||detail)}catch{}throw new LocalDataError(response.status,detail)}
    return response.json() as Promise<any>
  }
  private headers(){if(!this.registration)throw new LocalDataError(503,'本机执行尚未连接。');return {'x-synbeat-node-epoch':this.registration.epoch,'x-synbeat-node-token':this.registration.token}}
  private nodePath(path=''){if(!this.registration)throw new LocalDataError(503,'本机执行尚未连接。');return `/nodes/${encodeURIComponent(this.registration.nodeId)}${path}`}
  async start(startup?:{
    tools:boolean; files:boolean
    resume?(reg:ExecutionNodeRegistration,send:(suffix:string,body:unknown)=>Promise<unknown>):void
    verified():Promise<{remoteTools?:DesktopRemoteToolPeer;remoteFiles?:DesktopDeviceFilePeer}>
  }){
    this.registration=await this.json('/nodes/register',{version:2,deviceId:this.input.deviceId,name:hostname(),
      capabilities:desktopNodeCapabilities(this.input.harnesses||['pi'],process.platform==='win32'?'win32':'darwin',Boolean(this.input.privateTasks),startup?.tools??Boolean(this.input.remoteTools),startup?.files??Boolean(this.input.remoteFiles),this.input.windowsNativeExecution)}) as ExecutionNodeRegistration
    if(this.closing)throw new Error('Desktop session ended')
    // Native registration uses the installed CLI identity, independent of bundled engines.
    // No poll, sandbox factory or folder/file peer is started before verification.
    try { await this.input.nativeTasks?.connected(this.registration,(suffix,body)=>this.json(this.nodePath(suffix),body,this.headers())) }
    catch { this.input.onDiagnostic?.('native-node-start-failed') }
    if(this.closing)throw new Error('Desktop session ended')
    if(startup){
      const heartbeat=setInterval(()=>{
        if(!this.closing)void this.json(this.nodePath('/heartbeat'),{},this.headers()).catch(()=>undefined)
      },15000)
      try{
        if(startup.tools)startup.resume?.(this.registration,(suffix,body)=>this.json(this.nodePath(suffix),body,this.headers()))
        const peers=await startup.verified()
        if(this.closing)throw new Error('Desktop session ended')
        this.input.remoteTools=peers.remoteTools
        this.input.remoteFiles=peers.remoteFiles
      }finally{clearInterval(heartbeat)}
    }
    if(this.registration.control?.managedTasks!==false)this.factory=this.input.factory(this.registration,async(runId,family,body,signal,modelHeaders)=>this.input.request('/api/hub/runtime'+this.nodePath(`/runs/${encodeURIComponent(runId)}/model/${encodeURIComponent(family)}`),{method:'POST',headers:{...modelHeaders,...this.headers(),'Content-Type':'application/json'},body:new Uint8Array(body),signal:AbortSignal.any([signal,this.abortRequests.signal])}))
    if(this.registration.control?.managedTasks!==false){
      this.input.privateTasks?.connected(this.registration,(suffix,body)=>this.json(this.nodePath(suffix),body,this.headers()))
    }
    if(this.registration.control?.managedTasks!==false||this.registration.control.deviceFiles)this.input.remoteFiles?.connected(this.registration,(suffix,body,signal)=>this.json(this.nodePath(suffix),body,this.headers(),signal,90_000))
    this.input.remoteTools?.connected(this.registration,(suffix,body)=>this.json(this.nodePath(suffix),body,this.headers()),async(agent,after)=>{
      const query=after?'?after='+encodeURIComponent(after):''
      const response=await this.input.request('/api/hub/runtime/nodes/agents/'+encodeURIComponent(agent)+'/workspaces'+query,{signal:AbortSignal.any([this.abortRequests.signal,AbortSignal.timeout(12000)])})
      if(!response.ok)throw new LocalDataError(response.status,'无法读取当前空间授权。')
      return response.json()
    })
    if(this.closing)throw new Error('Desktop session ended')
    this.loop=this.registration.control?.managedTasks===false?this.nativePollLoop():this.pollLoop()
  }
  private async nativePollLoop(){
    while(!this.closing){
      try{
        await this.json(this.nodePath('/heartbeat'),{},this.headers())
        const input=this.input.nativeTasks?.pollInput()
        if(input&&this.registration?.control?.nativeTasks){
          const response=await this.json(this.nodePath('/native-tasks/poll'),input,{...this.headers(),'X-Synbeat-Native-Compaction':'1'})
          await waitForNativeDelivery(response.items)
          if(!this.closing)this.input.nativeTasks?.accept(response.items,[])
        }
        if(this.input.remoteTools&&this.registration?.control?.sqlCloudTools){
          const response=await this.json(this.nodePath('/cloud-tools/poll'),this.input.remoteTools.pollInput(),this.headers())
          if(!this.closing)await this.input.remoteTools.accept(response.items)
        }
        if(this.input.remoteFiles&&this.registration?.control?.deviceFiles){
          const response=await this.json(this.nodePath('/files/poll'),this.input.remoteFiles.pollInput(),this.headers())
          if(!this.closing)this.input.remoteFiles.accept(response.items)
        }
      }catch(error){
        if(error instanceof LocalDataError&&[401,403,409].includes(error.status)){
          await this.input.nativeTasks?.close().catch(()=>undefined)
          await this.input.remoteFiles?.close().catch(()=>undefined)
          await this.input.remoteTools?.close().catch(()=>undefined)
          this.input.onDiagnostic?.('device-authority-expired')
          return
        }
      }
      await new Promise<void>(resolve=>{const finish=()=>{clearTimeout(timer);if(this.wakePoll===finish)this.wakePoll=undefined;resolve()};const timer=setTimeout(finish,1000);timer.unref();this.wakePoll=finish;if(this.closing||this.nativeSubmitted)finish();this.nativeSubmitted=false})
    }
  }
  private async flush(runId:string){
    const events=this.store.pending(runId);if(!events.length)return
    const response=await this.json(this.nodePath(`/runs/${encodeURIComponent(runId)}/events`),{events},this.headers())
    this.store.ack(runId,Number(response.ack))
  }
  private stop(active:Active){active.cancelled=true;active.controller.abort();void active.child?.process.stop().catch(()=>undefined)}
  private async acceptRun(envelope:NodeRunEnvelope,leaseUntil:string){
    const g=envelope.grant.payload,previous=this.store.receipt(g.runId)
    if(previous){
      if(previous.digest!==envelope.grant.payloadDigest||previous.epoch!==envelope.epoch)throw new Error('Dispatch receipt changed')
      if(previous.state==='interrupted'){
        this.store.event(g.runId,{type:'result',runtimeSession:{type:g.harness,id:g.systemSessionId},result:{error:'设备已重新启动，上次执行已中断。'}})
        this.store.event(g.runId,{type:'status',state:'completed'});this.store.finish(g.runId,'failed')
      }
      await this.flush(g.runId);return
    }
    this.store.begin(envelope)
    try{
      this.validate(envelope)
      if(this.input.nativeTasks?.blocks(g.agentId,g.workspaceId)||[...this.active.values()].some(active=>active.envelope.grant.payload.agentId===g.agentId))throw new Error('Agent is already running')
    }catch{
      this.store.event(g.runId,{type:'result',runtimeSession:{type:g.harness,id:g.systemSessionId},result:{error:'本机未授权此群任务，或授权快照已失效。'}})
      this.store.event(g.runId,{type:'status',state:'completed'});this.store.finish(g.runId,'failed');await this.flush(g.runId);return
    }
    const active:Active={envelope,controller:new AbortController(),done:Promise.resolve(),cancelled:false,leaseUntil:Date.parse(leaseUntil),commandCursor:0,nativeApprovals:new LocalToolApprovals(),send:()=>{}}
    this.active.set(g.runId,active)
    active.done=this.execute(active).finally(()=>{if(this.active.get(g.runId)===active)this.active.delete(g.runId)})
  }
  private async pollLoop(){
    while(!this.closing){
      try{
        const pending=new Set([...this.active.keys(),...this.store.awaitingAck(this.registration!.epoch)])
        await Promise.all([...pending].map(async runId=>{
          try{await this.flush(runId)}catch(error){
            if(error instanceof LocalDataError&&[403,409].includes(error.status)){
              const active=this.active.get(runId);if(active)this.stop(active);else this.store.abandon(runId)
            }
            // Retry this receipt later; one slow event upload must not starve
            // polling and lease renewal for independent runs on this device.
          }
        }))
        const cursors=Object.fromEntries([...this.active].map(([id,active])=>[id,active.commandCursor]))
        const privateInput=this.input.privateTasks?.pollInput(),toolInput=this.input.remoteTools?.pollInput()
        const groupBusy=[...this.active.values()].map(a=>a.envelope.grant.payload.agentId)
        const nativeBusy=this.input.nativeTasks?.busyAgents()||[]
        if(privateInput)privateInput.busy_agents=[...new Set([...privateInput.busy_agents,...groupBusy,...(this.input.remoteTools?.busyAgents()||[]),...nativeBusy])]
        if(toolInput)toolInput.busyAgents=[...new Set([...toolInput.busyAgents,...groupBusy,...nativeBusy])]
        const response=await this.json(this.nodePath('/poll'),{commandCursors:cursors,private_execution:privateInput,tool_execution:toolInput,file_access:this.input.remoteFiles?.pollInput(),native_execution:this.input.nativeTasks?.pollInput()},this.headers()) as NodePollResponse
        if(this.closing)break
        this.input.remoteFiles?.accept(response.file_requests||[])
        if(response.native_tasks)await waitForNativeDelivery(response.native_tasks)
        if(this.closing)break
        this.input.nativeTasks?.accept(response.native_tasks||[],[...groupBusy,...(this.input.remoteTools?.busyAgents()||[])])
        await this.input.remoteTools?.accept(response.tool_execution||[])
        this.input.privateTasks?.accept(response.private_tasks||[])
        const deliveries=response.runs
        const returned=new Set(deliveries.map(delivery=>delivery.runId))
        for(const [runId,active] of this.active){if(!returned.has(runId))this.stop(active);else active.leaseUntil=Date.parse(response.leaseUntil)}
        for(const delivery of deliveries){
          let active=this.active.get(delivery.runId)
          if(!active&&delivery.run){await this.acceptRun(delivery.run,response.leaseUntil);active=this.active.get(delivery.runId)}
          if(active)for(const item of delivery.commands){if(item.sequence<=active.commandCursor)continue;active.commandCursor=item.sequence;if(item.command.type==='cancel')this.stop(active);else active.send(item.command)}
        }
      }catch(error){
        if(error instanceof LocalDataError&&[401,403,409].includes(error.status)){
          for(const active of this.active.values())this.stop(active)
          void this.input.nativeTasks?.close().catch(()=>undefined)
        }
      }
      await new Promise<void>(resolve=>{const finish=()=>{clearTimeout(timer);if(this.wakePoll===finish)this.wakePoll=undefined;resolve()};const timer=setTimeout(finish,350);timer.unref();this.wakePoll=finish;if(this.closing||this.nativeSubmitted)finish();this.nativeSubmitted=false})
    }
  }
  private validate(run:NodeRunEnvelope){
    const g=run.grant.payload,consent=this.store.consent(run.roomId,g.agentId)
    if(!this.registration||run.version!==1||run.nodeId!==this.registration.nodeId||run.epoch!==this.registration.epoch||g.organizationId!==this.input.user.organization_id||!consent?.enabled||consent.workspace_id!==g.workspaceId||g.executionTarget?.kind!=='desktop-node'||g.executionTarget.nodeId!==this.registration.nodeId||g.executionTarget.roomId!==run.roomId||!(this.input.harnesses||['pi']).includes(g.harness)||g.teamWorkspace||g.mcps?.length||!verifySignedRunGrant(run.grant,{NODE_ENV:'production',SYNBEAT_RUN_GRANT_PUBLIC_KEY:this.registration.publicKey})||run.agent.modelGateway?.baseUrl!==localModelBase(g.harness,run.agent.llmProvider))throw new Error('Group dispatch is outside local consent')
    if(Boolean(g.workDelegationId)!==Boolean(run.workDelegation)||run.workDelegation&&(run.workDelegation.id!==g.workDelegationId||!/^[-a-zA-Z0-9_]{1,128}$/.test(run.workDelegation.id)||run.workDelegation.files.length>10||run.workDelegation.files.reduce((sum,file)=>sum+file.size,0)>20*1024*1024))throw new Error('Work input projection does not match the signed Run')
  }
  private async execute(active:Active){
    const run=active.envelope,g=run.grant.payload,key=this.store.filesKey(run.roomId,g.agentId,g.workspaceId)
    let result:RuntimeTurnResult={error:'本机执行未完成。'},resultSeen=false,barrier=false,protocolError=false,ready=false,outputBytes=0
    const pendingTools=new Set<string>()
    let workFilesBefore: Map<string,string> | undefined
    const lease=setInterval(()=>{if(Date.now()>active.leaseUntil||Date.now()>Date.parse(g.expiresAt)){active.cancelled=true;active.controller.abort();void active.child?.process.stop().catch(()=>undefined)}},500);lease.unref()
    try{
      const skills=[]
      for(const skill of g.skills){
        const response=await this.input.request(`/api/hub/catalog/skills/${encodeURIComponent(skill.id)}/download?version=${encodeURIComponent(skill.version)}`,{signal:active.controller.signal})
        if(!response.ok)throw new Error('Granted Skill archive unavailable')
        const reader=response.body?.getReader(),chunks:Uint8Array[]=[];let size=0
        try{if(reader)while(true){const next=await reader.read();if(next.done)break;size+=next.value.length;if(size>20*1024*1024){await reader.cancel();throw new Error('Granted Skill archive exceeds its budget')}chunks.push(next.value)}}finally{reader?.releaseLock()}
        const bytes=new Uint8Array(Buffer.concat(chunks))
        if(bytes.length>20*1024*1024||digest(bytes)!==skill.sha256)throw new Error('Granted Skill integrity mismatch')
        skills.push({skill:{id:skill.id,agentId:g.agentId,itemId:skill.id,version:skill.version,sha256:skill.sha256,name:skill.id,description:'',boundAt:new Date().toISOString()},entries:skillEntries(bytes)})
      }
      this.validate(run)
      for(const file of run.contextFiles){if(file.path!=='.synbeat/group/history.md'||Buffer.byteLength(file.content)>1024*1024)throw new Error('Invalid group context projection');this.files.write(key,file.path,Buffer.from(file.content))}
      const sharedRoot=`.synbeat/group/shared/${g.runId}`
      if(!/^[-a-zA-Z0-9]{1,128}$/.test(g.runId))throw new Error('Invalid shared input Run identity')
      const sharedResponse=await this.input.request('/api/hub/runtime'+this.nodePath(`/runs/${encodeURIComponent(g.runId)}/shared-files`),{headers:this.headers(),signal:active.controller.signal})
      if(!sharedResponse.ok)throw new Error('Group shared files could not be synchronized')
      const reader=sharedResponse.body?.getReader(),chunks:Uint8Array[]=[];let received=0
      try{if(reader)while(true){const next=await reader.read();if(next.done)break;received+=next.value.length;if(received>30*1024*1024){await reader.cancel();throw new Error('Group shared input snapshot too large')}chunks.push(next.value)}}finally{reader?.releaseLock()}
      const shared=JSON.parse(Buffer.concat(chunks).toString()) as {items:Array<{path:string;size:number;sha256:string;data:string}>;omitted:string[]}
      if(!Array.isArray(shared.items)||shared.items.length>500||!Array.isArray(shared.omitted))throw new Error('Invalid shared input snapshot')
      let sharedBytes=0
      for(const file of shared.items){
        if(typeof file.path!=='string'||file.path.length>1024||file.path.includes('\\')||/[\u0000-\u001f\u007f]/.test(file.path)||file.path.split('/').some(part=>!part||part==='.'||part==='..'||part.startsWith('.'))||typeof file.data!=='string'||!Number.isSafeInteger(file.size)||file.size<0||file.size>10*1024*1024)throw new Error('Invalid shared input file')
        const bytes=Buffer.from(file.data,'base64')
        if(bytes.length!==file.size||digest(bytes)!==file.sha256||(sharedBytes+=bytes.length)>20*1024*1024)throw new Error('Shared input integrity mismatch')
        this.files.write(key,`${sharedRoot}/${file.path}`,bytes)
      }
      this.files.write(key,`${sharedRoot}/.manifest.json`,Buffer.from(JSON.stringify({files:shared.items.map(({path,size})=>({path,size})),omitted:shared.omitted})))
      if(run.workDelegation)for(const [index,file]of run.workDelegation.files.entries()){
        if(!file.name||file.name.includes('/')||file.name.includes('\\')||['.','..'].includes(file.name)||!Number.isSafeInteger(file.size)||file.size<0||file.size>20*1024*1024||!/^[a-f0-9]{64}$/.test(file.sha256))throw new Error('Invalid work input file')
        const path=`inputs/${run.workDelegation.id}/${index+1}-${file.name}`
        try{
          const current=this.files.read(key,path,20*1024*1024)
          if(digest(current)!==file.sha256)throw new Error('Work input copy has changed; preserve and remove it before retrying')
          continue
        }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
        const response=await this.input.request(`/api/hub/work-items/${encodeURIComponent(run.workDelegation.workItemId)}/assistant-delegations/${encodeURIComponent(run.workDelegation.id)}/files/${index}`,{signal:active.controller.signal})
        if(!response.ok)throw new Error('Work input authority is no longer available')
        const bytes=Buffer.from(await response.arrayBuffer())
        if(bytes.length!==file.size||digest(bytes)!==file.sha256)throw new Error('Work input snapshot verification failed')
        this.files.write(key,path,bytes)
      }
      const profile:PrivateAgentProfile={id:g.agentId,name:run.agent.name,harnessKind:g.harness,llmProvider:run.providerId,llmModel:run.agent.llmModel,harnessConfigJson:JSON.stringify(run.agent.harnessConfig),capabilitiesJson:'[]',avatarDataUrl:null,createdBy:this.input.user.username,createdAt:'',updatedAt:'',revision:1}
      const memoryTool = groupMemoryTool({deviceId:this.input.deviceId,roomId:run.roomId,workspaceId:g.workspaceId,agentId:g.agentId,runId:g.runId,readOnly:g.workspace.access==='read',signal:active.controller.signal,validate:()=>{this.validate(run);if(Date.now()>=active.leaseUntil)throw new Error('Group execution lease expired.')},request:(path,init)=>this.input.request(path,init)})
      const sharedGuidance=`\n\nGroup shared files are synchronized for this turn under ${sharedRoot}/, relative to your actual current working directory. Read the original relative file paths beneath this folder (including agent folders and attachments/). This is an input snapshot, not a live shared mount. The manifest at ${sharedRoot}/.manifest.json lists available files and omitted files. ${shared.omitted.length?'Some files exceeded the input transfer budget; report that limitation instead of claiming the entire shared folder is empty.':'No files were omitted.'} Keep edits in your own draft files; publishing remains explicit. Your actual working directory is the process cwd, not a literal host /workspace. Do not search parent directories to find shared inputs.`
      const systemPrompt = run.submit.systemPrompt+sharedGuidance+AGENT_MEMORY_INSTRUCTIONS+await approvedGroupMemoryPrompt(memoryTool)
      if(g.taskId)workFilesBefore=new Map(this.files.tree(key).filter(file=>file.size<=10*1024*1024&&!file.path.split('/').some(part=>part.startsWith('.'))).map(file=>[file.path,digest(this.files.read(key,file.path,10*1024*1024))]))
      active.child=await this.factory!({runId:g.runId,sessionId:g.systemSessionId,organizationId:g.organizationId,userId:this.input.user.user_id,workspaceId:g.workspaceId,profile,workspace:this.files.executionRoot(key),readOnly:g.workspace.access==='read',permissionMode:this.store.roomPermissionMode(run.roomId),approveNativeTool:(request,signal)=>active.nativeApprovals.request(g.systemSessionId,request,signal),query:run.submit.query,history:run.submit.history,systemPrompt,deviceId:this.input.deviceId,memoryTool,skills,authorization:{grant:run.grant,agent:run.agent},onModelRequest:g.harness!=='pi'?()=>this.store.event(g.runId,{type:'agent_event',event:{type:'runtime.timing',runId:g.runId,source:g.harness as 'dsh',phase:'model_request',elapsedMs:0}}):undefined,signal:active.controller.signal})
      const child=active.child.process
      active.send=command=>{if(!child.stdin.destroyed)child.stdin.write(JSON.stringify(command)+'\n',error=>{if(error)void child.stop().catch(()=>undefined)})}
      if(active.cancelled||this.closing){await child.stop();throw new Error('cancelled')}
      const lines=createInterface({input:child.stdout,crlfDelay:Infinity});child.stderr.resume()
      let done!:()=>void;const completed=new Promise<void>(resolve=>{done=resolve})
      lines.on('line',line=>{
        try{
          if(Buffer.byteLength(line)>1024*1024||barrier)throw new Error('Executor event budget or boundary exceeded')
          const event=compactExecutorEvent(JSON.parse(line) as ExecutorEvent)
          outputBytes+=Buffer.byteLength(JSON.stringify(event))
          if(outputBytes>7*1024*1024)throw new Error('Executor output budget exceeded')
          if(event.type==='ready'){if(ready||event.runId!==g.runId)throw new Error('Executor identity mismatch');ready=true;this.store.event(g.runId,event);active.send({...run.submit,systemPrompt})}
          else if(event.type==='result'){if(!ready||resultSeen)throw new Error('Result outside Run');result=event.result;resultSeen=true}
          else if(event.type==='status'&&event.state==='completed'){if(!resultSeen)throw new Error('Missing result');barrier=true;done()}
          else if(event.type==='status'&&event.state==='initializing'){if(ready)throw new Error('Duplicate initialization');this.store.event(g.runId,event)}
          else if(event.type==='fatal'){this.input.onDiagnostic?.(`${event.code}: ${event.message}`);throw new Error('Executor failed')}
          else{
            if(!ready||resultSeen)throw new Error('Event outside Run')
            if(event.type==='agent_event'&&event.event.type==='tool_call')pendingTools.add(event.event.toolCallId)
            if(event.type==='agent_event'&&event.event.type==='tool_result')pendingTools.delete(event.event.toolCallId)
            this.store.event(g.runId,event)
          }
        }catch(error){this.input.onDiagnostic?.(error instanceof Error?error.message:String(error));protocolError=true;void child.stop().catch(()=>undefined)}
      })
      active.send(active.child.initialize)
      const outcome=await Promise.race([completed.then(()=>true),child.wait.then(()=>false)])
      lines.close()
      if(!outcome||!barrier||protocolError)result={error:active.cancelled?'cancelled':'本机执行通道中断。'}
    }catch(error){this.input.onDiagnostic?.(error instanceof Error?error.message:String(error));result={error:active.cancelled?'cancelled':'本机执行失败，请检查模型、技能与运行配置。'}}
    finally{
      clearInterval(lease);active.nativeApprovals.clear()
      try{if(active.child?.release)await active.child.release(barrier&&!result.error&&pendingTools.size===0&&!active.cancelled&&!this.closing);else await active.child?.cleanup()}catch{result={error:'本机运行清理失败。'}}
      if(active.cancelled||this.closing)result={error:'cancelled'}
      let manifest:Array<{path:string;sha256:string;size:number}>=[]
      if(!result.error)try{manifest=this.files.tree(key).slice(0,500).filter(file=>file.size<=10*1024*1024).map(file=>({path:file.path,sha256:digest(this.files.read(key,file.path,10*1024*1024)),size:file.size}))}catch{result={error:'成果目录无法安全读取。'}}
      if(!result.error&&workFilesBefore)try{
        let total=0
        const changed=[]
        for(const file of manifest){
          if(file.path.split('/').some(part=>part.startsWith('.')))continue
          const bytes=this.files.read(key,file.path,10*1024*1024),sha256=digest(bytes)
          if(workFilesBefore.get(file.path)===sha256)continue
          if((total+=bytes.length)>1024*1024||changed.length>=20)throw new Error('本次工作成果超过自动交付上限（20个文件、合计1MB），请缩小成果后重试。')
          changed.push({path:file.path,size:bytes.length,sha256,data:bytes.toString('base64')})
        }
        result={...result,workFiles:changed}
      }catch(error){result={error:error instanceof Error?error.message:'工作成果收集失败。'}}
      this.store.event(g.runId,{type:'result',runtimeSession:{type:g.harness,id:g.systemSessionId},result})
      this.store.event(g.runId,{type:'status',state:'completed'}) // Only after process release / per-Run model authority cleanup.
      this.store.finish(g.runId,result.error?'failed':'completed',manifest)
      try{await this.flush(g.runId)}catch{/* Durable events are retried by the next delivery poll. */}
    }
  }
  private readonly syncedShares=new Set<string>()
  private async syncShares(room:string,agent:string,key:string,workspace:string){
    const receipt=this.store.completed(room,agent).find(row=>(JSON.parse(row.payload) as NodeRunEnvelope).grant.payload.workspaceId===workspace)
    if(!receipt||!this.registration||this.syncedShares.has(receipt.run_id))return
    const response=await this.input.request('/api/hub/runtime'+this.nodePath(`/runs/${encodeURIComponent(receipt.run_id)}/artifacts`),{headers:this.headers(),signal:AbortSignal.timeout(5000)})
    if(!response.ok)return
    const result=await response.json() as {items?:Array<{path:string;sha256:string}>}
    if(Array.isArray(result.items)){this.store.markShared(key,result.items);this.syncedShares.add(receipt.run_id)}
  }
  rootEntries(){return this.store.fileSpaces().map(space=>({workspace_id:`local-group:${space.file_key}`,path:`local-group:${space.file_key}`,name:`${this.store.consent(space.room_id,space.agent_id)?.name||'群任务'} · 本机工作文件`,is_dir:true,size:0,mtime:0,protected:true,storage:'local',space_kind:'group-draft'}))}
  async handle(request:Request):Promise<Response|undefined>{
    const url=new URL(request.url),match=/^\/api\/desktop\/group\/rooms\/([^/]+)\/agents\/([^/]+)(?:\/(publish))?$/.exec(url.pathname)
    const spaces=/^\/api\/desktop\/group\/rooms\/([^/]+)\/file-spaces$/.exec(url.pathname)
    const permission=/^\/api\/desktop\/group\/rooms\/([^/]+)\/(permissions|approvals)(?:\/([^/]+))?$/.exec(url.pathname)
    const file=/^\/api\/workspace\/workspaces\/(local-group%3A[^/]+|local-group:[^/]+)\/files(?:\/(tree|read|download|directory|new|content|share))?$/i.exec(url.pathname)
    if(!match&&!file&&!permission&&!spaces)return undefined
    try{
      if(spaces){
        if(request.method!=='GET')throw new LocalDataError(405,'不支持此操作。')
        const room=decodeURIComponent(spaces[1]),response=await this.input.request(`/api/hub/rooms/${encodeURIComponent(room)}/members`,{signal:AbortSignal.timeout(12_000)})
        if(!response.ok)throw new LocalDataError(response.status,'无法确认群成员权限。')
        const value=await response.json() as {items:Array<{agent?:{id:string;name:string;createdBy:string}}>}
        const workspace=url.searchParams.get('workspace_id')||''
        const items=this.store.fileSpaces().filter(space=>space.room_id===room&&space.workspace_id===workspace).flatMap(space=>{
          const agent=value.items.find(item=>item.agent?.id===space.agent_id)?.agent
          if(!agent||agent.createdBy!==this.input.user.username)return []
          const busy=[...this.active.values()].some(run=>run.envelope.roomId===room&&run.envelope.grant.payload.agentId===space.agent_id&&run.envelope.grant.payload.workspaceId===space.workspace_id)
          return [{id:`local-group:${space.file_key}`,name:`${agent.name} · 本机`,storage:'local',agent_id:agent.id,read_only:busy,busy}]
        })
        return Response.json({items})
      }
      if(permission){
        const room=decodeURIComponent(permission[1]),kind=permission[2]
        if(kind==='permissions'){
          if(request.method==='GET')return Response.json({mode:this.store.roomPermissionMode(room)})
          if(request.method!=='POST')throw new LocalDataError(405,'不支持此操作。')
          if([...this.active.values()].some(active=>active.envelope.roomId===room))throw new LocalDataError(409,'请先停止当前群任务，再更改权限。')
          const body=await request.json() as {mode?:unknown}
          if(!['request','auto','full'].includes(String(body.mode)))throw new LocalDataError(422,'请选择权限模式。')
          this.store.setRoomPermissionMode(room,String(body.mode));return Response.json({mode:body.mode})
        }
        const runs=[...this.active.values()].filter(active=>active.envelope.roomId===room)
        if(request.method==='GET')return Response.json({items:runs.flatMap(active=>active.nativeApprovals.list().map(item=>({id:item.id,session_id:item.sessionId,tool_name:item.toolName,tool_input:item.toolInput,severity:item.severity,summary:item.summary,created_at:item.createdAt,timeout_ms:item.timeoutMs,agent_id:active.envelope.grant.payload.agentId,agent_name:active.envelope.agent.name,job_id:active.envelope.grant.payload.runId,local_device:true})))})
        const matches=permission[3]?runs.filter(active=>active.nativeApprovals.list().some(item=>item.id===decodeURIComponent(permission[3]))):[]
        const active=matches.length===1?matches[0]:undefined
        if(request.method!=='POST'||!permission[3]||!active)throw new LocalDataError(404,'审批已结束。')
        const body=await request.json() as {decision?:unknown}
        try{active.nativeApprovals.decide(decodeURIComponent(permission[3]),body.decision)}catch{throw new LocalDataError(409,'审批已结束或决定无效。')}
        return Response.json({decision:body.decision})
      }
      if(file){
        const id=decodeURIComponent(file[1]).slice('local-group:'.length),consent=this.store.fileSpaces().find(item=>item.file_key===id)
        if(!consent)throw new LocalDataError(404,'文件区不存在。')
        const path=url.searchParams.get('path')||'',kind=file[2]
        if(request.method!=='GET'){
          if([...this.active.values()].some(run=>run.envelope.roomId===consent.room_id&&run.envelope.grant.payload.agentId===consent.agent_id&&run.envelope.grant.payload.workspaceId===consent.workspace_id))throw new LocalDataError(409,'智能体正在使用这个工作区，请等待执行结束后编辑。')
          if(request.method==='DELETE'){if(!path||path.split('/').some(part=>part.startsWith('.')))throw new LocalDataError(422,'文件路径无效。');this.files.remove(id,path);return Response.json({deleted:path})}
          if(!kind&&request.method==='POST'){
            const form=await request.formData(),upload=form.get('file'),directory=String(form.get('path')||'')
            if(!(upload instanceof File)||!upload.name||/[\\/]/.test(upload.name))throw new LocalDataError(422,'请选择有效文件。')
            const target=[directory,upload.name].filter(Boolean).join('/')
            if(target.split('/').some(part=>part.startsWith('.')))throw new LocalDataError(422,'文件路径无效。')
            if(upload.size>20*1024*1024)throw new LocalDataError(413,'文件不能超过 20 MB。')
            const bytes=new Uint8Array(await upload.arrayBuffer())
            // Recheck after the asynchronous upload read.
            if([...this.active.values()].some(run=>run.envelope.roomId===consent.room_id&&run.envelope.grant.payload.agentId===consent.agent_id))throw new LocalDataError(409,'智能体正在使用这个工作区。')
            this.files.write(id,target,bytes);return Response.json({path:target,size:bytes.length}, {status:201})
          }
          const input=await request.json() as {path?:string;content?:string;expected_content?:string;from_path?:string;to_path?:string}
          if([...this.active.values()].some(run=>run.envelope.roomId===consent.room_id&&run.envelope.grant.payload.agentId===consent.agent_id))throw new LocalDataError(409,'智能体正在使用这个工作区。')
          if([input.path,input.from_path,input.to_path].some(value=>typeof value==='string'&&value.split('/').some(part=>part.startsWith('.'))))throw new LocalDataError(422,'文件路径无效。')
          if(kind==='share'&&request.method==='POST'&&typeof input.path==='string'){
            const bytes=this.files.read(id,input.path,10*1024*1024)
            const response=await this.input.request(`/api/workspace/rooms/${encodeURIComponent(consent.room_id)}/files/share`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({workspace_id:consent.workspace_id,agent_id:consent.agent_id,file:{path:input.path,sha256:digest(bytes),size:bytes.length,data:bytes.toString('base64')}}),signal:AbortSignal.timeout(30_000)})
            return response
          }
          if(kind==='content'&&request.method==='PUT'&&typeof input.path==='string'&&typeof input.content==='string'&&typeof input.expected_content==='string'){this.files.updateText(id,input.path,input.content,input.expected_content);return Response.json({path:input.path})}
          if(kind==='new'&&request.method==='POST'&&typeof input.path==='string'&&typeof input.content==='string'){this.files.create(id,input.path,input.content);return Response.json({path:input.path},{status:201})}
          if(kind==='directory'&&request.method==='POST'&&typeof input.path==='string'){this.files.mkdir(id,input.path);return Response.json({path:input.path},{status:201})}
          if(!kind&&request.method==='PATCH'&&typeof input.from_path==='string'&&typeof input.to_path==='string'){this.files.move(id,input.from_path,input.to_path);return Response.json({path:input.to_path})}
          throw new LocalDataError(422,'文件操作无效。')
        }
        if(kind==='tree')return Response.json({files:this.files.tree(id)})
        if(kind==='read')return Response.json({content:this.files.read(id,path).toString('utf8')})
        if(kind==='download'){const file=this.files.download(id,path);return new Response(new Uint8Array(file.bytes),{headers:localDownloadHeaders(file.filename)})}
        return Response.json({entries:this.files.list(id,path)})
      }
      const room=decodeURIComponent(match![1]),agent=decodeURIComponent(match![2])
      const roomResponse=await this.input.request(`/api/hub/rooms/${encodeURIComponent(room)}`,{signal:AbortSignal.timeout(12_000)})
      if(!roomResponse.ok)throw new LocalDataError(roomResponse.status,'无法确认群聊权限。')
      const currentRoom=await roomResponse.json() as {workspace_id:string}
      const key=this.store.consent(room,agent)?this.store.filesKey(room,agent,currentRoom.workspace_id):resource(room,agent)

      if(request.method==='GET')await this.syncShares(room,agent,key,currentRoom.workspace_id).catch(()=>undefined)
      if(request.method==='GET')return Response.json({enabled:Boolean(this.store.consent(room,agent)?.enabled&&this.store.consent(room,agent)?.workspace_id===currentRoom.workspace_id),connected:Boolean(this.registration),running:[...this.active.values()].some(active=>active.envelope.roomId===room&&active.envelope.grant.payload.agentId===agent),files:this.store.consent(room,agent)?this.files.tree(key).slice(0,500):[],runs:this.store.completed(room,agent).filter(row=>(JSON.parse(row.payload) as NodeRunEnvelope).grant.payload.workspaceId===currentRoom.workspace_id).map(row=>({run_id:row.run_id,files:(JSON.parse(row.manifest) as Array<{path:string;sha256:string;size:number}>).map(file=>({...file,shared:this.store.fileShared(key,file.path,file.sha256)}))})),workspace_id:`local-group:${key}`})
      if(request.method!=='POST')throw new LocalDataError(405,'不支持此操作。')
      const text=await request.text();if(text.length>64*1024)throw new LocalDataError(413,'请求过大。')
      const body=JSON.parse(text) as {enabled?:boolean;automatic?:boolean;name?:string;run_id?:string;paths?:string[]}
      if(match![3]==='publish'){
        if([...this.active.values()].some(active=>active.envelope.roomId===room&&active.envelope.grant.payload.agentId===agent))throw new LocalDataError(409,'请等待当前执行结束。')
        const receipt=this.store.completed(room,agent).find(row=>row.run_id===body.run_id)
        if(!receipt||!Array.isArray(body.paths)||!body.paths.length||body.paths.length>20)throw new LocalDataError(422,'请选择要发布的成果。')
        const manifest=JSON.parse(receipt.manifest) as Array<{path:string;sha256:string;size:number}>
        const receiptSpace=(JSON.parse(receipt.payload) as NodeRunEnvelope).grant.payload.workspaceId
        const receiptKey=this.store.filesKey(room,agent,receiptSpace)
        const files=body.paths.map(path=>{const entry=manifest.find(item=>item.path===path),bytes=this.files.read(receiptKey,path,10*1024*1024);if(!entry||digest(bytes)!==entry.sha256)throw new LocalDataError(409,'文件已经变化，请选择本次执行的成果。');return {...entry,data:bytes.toString('base64')}})
        const result=await this.json(this.nodePath(`/runs/${encodeURIComponent(receipt.run_id)}/publish`),{files},this.headers())
        this.store.markShared(receiptKey,files)
        return Response.json(result)
      }
      if(typeof body.enabled!=='boolean')throw new LocalDataError(422,'请选择执行方式。')
      if(body.automatic){
        if(body.enabled!==true)throw new LocalDataError(422,'自动配置只能启用执行。')
        const response=await this.input.request(`/api/hub/rooms/${encodeURIComponent(room)}/members`,{signal:AbortSignal.timeout(12_000)})
        if(!response.ok)throw new LocalDataError(response.status,'无法确认智能体拥有者和执行方式。')
        const members=await response.json() as {items:Array<{agent?:{id:string;createdBy:string;harnessKind:string;roomExecution?:{configured:boolean}}}>}
        const member=members.items.find(item=>item.agent?.id===agent)?.agent
        if(!member||member.createdBy!==this.input.user.username)return Response.json({skipped:true})
        if(!(this.input.harnesses||['pi']).includes(member.harnessKind))return Response.json({skipped:true})
        // Never replace another device, a server executor or an explicit opt-out.
        if(typeof member.roomExecution?.configured!=='boolean')throw new LocalDataError(409,'请更新 Hub 后重试自动配置。')
        if(member.roomExecution?.configured||this.store.consent(room,agent))return Response.json({skipped:true})
        if(!this.registration)throw new LocalDataError(409,'本机执行尚未连接，请稍后在成员资料中重试。')
      }
      let workspaceId=this.store.consent(room,agent)?.workspace_id||''
      if(body.enabled){
        const response=await this.input.request(`/api/hub/rooms/${encodeURIComponent(room)}`,{signal:AbortSignal.timeout(12_000)})
        if(!response.ok)throw new LocalDataError(response.status,'无法确认群聊权限。')
        const value=await response.json() as {workspace_id?:string};workspaceId=String(value.workspace_id||'')
        if(!workspaceId)throw new LocalDataError(409,'群文件区尚未就绪。')
      }
      // A local consent is not a confirmed Hub binding. Keep execution disabled
      // until the Hub accepts it, including when retrying a stale local consent.
      this.store.allow(room,agent,String(body.name||'群任务成果').slice(0,120),false,workspaceId)
      this.store.filesKey(room,agent,workspaceId)
      if(!body.enabled)for(const active of this.active.values())if(active.envelope.roomId===room&&active.envelope.grant.payload.agentId===agent){this.stop(active);await active.child?.process.stop()}
      const result=await this.json(this.nodePath('/bindings'),{roomId:room,agentId:agent,enabled:body.enabled,automatic:body.automatic===true},this.headers())
      if(result.skipped)return Response.json(result)
      if(body.enabled)this.store.allow(room,agent,String(body.name||'群任务成果').slice(0,120),true,workspaceId)
      return Response.json(result)
    }catch(error){return Response.json({detail:error instanceof LocalDataError?error.message:'操作失败，请重试。'},{status:error instanceof LocalDataError?error.status:500})}
  }
  close():Promise<void>{return this.closePromise??=this.shutdown()}
  get hasActiveWork(){return this.active.size>0||Boolean(this.input.remoteTools?.busyAgents().length)||Boolean(this.input.nativeTasks?.busyAgents().length)}
  private async shutdown(){
    this.closing=true
    const peers=await Promise.allSettled([this.input.remoteFiles?.close(),this.input.remoteTools?.close(),this.input.privateTasks?.close(),this.input.nativeTasks?.close()])
    this.abortRequests.abort();this.wakePoll?.()
    const active=[...this.active.values()];for(const run of active)this.stop(run)
    await Promise.allSettled(active.map(async run=>{await run.child?.process.stop().catch(()=>undefined);await run.done}))
    try{if(this.registration)await this.input.request('/api/hub/runtime'+this.nodePath('/revoke'),{method:'POST',headers:{...this.headers(),'Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(3000)})}catch{}
    this.abortRequests.abort();await this.loop;await this.factory?.close?.();this.store.close()
    const failure=peers.find(result=>result.status==='rejected');if(failure?.status==='rejected')throw failure.reason
  }
}
