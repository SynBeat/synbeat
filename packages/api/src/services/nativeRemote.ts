import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import {HttpError} from '@synbeat/core'
import {NATIVE_STREAM,NATIVE_STREAM_INTERRUPTED,NATIVE_DRAFT_SESSION_ID,isNativeRemoteRead,validProjectFilePath,type NativeRemoteCommand,type NativeRemoteReply} from '@synbeat/types'

const id=z.string().regex(/^[a-zA-Z0-9_:-][a-zA-Z0-9_.:-]{0,159}$/)
const payload=z.object({
  connectionId:id,bindingRevision:z.number().int().positive(),
  action:z.discriminatedUnion('kind',[
    z.object({kind:z.literal('folders')}).strict(),
    z.object({kind:z.literal('warm'),workspaceGrantId:id}).strict(),
    z.object({kind:z.literal('projects'),projectId:z.string().uuid().optional()}).strict(),
    z.object({kind:z.literal('projectFiles'),workspaceGrantId:id,operation:z.enum(['directory','read','download']),
      path:z.string().max(2048).refine(validProjectFilePath)}).strict(),
    z.object({kind:z.literal('history'),workspaceGrantId:id,operation:z.enum(['list','current','preview','resume','fork']),ref:z.string().uuid().optional()}).strict(),
    z.object({kind:z.literal('codexWriter'),workspaceGrantId:id}).strict(),
    z.object({kind:z.literal('codexFork'),workspaceGrantId:id,sourceSessionId:id}).strict(),
    z.object({kind:z.literal('permission'),mode:z.enum(['request','full'])}).strict(),
    z.object({kind:z.literal('view'),follow:id.optional(),before:id.optional(),ifNoneMatch:z.string().regex(/^[a-f0-9]{64}$/).optional(),cursor:z.number().int().nonnegative().optional()}).strict(),
    z.object({kind:z.literal('toolDetail'),taskId:id,index:z.number().int().min(0).max(63),revision:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
    z.object({kind:z.literal('submit'),requestId:id,workspaceGrantId:id,message:z.string().min(1).max(256000)}).strict(),
    z.object({kind:z.literal('cancel'),taskId:id}).strict(),
    z.object({kind:z.literal('review'),taskId:id,processStopped:z.literal(true),filesChecked:z.literal(true)}).strict(),
    z.object({kind:z.literal('decision'),taskId:id,approvalId:id,digest:z.string().regex(/^[a-f0-9]{64}$/),decision:z.enum(['approved','rejected'])}).strict()
  ])
}).strict()
export type RemoteOwner={organizationId:string;userId:number;nodeId:string;epoch:string}
export type RemoteTarget=RemoteOwner & {connectionId:string;bindingRevision:number;harness:'codex'|'claude-code'}
const key=(o:RemoteOwner)=>JSON.stringify([o.organizationId,o.userId,o.nodeId,o.epoch])
// The Hub can accept new actions before the desktop in this checkout supports them.
// Only relay actions allowed by the strict request schema.
type RelayCommand=Omit<NativeRemoteCommand,'action'>&{action:z.infer<typeof payload>['action']}
const duration=z.number().int().nonnegative().max(600000)
const timings=z.object({bindingMs:duration.optional(),prepareMs:duration.optional(),publishMs:duration.optional(),
  submitMs:duration.optional(),desktopMs:duration.optional()}).strict()
type Trace={claimedAt?:number;firstAt?:number;desktop?:z.infer<typeof timings>;frames?:number}
type Pending={device:string;owner:RemoteOwner;command:RelayCommand;claimed:boolean;trace?:Trace;push?:(frame:NativeRemoteReply)=>Promise<void>;finish:(reply:NativeRemoteReply)=>void
  /** The socket that claimed a read, until the first valid response on either transport. */
  awaitingFirst?:unknown
  /** The node connection that carried this request's frames, when it is not HTTP.
   * Only that connection may end it by closing. */
  carrier?:unknown}
const failure=(status:number,detail:string)=>({status,body:{detail}})
// The source is verified when a stream starts. Later frames re-verify at this
// cadence at most, so a stream costs one lookup per second instead of one per frame.
const AUTHORIZE_INTERVAL_MS=1000
// An HTTP poll or a replacement socket can take over after a disconnect.
// Fail quickly if neither arrives. Never reset the original request deadline.
const RECLAIM_MS=3500

/** Short-lived rendezvous for a live owner request. No stored replies, background
 * commands or write retries. Actual work still goes through the signed native queue.
 * This bridge requires the phone and device to reach the same API instance. */
export class NativeRemoteRelay {
  // One random label per relay, never a user, machine, project or chat ID.
  private readonly instance=randomUUID().slice(0,8)
  constructor(private readonly metrics=process.env.SYNBEAT_NATIVE_TIMINGS==='1'){
    if(metrics)console.info('native-relay',{instance:this.instance,event:'started'})
  }
  private pending=new Map<string,Pending>()
  private seen=new Map<string,number>()
  // Keep the wait outside database transactions. A wake-up conveys no data:
  // authenticate again before claiming a batch, just like the regular poll.
  private waiters=new Map<string,()=>void>()
  private listeners=new Set<(owner:RemoteOwner)=>void>()
  /** A command was queued for a device. A wake carries no data: the node must
   * still claim through poll(), which authenticates again. */
  onQueued(listener:(owner:RemoteOwner)=>void){this.listeners.add(listener);return()=>{this.listeners.delete(listener)}}
  async wait(authorize:()=>Promise<RemoteOwner>|RemoteOwner,signal:AbortSignal){
    const owner=await authorize(),device=key(owner)
    if(signal.aborted)return []
    if(![...this.pending.values()].some(item=>item.device===device&&!item.claimed)){
      if(this.waiters.has(device)||this.waiters.size>=4096)throw new HttpError(429,'已有请求在等待。')
      const ready=await new Promise<boolean>(resolve=>{
        const finish=(available:boolean)=>{
          clearTimeout(timer)
          signal.removeEventListener('abort',stop)
          this.waiters.delete(device)
          resolve(available)
        }
        const stop=()=>finish(false)
        const timer=setTimeout(stop,15000)
        this.waiters.set(device,()=>finish(true))
        signal.addEventListener('abort',stop,{once:true})
      })
      if(!ready)return []
    }
    const current=await authorize()
    if(signal.aborted||key(current)!==device)return []
    return this.poll(current)
  }
  /** A device with a live long poll is woken directly. Its short poll must not
   * claim the command first and leave the long poll empty. */
  waiting(owner:RemoteOwner){return this.waiters.has(key(owner))}
  poll(owner:RemoteOwner,channel?:unknown){
    const device=key(owner),now=Date.now()
    if(this.seen.size>=4096)for(const [k,stamp] of this.seen)if(stamp<now-30000)this.seen.delete(k)
    if(this.seen.size<4096||this.seen.has(device))this.seen.set(device,now)
    const commands:RelayCommand[]=[]
    for(const item of this.pending.values()){
      if(item.device!==device||item.claimed)continue
      item.claimed=true
      if(channel!==undefined&&isNativeRemoteRead(item.command.action))item.awaitingFirst=channel
      if(item.trace)item.trace.claimedAt=performance.now()
      commands.push(item.command)
      if(commands.length===4)break
    }
    return commands
  }
  /** `carrier` names the node connection a reply arrived on. Such a stream
   * cannot survive the loss of that connection: frames sent on it are confirmed
   * only by the reply that follows them, and may be missing when it closes. */
  async answer(owner:RemoteOwner,requestId:string,value:unknown,carrier?:unknown){
    const existing=this.pending.get(requestId)
    if(!existing?.claimed||existing.device!==key(owner))throw new HttpError(404,'远程请求已结束。')
    const result=z.object({status:z.number().int().min(200).max(599),body:z.unknown(),more:z.literal(true).optional(),timings:timings.optional()}).strict().safeParse(value)
    if(!result.success||result.data.body===undefined)throw new HttpError(422,'远程响应格式无效。')
    if(result.data.more&&(!existing.push||result.data.status!==200))throw new HttpError(422,'此请求不支持持续响应。')
    existing.awaitingFirst=undefined
    if(carrier!==undefined)existing.carrier=carrier
    if(existing.trace){
      existing.trace.firstAt??=performance.now()
      existing.trace.desktop??=result.data.timings
      existing.trace.frames=(existing.trace.frames??0)+1
    }
    if(result.data.more){
      await existing.push!({status:200,body:result.data.body})
    }else existing.finish({status:result.data.status,body:result.data.body})
    return {ok:true}
  }
  /** Unanswered reads may restart once. A stream already in progress ends
   * immediately so the owner resyncs instead of continuing after a gap.
   * A replaced socket must never end work on its successor. */
  interrupted(owner:RemoteOwner,carrier:unknown){
    if(carrier===undefined)return 0
    const device=key(owner),lost=[...this.pending.values()].filter(item=>item.device===device&&(item.carrier===carrier||item.awaitingFirst===carrier))
    for(const item of lost)item.finish(NATIVE_STREAM_INTERRUPTED)
    return lost.length
  }
  /** The execution source changed or was revoked. Nothing in flight may finish
   * against it, on any transport. */
  revoke(matches:(command:RelayCommand)=>boolean){
    const cut=[...this.pending.values()].filter(item=>matches(item.command))
    for(const item of cut)item.finish(failure(409,'原生执行来源已变化，请刷新。'))
    return cut.length
  }
  /** A member lost this organization. Nothing of theirs is delivered after it. */
  revokeOwner(matches:(owner:RemoteOwner)=>boolean){
    const cut=[...this.pending.values()].filter(item=>matches(item.owner))
    for(const item of cut)item.finish(failure(403,'你已无权访问此组织。'))
    return cut.length
  }
  // V3 also streams read-only snapshots and tool details. Never stream a write.
  stream(agentId:string,sessionId:string,input:unknown,signal:AbortSignal,authorize:()=>Promise<RemoteTarget>|RemoteTarget,longStream=false,parts=false){
    const parsed=payload.safeParse(input)
    const action=parsed.success?parsed.data.action:undefined
    if(!(action?.kind==='view'&&(parts||action.follow)||parts&&action?.kind==='toolDetail'))
      throw new HttpError(422,'请指定要读取的任务。')
    const stop=new AbortController(),encoder=new TextEncoder()
    const lifetime=AbortSignal.any([signal,stop.signal])
    const body=new ReadableStream<Uint8Array>({
      start:controller=>{
        const write=(event:string,frame:NativeRemoteReply)=>{
          if(lifetime.aborted)return
          if((controller.desiredSize??0)<(parts?0:-4)){
            // The owner has stopped reading. Say that the stream ended: a bare close
            // reaches every client as a lost connection to the computer.
            controller.enqueue(encoder.encode('event: native.end\ndata: '+JSON.stringify({status:NATIVE_STREAM_INTERRUPTED.status,body:{...NATIVE_STREAM_INTERRUPTED.body}})+'\n\n'))
            stop.abort();controller.close();return
          }
          controller.enqueue(encoder.encode('event: '+event+'\ndata: '+JSON.stringify(frame)+'\n\n'))
        }
        // A quiet model turn must not look like a dead stream: proxies drop a
        // silent response and the phone cancels an idle reader. Comments carry no event.
        const heartbeat=setInterval(()=>{
          if(lifetime.aborted)return
          try{controller.enqueue(encoder.encode(': ping\n\n'))}catch{stop.abort()}
        },15000)
        heartbeat.unref?.()
        void this.exchange(agentId,sessionId,input,lifetime,authorize,reply=>write('native.progress',reply),longStream,parts)
          .then(reply=>write('native.end',reply),e=>write('native.end',failure(e instanceof HttpError?e.statusCode:503,'会话状态已变化，请刷新。')))
          .finally(()=>{clearInterval(heartbeat);if(!stop.signal.aborted)controller.close()})
      },
      cancel:()=>stop.abort()
    },parts?{highWaterMark:NATIVE_STREAM.bufferBytes,size:chunk=>chunk.byteLength}:undefined)
    return new Response(body,{headers:{'Content-Type':'text/event-stream','Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'}})
  }
  async exchange(agentId:string,sessionId:string,input:unknown,signal:AbortSignal,authorize:()=>Promise<RemoteTarget>|RemoteTarget,notify?:(reply:NativeRemoteReply)=>void,longStream=false,parts=false){
    const started=performance.now()
    const parsed=payload.safeParse(input)
    if(!parsed.success||!id.safeParse(agentId).success||!id.safeParse(sessionId).success)throw new HttpError(422,'远程请求格式无效。')
    const {connectionId,bindingRevision,action}=parsed.data
    if(action.kind==='toolDetail'&&(!parts||!notify))throw new HttpError(422,'请使用分块读取工具详情。')
    if(action.kind==='projectFiles'&&action.operation!=='directory'&&!action.path)throw new HttpError(422,'请选择文件。')
    if(action.kind==='history'&&(['preview','resume','fork'].includes(action.operation)!==!!action.ref))
      throw new HttpError(422,'请从当前目录选择会话。')
    if(sessionId===NATIVE_DRAFT_SESSION_ID&&action.kind!=='folders'&&action.kind!=='projects'&&action.kind!=='projectFiles'&&
       !(action.kind==='history'&&['list','preview'].includes(action.operation)))throw new HttpError(422,'请先创建会话。')
    const current=await authorize(),device=key(current)
    const same=(target:RemoteTarget)=>key(target)===device&&target.connectionId===connectionId&&target.bindingRevision===bindingRevision&&target.harness===current.harness
    if(!same(current))throw new HttpError(409,'原生执行来源已变化，请刷新。')
    if((this.seen.get(device)??0)<Date.now()-30000){
      if(this.metrics)console.info('native-relay',{instance:this.instance,event:'device-not-seen',action:action.kind})
      return failure(503,'请在已连接的电脑上打开支持远程私聊的 SynBeat，并保持在线。')
    }
    const queued=performance.now()
    const trace:Trace|undefined=this.metrics?{}:undefined
    const extended=!!notify&&longStream
    const timeout=extended?NATIVE_STREAM.relayMs:['warm','submit','projects','codexFork','history'].includes(action.kind)?70000:15000
    let carried:Pending|undefined
    const attempt=(retry:boolean)=>new Promise<NativeRemoteReply>(resolve=>{
      // Reauthorization for a retry can yield the old slot to a different request.
      if(this.pending.size>=512||[...this.pending.values()].filter(v=>v.device===device).length>=12){
        resolve(failure(429,'远程请求过多，请稍后重试。'))
        return
      }
      const token=randomUUID()
      const command:RelayCommand={id:token,agentId,sessionId,connectionId,bindingRevision,harness:current.harness,action,...(notify?{stream:true as const}:{}),
        ...(extended?{longStream:true as const}:{}),...(parts&&notify?{parts:true as const}:{}),...(trace?{measure:true as const}:{})}
      let reclaim:ReturnType<typeof setTimeout>|undefined
      const finish=(reply:NativeRemoteReply)=>{
        clearTimeout(timer)
        clearTimeout(reclaim)
        signal.removeEventListener('abort',abort)
        this.pending.delete(token)
        resolve(reply)
      }
      const abort=()=>finish(failure(408,'远程请求已中止。'))
      const timer=setTimeout(()=>finish(failure(504,'电脑未及时响应，请刷新会话核对结果。')),Math.max(0,timeout-(performance.now()-queued)))
      // The first frame always re-verifies: the node has done its work since the
      // request was authorized, which is where a revocation is most likely to fall.
      let verified=-Infinity
      const push=notify?async(reply:NativeRemoteReply)=>{
        // The source was verified when the request started and is checked again
        // when it ends. Mid-stream, re-verify at most once per interval: a revoked
        // lookup must still end the stream, within that bound.
        if(performance.now()-verified>=AUTHORIZE_INTERVAL_MS){
          try {
            if(!same(await authorize()))throw new HttpError(409,'原生执行来源已变化。')
          } catch(error) {
            finish(failure(409,'原生执行来源已变化，请刷新。'))
            throw error
          }
          verified=performance.now()
        }
        if(this.pending.has(token)&&!signal.aborted)notify(reply)
      }:undefined
      carried={device,owner:current,command,claimed:false,finish,push,trace};this.pending.set(token,carried)
      if(retry)reclaim=setTimeout(()=>{if(!this.pending.get(token)?.claimed)finish(NATIVE_STREAM_INTERRUPTED)},RECLAIM_MS)
      signal.addEventListener('abort',abort,{once:true})
      if(signal.aborted)abort()
      else{
        this.waiters.get(device)?.()
        // Errors in a listener must not fail the owner's request.
        for(const listener of [...this.listeners])try{listener(current)}catch{/* The poll loop still claims in time. */}
      }
    })
    let result=await attempt(false)
    // Only a read lost before the first frame can restart transparently. Once
    // progress is visible, let the owner resync. A fresh ID rejects late frames.
    if(carried?.awaitingFirst!==undefined&&!signal.aborted&&result===NATIVE_STREAM_INTERRUPTED){
      if(!same(await authorize()))throw new HttpError(409,'原生执行来源已变化，请刷新。')
      if(!signal.aborted&&performance.now()-queued<timeout)result=await attempt(true)
    }
    let status=result.status
    try{
      if(!signal.aborted&&!same(await authorize()))throw new HttpError(409,'原生执行来源已变化，请刷新。')
      return result
    }catch(error){
      status=error instanceof HttpError?error.statusCode:503
      throw error
    }finally{
      // frames and socket show how much of a stream rode the node channel instead of HTTP answers.
      if(trace)console.info('native-relay',{instance:this.instance,event:'exchange',action:action.kind,stream:!!notify,status,frames:trace.frames??0,socket:!!carried?.carrier,
        authorizeMs:Math.round(queued-started),queueMs:trace.claimedAt===undefined?null:Math.round(trace.claimedAt-queued),
        firstReplyMs:trace.firstAt===undefined?null:Math.round(trace.firstAt-started),
        totalMs:Math.round(performance.now()-started),...trace.desktop})
    }
  }
}
