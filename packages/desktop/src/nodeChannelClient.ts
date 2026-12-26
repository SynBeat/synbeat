import {NATIVE_STREAM,type DeviceFileRequest,type RemoteToolDelivery,type RemoteToolPoll} from '@synbeat/types'

/** The one reply that carries work. Wire shapes are shared with the Hub. */
export type NodePollReply={
  type:'poll.reply'|'poll.error';id?:number|string
  items?:import('@synbeat/types').NativeRuntimeTaskDelivery[]
  remote?:import('@synbeat/types').NativeRemoteCommand[]|null
  preparedSubmit?:boolean
  /** The cloud tool queue and the device file queue, read in the same frame.
   * A field is present only when the Hub read that queue for this reply. */
  tools?:RemoteToolDelivery[]|null
  files?:DeviceFileRequest[]|null
}
export type NodePollRequest={
  active:string[];compact:boolean
  /** Sent when a Hub that offers it polls these queues in the same frame. */
  tools?:RemoteToolPoll;files?:{version:1;busy:string[]}
}
/** The subset of a WebSocket this client needs, so it can be tested without a network. */
export type NodeSocket={
  send(text:string):void
  close():void
  onopen:(()=>void)|null
  onmessage:((event:{data:unknown})=>void)|null
  onerror:(()=>void)|null
  onclose:(()=>void)|null
  /** Bytes handed to the socket that are not yet written to the network. */
  bufferedAmount?:number
}
type Timer=ReturnType<typeof setTimeout>|undefined
export const NODE_PING_MS=20_000
// A poll is answered within milliseconds. A network change behind a proxy can
// leave a socket half-open with no close frame, so a poll that stays unanswered
// for this long replaces the socket and hands work back to HTTP polling.
// Relay decisions wait 15s, so the bound stays below them.
const REPLY_MS=6_000, STABLE_MS=30_000, MAX_BACKOFF_MS=30_000, MAX_FRAME_CHARS=4*1024*1024
// The caller waits while this much is unsent instead of reading further ahead.
export const CHANNEL_DRAIN_BYTES=512*1024

/** One socket per registration. It never decides what a reply means: claims,
 * renewals and every database write stay in the poll handler the caller owns.
 * Lease renewal is driven by the poll timer, so an idle socket still polls. */
export class NodeChannelClient {
  private socket?:NodeSocket
  private attempt=0
  private stopped=true
  private connectedAt=0
  private readonly timers:{retry?:Timer;poll?:Timer;ping?:Timer;watch?:Timer}={}
  /** True only between the open event and the moment the socket is dropped. */
  connected=false
  /** Id of the poll waiting for its reply; undefined when none is. */
  private pending:number|undefined
  private pollStarted=0
  /** Increases with every poll, so a reply can always be matched to its request. */
  private serial=0
  private again=false
  private queue:Promise<unknown>=Promise.resolve()
  constructor(private readonly input:{
    /** Fetches a fresh single-use ticket and opens the socket. Rejects on failure. */
    connect():Promise<NodeSocket>
    poll():NodePollRequest
    /** Milliseconds until the next poll; asked after every reply. */
    interval():number
    /** Phone requests are independent of the ordered task delivery queue. */
    remote?(batch:NonNullable<NodePollReply['remote']>):void
    /** Replies are delivered one at a time in wire order. */
    reply(reply:NodePollReply,pollStarted:number):Promise<void>
    /** Frames meant for the caller, such as the end of a streamed request. */
    frame?(frame:Record<string,unknown>):void
    state?(connected:boolean,reason:string):void
    diagnostic?(stage:string):void
  }){}

  start(){
    if(!this.stopped)return
    this.stopped=false
    void this.open()
  }
  stop(){
    this.stopped=true
    this.drop('stopped')
  }
  /** Ask for a poll now. A poll already waiting for its reply absorbs it once. */
  wake(){
    if(!this.connected)return
    if(this.pending){this.again=true;return}
    this.sendPoll()
  }
  /** Bytes the socket has not written yet. 0 without a live socket. */
  get buffered(){return this.socket?.bufferedAmount??0}
  /** Carries one caller frame on the live socket. False when it has to go another
   * way: no socket, a frame above the reply limit, or a peer that stopped reading. */
  post(frame:Record<string,unknown>){
    const socket=this.socket
    if(!this.connected||!socket||this.stopped)return false
    let text:string
    try{text=JSON.stringify(frame)}catch{return false}
    // The Hub closes a socket above this size; such a frame uses HTTP instead.
    if(Buffer.byteLength(text)>NATIVE_STREAM.replyBytes)return false
    // A buffer past the limit is not draining. The socket is replaced, and the
    // Hub ends what this socket carried so the owner re-reads a snapshot.
    if((socket.bufferedAmount??0)>NATIVE_STREAM.bufferBytes){this.replace('backpressure');return false}
    try{socket.send(text);return true}catch{this.replace('send');return false}
  }

