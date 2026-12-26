import type { DesktopDeviceFilePeer } from './deviceFilePeer.js'
import type { PrivateTaskPeer } from './privateTaskPeer.js'
import { checkNativeBatch, type NativeTaskPeer } from './nativeTaskPeer.js'
import type { DesktopRemoteToolPeer } from './remoteToolPeer.js'
import { NATIVE_STREAM, NATIVE_STREAM_INTERRUPTED, NATIVE_STREAM_TOO_LARGE, compactExecutorEvent, isNativeRemoteRead } from '@synbeat/types'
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
import { nativeViewFrames } from './nativeView.js'
import { CHANNEL_DRAIN_BYTES, NodeChannelClient, type NodePollReply, type NodeSocket } from './nodeChannelClient.js'
import type { DesktopHubEventsPeer } from './hubEventsRide.js'

const digest=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex')
const resource=(room:string,agent:string)=>`${room}:${agent}`
// The Hub refreshes its heartbeat from the socket's poll frames. The HTTP
// heartbeat stays as a backstop, well inside the 15s cloud-tool threshold.
// Every node request lives under this prefix on the Hub.
const NODE_RUNTIME_PATH='/api/hub/runtime'
const CHANNEL_HEARTBEAT_MS=15_000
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
  private channel?:NodeChannelClient
  private auxiliaryReady=false
  private nextHeartbeat=0
  notifyNativeSubmission() {
    if(this.closing)return
    // The socket claims at once; no timer is left waiting for the next poll.
    if(this.channel?.connected){this.channel.wake();return}
    if(this.wakePoll)this.wakePoll()
    else this.nativeSubmitted=true
  }
  private readonly abortRequests=new AbortController()
  constructor(private readonly input:{stateRoot:string;filesRoot:string;deviceId:string;user:DesktopIdentity;harnesses?:readonly string[];
    request(path:string,init?:RequestInit):Promise<Response>;
    /** Opens the node channel when the Hub advertises it. `path` is a complete
     * request path under the Hub's node runtime prefix, the same kind `request`
     * takes. Absent means HTTP polling only. */
    openSocket?(path:string,signal:AbortSignal):Promise<NodeSocket>;
    privateTasks?:PrivateTaskPeer;
    nativeTasks?:NativeTaskPeer;
    windowsNativeExecution?:boolean;
    remoteTools?:DesktopRemoteToolPeer;
    remoteFiles?:DesktopDeviceFilePeer;
    /** Carries the desktop app's event feed on the node channel while the Hub offers it. */
    hubEvents?:DesktopHubEventsPeer;
    onDiagnostic?(message:string):void;
    /** One summary per relayed request, for the device log: what the phone asked, how the
     * computer answered and how long it took. The request's own content is not included. */
    onRelay?(summary:{action:string;status:number;deliveryError?:number;durationMs:number;frames:number;transport:'socket'|'http'}):void;
    factory(registration:ExecutionNodeRegistration,forward:(runId:string,family:string,body:Uint8Array,signal:AbortSignal,headers?:Record<string,string>)=>Promise<Response>):LocalExecutionFactory}){
    this.store=new GroupStore(input.stateRoot);this.files=new PrivateFiles(input.filesRoot)
  }
  private async json(path:string,body:unknown,headers:Record<string,string>={},signal?:AbortSignal,timeoutMs=12_000){
    const response=await this.input.request(NODE_RUNTIME_PATH+path,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body),signal:AbortSignal.any([this.abortRequests.signal,AbortSignal.timeout(timeoutMs),...(signal?[signal]:[])])})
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
    this.input.onDiagnostic?.('node-registered')
    // Installed CLIs have their own identity, binary and workspace checks.
    try { await this.input.nativeTasks?.connected(this.registration,(suffix,body)=>this.json(this.nodePath(suffix),body,this.headers())) }
    catch { this.input.onDiagnostic?.('native-node-start-failed') }
    if(this.closing)throw new Error('Desktop session ended')
    if(startup){
      // Only the split-queue Hub can deliver native work without also claiming
      // bundled work. Start the socket AND its HTTP fallback once, as soon as
      // this login has recovered its own native journal. Legacy /poll must wait.
      const earlyNative=this.registration.control?.managedTasks===false&&this.registration.control.nativeTasks
        &&this.input.nativeTasks?.nodeId===this.registration.nodeId&&Boolean(this.registration.nodeId)
      if(earlyNative)this.startDelivery()
      const heartbeat=earlyNative?undefined:setInterval(()=>{
        if(!this.closing)void this.json(this.nodePath('/heartbeat'),{},this.headers()).catch(()=>undefined)
      },15000)
      try{
        if(startup.tools)startup.resume?.(this.registration,(suffix,body)=>this.json(this.nodePath(suffix),body,this.headers()))
        const peers=await startup.verified()
        if(this.closing)throw new Error('Desktop session ended')
        this.input.remoteTools=peers.remoteTools
        this.input.remoteFiles=peers.remoteFiles
      }catch(error){
        if(earlyNative)await this.close()
        throw error
      }finally{clearInterval(heartbeat)}
    }
    if(this.registration.control?.managedTasks!==false)this.factory=this.input.factory(this.registration,async(runId,family,body,signal,modelHeaders)=>this.input.request(NODE_RUNTIME_PATH+this.nodePath(`/runs/${encodeURIComponent(runId)}/model/${encodeURIComponent(family)}`),{method:'POST',headers:{...modelHeaders,...this.headers(),'Content-Type':'application/json'},body:new Uint8Array(body),signal:AbortSignal.any([signal,this.abortRequests.signal])}))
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
    this.auxiliaryReady=true
    if(!this.loop)this.startDelivery()
    else if(this.input.remoteTools||this.input.remoteFiles){
      this.channel?.wake()
      this.wakePoll?.()
    }
  }
  private startDelivery(){
    this.input.onDiagnostic?.('node-delivery-start')
    if(this.registration!.control?.nodeWebSocket===true&&this.input.openSocket)this.startChannel()
    this.loop=this.registration!.control?.managedTasks===false?this.nativePollLoop():this.pollLoop()
  }
  /** One delivery channel per registration. The HTTP loop keeps serving the other
   * queues and takes native work back the moment the socket drops. */
  private startChannel(){
    this.channel=new NodeChannelClient({
      connect:async()=>{
        // The node token stays in headers. The URL carries a single-use ticket.
        const {ticket}=await this.json(this.nodePath('/ws-ticket'),{},this.headers(),undefined,10_000)
        if(typeof ticket!=='string'||!ticket)throw new LocalDataError(503,'执行服务未返回通道票据。')
        // The socket is opened by the caller from a complete request path, like request(); nodePath() is relative to the node base.
        return this.input.openSocket!(NODE_RUNTIME_PATH+this.nodePath('/ws?ticket='+encodeURIComponent(ticket)),this.abortRequests.signal)
      },
      poll:()=>{
        const poll=this.input.nativeTasks?.pollInput(),carried=this.carriedOnChannel()
        return {active:poll?.active??[],compact:true,
          ...(carried.tools?{tools:this.input.remoteTools!.pollInput()}:{}),...(carried.files?{files:this.input.remoteFiles!.pollInput()}:{})}
      },
      // Lease renewal follows this timer, never the arrival of traffic. A cloud
      // tool Run is kept alive the same way a native task is: by polling.
      interval:()=>{
        const serving=this.input.nativeTasks?.pollInput()?.active.length||(this.carriedOnChannel().tools?this.input.remoteTools!.pollInput().active.length:0)
        return serving?1000:5000
      },
      remote:batch=>this.acceptRemote(batch,true),
      reply:async (reply,pollStarted)=>this.consumeChannel(reply,pollStarted),
      frame:frame=>{
        if(frame.type==='hub.events'){this.input.hubEvents?.page(frame.page);return}
        // The Hub closed the app's event feed. The app opens it again from the cursor it holds.
        if(frame.type==='events.reset'){this.input.hubEvents?.reset(frame.reason==='cursor'?'cursor':'stalled');return}
        // The Hub ended a streamed request. Stop reading for it instead of pushing into nothing.
        if(frame.type!=='remote.stop'||typeof frame.id!=='string')return
        if(this.remoteStopped.size>=64)this.remoteStopped.clear()
        this.remoteStopped.add(frame.id)
        this.remoteWakes.get(frame.id)?.()
      },
      state:connected=>{this.input.onDiagnostic?.('node-channel-'+(connected?'open':'closed'));if(!connected)this.wakePoll?.();this.syncHubEvents()},
      diagnostic:stage=>this.input.onDiagnostic?.('node-channel-'+stage),
    })
    this.channel.start()
  }
  private async consumeChannel(reply:NodePollReply,pollStarted:number){
    // A failed poll or an omitted queue says nothing about active tasks.
    // Only an explicit empty array means the Hub has no live tasks left.
    if(reply.type!=='poll.reply')return
    if(reply.items!=null){
      checkNativeBatch(reply.items)
      if(!this.closing)this.input.nativeTasks?.accept(reply.items,[],reply.preparedSubmit===true,pollStarted)
    }
    // Then the cloud tool and device file queues when the Hub read them for this
    // reply. Let an HTTP read of the same queue finish first: two reads of one
    // queue must not be answered out of order while the channel takes over.
    if(!this.auxiliaryReady)return
    await this.auxInFlight
    if(this.closing)return
    // A field is passed on only when the Hub read that queue. The tool peer ends
    // any Run missing from a reply, so a reply without the field must reach it as
    // no reply at all.
    if(reply.tools!==undefined&&Array.isArray(reply.tools))this.input.remoteTools?.accept(reply.tools)
    if(reply.files!==undefined&&Array.isArray(reply.files))this.input.remoteFiles?.accept(reply.files)
  }
  /** The cloud tool and device file queues this node reads on the channel right now. */
  private carriedOnChannel(){
    const control=this.registration?.control
    if(!this.auxiliaryReady||!this.channel?.connected||!control||control.nodeChannelPolls!==true)return {tools:false,files:false}
    return {tools:Boolean(this.input.remoteTools&&control.sqlCloudTools),files:Boolean(this.input.remoteFiles&&control.deviceFiles)}
  }
  /** Hands the app's event feed to the channel while the Hub pushes event pages,
   * and takes it back the moment the channel drops, so the app reads over HTTP then. */
  private syncHubEvents(){
    const peer=this.input.hubEvents
    if(!peer)return
    const control=this.registration?.control,carried=Boolean(this.channel?.connected&&control?.nodeChannelEvents===true)
    // Only a change is news. The app reopens the feed each time it is told.
    if(carried===this.hubEventsCarried)return
    this.hubEventsCarried=carried
    peer.attach(carried?{
      open:after=>{this.channel?.post({type:'events.open',...(after!==undefined?{after}:{})})},
      ack:cursor=>{this.channel?.post({type:'events.ack',cursor})},
      stop:()=>{this.channel?.post({type:'events.stop'})},
    }:undefined)
  }
  private hubEventsCarried=false
  /** The HTTP loop's read of those queues that has not answered yet. */
  private auxInFlight:Promise<void>|undefined
  // Never await a phone operation in the lease-renewal loop. Submissions and
  // approvals are single-delivery, and a late answer must not replay the action.
  private remoteActiveUntil=0
  private readonly remotePending=new Set<string>()
  private remoteWaiting=false
  private remoteRetryAt=0
  // A phone decision must not queue behind heartbeats, files or tool delivery.
  // A failed wait never retries an action. Normal polls remain the fallback.
  private waitForRemote(supported:boolean){
    if(!supported||!this.input.nativeTasks?.remote||this.closing||this.remoteWaiting||Date.now()<this.remoteRetryAt)return
    this.remoteWaiting=true
    const wait=async()=>{
      let empties=0
      try{
        while(!this.closing&&!this.channel?.connected){
          const started=Date.now()
          const response=await this.json(this.nodePath('/native-tasks/remote-wait'),{},this.headers(),undefined,22000)
          if(!Array.isArray(response.remote))throw Error('Invalid remote wait response')
          this.acceptRemote(response.remote)
          // A fast empty wake means the short poll claimed the command. Keep
          // listening; only repeated empty wakes back off to the poll loop.
          empties=!response.remote.length&&Date.now()-started<1000?empties+1:0
          if(empties>=3)break
        }
      }catch{ /* Try again from a later successful poll. */ }
      // Leaving because the socket took over is not a failure: no cooldown then.
      finally{this.remoteWaiting=false;this.remoteRetryAt=this.channel?.connected?0:Date.now()+5000}
    }
    void wait()
  }
  private acceptRemote(batch?:import('@synbeat/types').NativeRemoteCommand[],fromSocket=false){
    const peer=this.input.nativeTasks
    if(!peer?.remote||!Array.isArray(batch)||this.closing)return
    for(const command of batch.slice(0,4)){
      if(!command||!/^[-a-f0-9]{36}$/.test(command.id)||this.remotePending.has(command.id)||this.remotePending.size>=12)continue
      if(command.action?.kind==='submit'||command.action?.kind==='view'&&command.action.follow)
        this.remoteActiveUntil=Date.now()+4000
      this.remotePending.add(command.id)
      void this.deliverRemote(peer,command,fromSocket).catch(()=>undefined).finally(()=>this.remotePending.delete(command.id))
    }
  }
  /** Streams the Hub has ended: the owner left, the request timed out or this socket replaced another mid-stream. */
  private readonly remoteStopped=new Set<string>()
  private readonly remoteWakes=new Map<string,()=>void>()
  private async deliverRemote(peer:NativeTaskPeer,command:import('@synbeat/types').NativeRemoteCommand,fromSocket=true){
    const path=this.nodePath('/native-tasks/remote/'+command.id)
    const action=command.action
    const follow=command.stream&&action.kind==='view'&&action.follow
    const until=performance.now()+(command.longStream?NATIVE_STREAM.deviceMs:8000)
    let dirty=false,wake:(()=>void)|undefined
    const off=follow?peer.watch?.(follow,()=>{dirty=true;wake?.()}):undefined
    // Only a Hub that said so reads replies off the socket; an older one would
    // drop them silently. The first frame then fixes the transport for the whole
    // stream. Frames sent on two connections have no guaranteed order, and one
    // already sent on the socket can arrive after the first HTTP one, leaving the
    // owner an update with a gap in it.
    const parts=command.stream&&command.parts&&(action.kind==='view'||action.kind==='toolDetail')
    // A command claimed over HTTP has no socket tracked by the Hub. Keep
    // answering it over HTTP even if a socket connected during that poll.
    let wired=fromSocket&&isNativeRemoteRead(action)&&this.registration?.control?.remoteReply===true&&Boolean(this.channel?.connected),sent=false
    // How this request went, for the device log once it has ended.
    const askedAt=performance.now()
    let frames=0,status=0,deliveryError:number|undefined,transport:'socket'|'http'='http'
    const tooLarge={status:413,body:{detail:'会话回传被拒绝，请更新 Hub 和电脑客户端后重试。'}}
    const post=async(frame:import('@synbeat/types').NativeRemoteReply)=>{
      try{await this.json(path,frame,this.headers())}
      catch(error){
        deliveryError=error instanceof LocalDataError?error.status:0
        // An older Hub or proxy can reject the page before the relay sees it.
        // End the pending read with a small error. Never repeat the command.
        if(deliveryError!==413||frame.status===413||action.kind!=='view')throw error
        status=413
        await this.json(path,tooLarge,this.headers())
        return false
      }
      return true
    }
    const sendFrame=async(reply:import('@synbeat/types').NativeRemoteReply,more:boolean)=>{
      frames++;status=reply.status
      // The Hub drops a reply that has no body. Such a frame goes by HTTP, where the fault is visible.
      const frame={...reply,body:reply.body??null,...(more?{more:true}:{})}
      if(!wired)return post(frame)
      if(this.channel?.post({type:'remote.reply',id:command.id,...frame})){sent=true;transport='socket';return true}
      // Nothing has left on the socket yet, so this stream simply uses HTTP from the start.
      if(!sent){wired=false;return post(frame)}
      // Earlier frames may still be in flight on the socket. End the stream over
      // HTTP instead of continuing on a second transport: its owner reads a fresh
      // page, then subscribes again. The Hub may have ended the request already.
      const ended=this.channel?.connected?NATIVE_STREAM_TOO_LARGE:NATIVE_STREAM_INTERRUPTED
      await this.json(path,ended,this.headers()).catch(()=>undefined)
      throw new Error('The stream can no longer be carried on its transport')
    }
    const deliver=async(reply:import('@synbeat/types').NativeRemoteReply,more:boolean)=>{
      if(!parts)return sendFrame(reply,more)
      for(const part of nativeViewFrames(reply,more)){
        while(wired&&this.channel?.connected&&this.channel.buffered>CHANNEL_DRAIN_BYTES){
          if(this.closing||this.remoteStopped.has(command.id)||performance.now()>=until)return false
          await new Promise(resolve=>setTimeout(resolve,25))
        }
        if(this.closing||this.remoteStopped.has(command.id)||!await sendFrame(part.reply,part.more))return false
      }
      return true
    }
    try{
      while(!this.closing){
        dirty=false
        if(this.remoteStopped.has(command.id))return
        // Do not read ahead of a slow socket. Holding the cursor lets the next
        // delta cover everything produced meanwhile, instead of queueing many frames.
        for(let waited=0;wired&&!this.closing&&this.channel&&this.channel.buffered>CHANNEL_DRAIN_BYTES&&waited<1000;waited+=50)
          await new Promise(resolve=>setTimeout(resolve,50))
        if(this.remoteStopped.has(command.id))return
        const start=performance.now()
        const reply:import('@synbeat/types').NativeRemoteReply=await peer.remote!(command).catch(()=>({status:503,body:{detail:'电脑未能完成此操作。'}}))
        if(this.closing)return
        if(command.measure)reply.timings={...reply.timings,desktopMs:Math.round(performance.now()-start)}
        if(!parts&&Buffer.byteLength(JSON.stringify(reply))>11*1024*1024){
          status=413;frames++
          await post(tooLarge)
          return
        }
        const delta=(reply.body as {delta?:import('@synbeat/types').NativeTaskDelta}|null)?.delta
        if(!off||!delta||reply.status!==200||action.kind!=='view'||delta.id!==follow||performance.now()>=until){
          await deliver(reply,false)
          return
        }
        if(!await deliver(reply,true))return
        action.cursor=delta.cursor
        if(!dirty&&!this.closing)await new Promise<void>(resolve=>{
          const signal=this.abortRequests.signal
          const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',done);wake=undefined;this.remoteWakes.delete(command.id);resolve()}
          const timer=setTimeout(done,Math.max(0,Math.min(8000,until-performance.now())))
          wake=done
          this.remoteWakes.set(command.id,done)
          signal.addEventListener('abort',done,{once:true})
          if(signal.aborted)done()
        })
      }
    }finally{
      off?.();this.remoteStopped.delete(command.id);this.remoteWakes.delete(command.id)
      try{this.input.onRelay?.({action:action.kind,status,...(deliveryError!==undefined?{deliveryError}:{}),durationMs:Math.round(performance.now()-askedAt),frames,transport})}catch{/* Diagnostics only. */}
    }
  }
  /** With a live channel and no other queue, the loop only needs the next heartbeat. */
  private pollDelay(){
    if(!this.channel?.connected)return Date.now()<this.remoteActiveUntil?250:1000
    // Only a queue that this loop still reads needs the one-second tick.
    const carried=this.carriedOnChannel()
    const queued=!carried.tools&&Boolean(this.input.remoteTools&&this.registration?.control?.sqlCloudTools)||
      !carried.files&&Boolean(this.input.remoteFiles&&this.registration?.control?.deviceFiles)
    return queued?1000:Math.max(250,this.nextHeartbeat-Date.now())
  }
  private async nativePollLoop(){
    while(!this.closing){
      try{
        if(!this.channel?.connected||Date.now()>=this.nextHeartbeat){
          await this.json(this.nodePath('/heartbeat'),{},this.headers())
          this.nextHeartbeat=Date.now()+CHANNEL_HEARTBEAT_MS
        }
        const input=this.input.nativeTasks?.pollInput()
        // One delivery channel per device: while the socket is up, native work
        // and relay commands arrive there. The moment it drops this loop resumes.
        if(input&&this.registration?.control?.nativeTasks&&!this.channel?.connected){
          const pollStarted=performance.now()
          const response=await this.json(this.nodePath('/native-tasks/poll'),input,{...this.headers(),'X-Synbeat-Native-Compaction':'1','X-Synbeat-Native-Remote':'1'})
          this.acceptRemote(response.remote)
          this.waitForRemote(response.remoteWait===true)
          checkNativeBatch(response.items)
          if(!this.closing)this.input.nativeTasks?.accept(response.items,[],response.preparedSubmit===true,pollStarted)
        }
        // While the channel carries a queue, only the channel reads it. Two readers
        // of the cloud tool queue would answer out of order and end a live Run.
        const carried=this.carriedOnChannel()
        if(this.auxiliaryReady&&(!carried.tools||!carried.files)){
          const reading=(async()=>{
            if(!carried.tools&&this.input.remoteTools&&this.registration?.control?.sqlCloudTools){
              const response=await this.json(this.nodePath('/cloud-tools/poll'),this.input.remoteTools.pollInput(),this.headers())
              if(!this.closing)await this.input.remoteTools.accept(response.items)
            }
            if(!carried.files&&this.input.remoteFiles&&this.registration?.control?.deviceFiles){
              const response=await this.json(this.nodePath('/files/poll'),this.input.remoteFiles.pollInput(),this.headers())
              if(!this.closing)this.input.remoteFiles.accept(response.items)
            }
          })()
          this.auxInFlight=reading.then(()=>undefined,()=>undefined)
          await reading
        }
      }catch(error){
        if(error instanceof LocalDataError&&[401,403,409].includes(error.status)){
          this.input.onDiagnostic?.('device-authority-expired')
          // shutdown waits for this loop. Mark closing synchronously so a late
          // verifier cannot attach peers to an expired registration.
          void this.close().catch(()=>undefined)
          return
        }
      }
      await new Promise<void>(resolve=>{const finish=()=>{clearTimeout(timer);if(this.wakePoll===finish)this.wakePoll=undefined;resolve()};const timer=setTimeout(finish,this.pollDelay());timer.unref();this.wakePoll=finish;if(this.closing||this.nativeSubmitted)finish();this.nativeSubmitted=false})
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
        const pollStarted=performance.now()
        const response=await this.json(this.nodePath('/poll'),{commandCursors:cursors,private_execution:privateInput,tool_execution:toolInput,file_access:this.input.remoteFiles?.pollInput(),native_execution:this.input.nativeTasks?.pollInput()},{...this.headers(),'X-Synbeat-Native-Remote':'1'}) as NodePollResponse & {remoteWait?:boolean;remote?:import('@synbeat/types').NativeRemoteCommand[]}
        if(this.closing)break
        this.acceptRemote(response.remote)
        this.waitForRemote(response.remoteWait===true)
        this.input.remoteFiles?.accept(response.file_requests||[])
        if(this.closing)break
        if(response.native_tasks!=null){
          checkNativeBatch(response.native_tasks)
          this.input.nativeTasks?.accept(response.native_tasks,[...groupBusy,...(this.input.remoteTools?.busyAgents()||[])],false,pollStarted)
        }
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
      const sharedResponse=await this.input.request(NODE_RUNTIME_PATH+this.nodePath(`/runs/${encodeURIComponent(g.runId)}/shared-files`),{headers:this.headers(),signal:active.controller.signal})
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
    const response=await this.input.request(NODE_RUNTIME_PATH+this.nodePath(`/runs/${encodeURIComponent(receipt.run_id)}/artifacts`),{headers:this.headers(),signal:AbortSignal.timeout(5000)})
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
    this.channel?.stop()
    const peers=await Promise.allSettled([this.input.remoteFiles?.close(),this.input.remoteTools?.close(),this.input.privateTasks?.close(),this.input.nativeTasks?.close()])
    this.abortRequests.abort();this.wakePoll?.()
    const active=[...this.active.values()];for(const run of active)this.stop(run)
    await Promise.allSettled(active.map(async run=>{await run.child?.process.stop().catch(()=>undefined);await run.done}))
    try{if(this.registration)await this.input.request(NODE_RUNTIME_PATH+this.nodePath('/revoke'),{method:'POST',headers:{...this.headers(),'Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(3000)})}catch{}
    this.abortRequests.abort();await this.loop;await this.factory?.close?.();this.store.close()
    const failure=peers.find(result=>result.status==='rejected');if(failure?.status==='rejected')throw failure.reason
  }
}