  private clear(...kinds:('retry'|'poll'|'ping'|'watch')[]){
    for(const kind of kinds){clearTimeout(this.timers[kind]);this.timers[kind]=undefined}
  }
  private drop(reason:string){
    const socket=this.socket
    this.socket=undefined
    this.pending=undefined;this.again=false
    this.clear('poll','ping','watch')
    if(socket){socket.onopen=socket.onmessage=socket.onerror=socket.onclose=null;try{socket.close()}catch{/* Already closed. */}}
    if(this.connected){this.connected=false;this.input.state?.(false,reason)}
  }
  private schedule(){
    if(!this.connected)return
    this.clear('poll')
    this.timers.poll=setTimeout(()=>{this.timers.poll=undefined;this.sendPoll()},this.input.interval())
    this.timers.poll.unref?.()
  }
  /** 1s, 2s, 4s … 30s. Only a socket that stayed connected resets the sequence. */
  private retry(){
    if(this.stopped)return
    this.clear('retry')
    this.timers.retry=setTimeout(()=>{this.timers.retry=undefined;void this.open()},Math.min(MAX_BACKOFF_MS,1000*2**Math.min(this.attempt++,5)))
    this.timers.retry.unref?.()
  }
  /** Drops the socket for the caller and reconnects; the close event is then ignored. */
  private replace(reason:string){
    const socket=this.socket
    this.input.diagnostic?.(reason)
    this.drop(reason)
    if(socket)try{socket.close()}catch{/* Already closed. */}
    this.retry()
  }
  private async open(){
    if(this.stopped)return
    let socket:NodeSocket
    try{socket=await this.input.connect()}
    catch{this.input.diagnostic?.('connect');this.retry();return}
    if(this.stopped){try{socket.close()}catch{/* Already closed. */}return}
    this.socket=socket
    let ended=false,opened=false
    // Error and close both fire for a failed socket; back off exactly once.
    const finish=(reason:string)=>{
      if(ended||this.socket!==socket)return
      ended=true
      if(!opened)this.input.diagnostic?.('refused')
      this.drop(reason)
      this.retry()
    }
    socket.onopen=()=>{
      if(this.socket!==socket)return
      opened=true
      if(Date.now()-this.connectedAt>=STABLE_MS)this.attempt=0
      this.connectedAt=Date.now()
      this.clear('retry')
      this.connected=true
      this.input.state?.(true,'open')
      this.keepalive()
      this.sendPoll()
    }
    socket.onmessage=event=>{if(this.socket===socket)this.receive(event.data,()=>finish('frame'))}
    socket.onerror=()=>finish('error')
    socket.onclose=()=>finish('closed')
  }
  private send(frame:Record<string,unknown>){
    const socket=this.socket
    if(!socket)return
    try{socket.send(JSON.stringify(frame))}catch{this.replace('send')}
  }
  private sendPoll(){
    if(!this.connected||this.stopped)return
    this.clear('poll')
    const request=this.input.poll(),id=++this.serial
    this.pending=id
    this.pollStarted=performance.now()
    this.send({type:'poll',id,active:request.active,compact:request.compact,...(request.tools?{tools:request.tools}:{}),...(request.files?{files:request.files}:{})})
    // A poll that never gets its reply leaves leases unrenewed. Replace the
    // socket instead of waiting on a half-open one.
    this.clear('watch')
    this.timers.watch=setTimeout(()=>{this.timers.watch=undefined;this.replace('poll-timeout')},REPLY_MS+this.input.interval())
    this.timers.watch.unref?.()
  }
  /** Keep-alive traffic for proxies that drop a silent socket. Liveness itself is
   * proven by poll replies: a peer that answers nothing is replaced by the poll
   * watchdog well before any proxy times out. */
  private keepalive(){
    this.clear('ping')
    if(!this.connected)return
    this.timers.ping=setTimeout(()=>{
      this.timers.ping=undefined
      if(!this.connected)return
      this.send({type:'ping'})
      this.keepalive()
    },NODE_PING_MS)
    this.timers.ping.unref?.()
  }
  private receive(data:unknown,invalid:()=>void){
    const text=typeof data==='string'?data:Buffer.isBuffer(data)?data.toString('utf8'):data instanceof ArrayBuffer?Buffer.from(data).toString('utf8'):undefined
    if(text===undefined||text.length>MAX_FRAME_CHARS){invalid();return}
    let frame:unknown
    try{frame=JSON.parse(text)}catch{invalid();return}
    if(!frame||typeof frame!=='object'||Array.isArray(frame)){invalid();return}
    const {type,id}=frame as {type?:unknown;id?:unknown}
    if(type==='pong'||type==='close')return
    if(type==='wake'){this.wake();return}
    if(type!=='poll.reply'&&type!=='poll.error'){
      // Anything else belongs to the caller, for example the end of a streamed request.
      this.input.frame?.(frame as Record<string,unknown>)
      return
    }
    // A reply to an older poll arrives after a drop reconnected; it is stale.
    if(id!==this.pending||this.pending===undefined)return
    this.pending=undefined
    this.clear('watch')
    const reply=frame as NodePollReply,pollStarted=this.pollStarted
    // Match the live poll before handing off commands. Capture its timestamp
    // before another poll starts, including time spent in the delivery queue.
    if(type==='poll.reply'&&this.input.remote&&Array.isArray(reply.remote)){
      this.input.remote(reply.remote)
      delete reply.remote
    }
    this.queue=this.queue.then(()=>this.input.reply(reply,pollStarted)).catch(()=>undefined)
    if(this.again){this.again=false;this.sendPoll()}
    else this.schedule()
  }
}
