import {Hono} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {WebSocket, WebSocketServer} from 'ws'
import type { Server as HttpServer } from 'node:http'
import type { AuthUserRow, IdentityStore } from '@synbeat/core'
import {PostgresDeviceFileStore,PostgresDeviceStore,type PostgresDatabase} from '@synbeat/core/postgres'
import {NATIVE_STREAM,type DeviceFileRequest,type NativeRemoteReply,type NativeRuntimeTaskDelivery,type RemoteToolDelivery} from '@synbeat/types'
import {requireAuth} from './auth.js'
import {NativeRemoteRelay,type RemoteOwner} from '../services/nativeRemote.js'
import {NodeChannels,NODE_TICKET_MS,type NodeChannel,type NodeSession} from '../services/nodeChannels.js'
import {PostgresCloudDeviceTools} from '../services/postgresCloudDeviceTools.js'
import {PostgresNativeTaskService} from '../services/postgresNativeTasks.js'
import {onNodeWork} from '../services/nodeWorkSignals.js'
import type {HubEventFeed,HubEventPage} from '../services/hubEventFeed.js'

// The node polls every 5s and pings every 20s. Three missed polls mean the
// connection is gone, even when no close frame ever arrives (a network change
// behind a proxy leaves sockets half-open). Closing also ends the streams this
// socket carried and releases its relay commands to the node's HTTP polling.
const IDLE_MS=15_000
// The same heartbeat row the HTTP route refreshes, throttled to the idle poll cadence.
const HEARTBEAT_MIN_MS=5_000
// Poll frames stay small. One streamed reply may be as large as replyBytes;
// the rest of the room covers the frame envelope.
const MAX_FRAME_BYTES=NATIVE_STREAM.replyBytes+8*1024
const identifier=/^[A-Za-z0-9_.:-]{1,160}$/
// An event cursor: the sequence the reader has reached, as a decimal string.
const cursor=/^(0|[1-9][0-9]{0,18})$/
// The desktop app's event feed acknowledges each page. A page that is never
// acknowledged means the reader stopped, so the feed is handed back to it.
const EVENT_ACK_MS=20_000,EVENT_RETRY_MS=2_000
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const codes:Record<'replaced'|'revoked'|'idle',number>={replaced:4000,idle:4001,revoked:4003}
// Stands in for the page being read, so no second read starts meanwhile.
const EMPTY_PAGE:HubEventPage={cursor:'',items:[],has_more:false}
// The same bounds as the two HTTP poll routes, so one frame cannot ask for more
// than one request could.
const references=(value:unknown):value is string[]=>Array.isArray(value)&&value.length<=32&&value.every(item=>typeof item==='string'&&item.length>0&&item.length<=200)
const fileBusy=(value:unknown):value is string[]=>Array.isArray(value)&&value.length<=8&&value.every(item=>typeof item==='string'&&uuid.test(item))
/** A malformed queue is left out of the frame rather than refusing the whole poll. */
function toolPoll(value:unknown):ToolPoll|undefined{
  if(!value||typeof value!=='object')return undefined
  const record=value as Record<string,unknown>
  return references(record.active)&&references(record.busyAgents)&&(record.stopped===undefined||references(record.stopped))
    ?{active:record.active,busyAgents:record.busyAgents,...(record.stopped===undefined?{}:{stopped:record.stopped})}:undefined
}
function filePoll(value:unknown):FilePoll|undefined{
  return value&&typeof value==='object'&&fileBusy((value as Record<string,unknown>).busy)?{busy:(value as Record<string,unknown>).busy as string[]}:undefined
}

/** The cloud tool queue, as the HTTP route accepts it. */
type ToolPoll={active:string[];busyAgents:string[];stopped?:string[]}
/** The device file queue: the requests the node is still serving. */
type FilePoll={busy:string[]}
type PollFrame={type:'poll';id?:string|number;active?:string[];compact?:boolean;tools?:ToolPoll;files?:FilePoll}
type PingFrame={type:'ping'}
type EventOpenFrame={type:'events.open';after?:string}
type EventAckFrame={type:'events.ack';cursor:string}
type EventStopFrame={type:'events.stop'}
type Queues={tools?:RemoteToolDelivery[];files?:DeviceFileRequest[]}
type ReplyFrame={type:'remote.reply';id:string;status:number;body:unknown;more?:true;timings?:NativeRemoteReply['timings']}
type Queue={tail:Promise<unknown>}
/** A client inside a tenant transaction, without depending on the driver's types here. */
type Client=Parameters<Parameters<PostgresDatabase['withScope']>[1]>[0]
/** Unknown fields and types are ignored so a newer desktop can talk to an older Hub. */
function parseFrame(value:unknown):PingFrame|PollFrame|ReplyFrame|EventOpenFrame|EventAckFrame|EventStopFrame|undefined{
  if(!value||typeof value!=='object'||Array.isArray(value))return undefined
  const record=value as Record<string,unknown>
  if(typeof record.type!=='string'||!/^[a-z.]{1,24}$/.test(record.type))return undefined
  if(record.type==='ping')return {type:'ping'}
  if(record.type==='events.stop')return {type:'events.stop'}
  if(record.type==='events.open')return {type:'events.open',...(typeof record.after==='string'&&cursor.test(record.after)?{after:record.after}:{})}
  if(record.type==='events.ack')return typeof record.cursor==='string'&&cursor.test(record.cursor)?{type:'events.ack',cursor:record.cursor}:undefined
  const {id,active}=record
  // The node numbers its polls and matches a reply to the id it sent, so the id is
  // accepted in either form and echoed unchanged.
  if(id!==undefined&&(typeof id==='string'?!identifier.test(id):typeof id!=='number'||!Number.isSafeInteger(id)||id<0))return undefined
  if(record.type==='poll'){
    if(active!==undefined&&(!Array.isArray(active)||active.length>16||active.some(item=>typeof item!=='string'||!identifier.test(item))))return undefined
    const tools=toolPoll(record.tools),files=filePoll(record.files)
    return {type:'poll',id:id as string|number|undefined,active:active as string[]|undefined,compact:record.compact===true,
      ...(tools?{tools}:{}),...(files?{files}:{})}
  }
  if(record.type!=='remote.reply'||typeof id!=='string')return undefined
  const {status,body,more,timings}=record
  if(typeof status!=='number'||!Number.isInteger(status)||status<200||status>599||body===undefined||more!==undefined&&more!==true)return undefined
  return {type:'remote.reply',id,status,body,...(more?{more:true}:{}),...(timings!==undefined?{timings:timings as NativeRemoteReply['timings']}:{})}
}

/** Owns the relay and the live node channels of one Hub process. */
export function createNodeChannelHub(signingEnv:NodeJS.ProcessEnv=process.env,options:{idleMs?:number;eventAckMs?:number;eventRetryMs?:number}={}){
  const channels=new NodeChannels(),relay=new NativeRemoteRelay(),idleMs=options.idleMs??IDLE_MS
  const eventAckMs=options.eventAckMs??EVENT_ACK_MS,eventRetryMs=options.eventRetryMs??EVENT_RETRY_MS
  // A wake carries no data. The node claims through a poll frame, which authenticates again.
  relay.onQueued(owner=>{channels.wake(owner.nodeId)})
  // Work queued for a node deep inside the Hub (a cloud tool call, a device file
  // request) reaches its socket through the process-wide signal.
  const stopSignals=onNodeWork(nodeId=>{channels.wake(nodeId)})
  let attached=false
  // The database of the app these routes are mounted in. It is taken each time
  // the routes are created, so a channel always uses the pool that serves the rest
  // of that app. A service that rebuilds itself around a new pool gets a channel
  // that follows it. Holding on to the pool from startup would leave every node
  // request failing against a closed pool after such a rebuild.
  let database:PostgresDatabase|undefined,eventFeed:HubEventFeed|undefined

  /** The ticket route, for an app built on `forDatabase` and fed by `forEvents`. */
  const routes=(identity:IdentityStore,forDatabase:PostgresDatabase,forEvents?:HubEventFeed)=>{
    database=forDatabase
    eventFeed=forEvents
    const router=new Hono()
    // Auth is bound to this one route on purpose. The router mounts at /api beside
    // sibling routers, and a router-level middleware here would also run for every
    // sibling registered after it. The model gateway is one, and its callers hold a
    // run grant rather than an account token.
    router.post('/hub/runtime/nodes/:nodeId/ws-ticket',async(c,next)=>{
      c.header('Cache-Control','no-store')
      await next()
    },requireAuth(identity),bodyLimit({maxSize:16*1024,onError:c=>c.json({detail:'设备请求过大。'},413)}),async c=>{
      const user=c.get('user') as AuthUserRow
      const device={nodeId:c.req.param('nodeId')!,epoch:c.req.header('x-synbeat-node-epoch')??'',token:c.req.header('x-synbeat-node-token')??''}
      // The same device authentication as every node request, inside its transaction.
      const service=new PostgresNativeTaskService(forDatabase,{userId:user.id,organizationId:(user as any).__membership.organizationId},signingEnv)
      const owner=await service.remoteOwner(device)
      return c.json({ticket:channels.issue({nodeId:owner.nodeId,epoch:device.epoch,token:device.token,userId:owner.userId,organizationId:owner.organizationId}),expiresIn:Math.round(NODE_TICKET_MS/1000)})
    })
    return router
  }

  /** Installs the upgrade handler once, on the server that serves the app. */
  const attach=(server:HttpServer)=>{
    if(attached)return
    attached=true
    const wss=new WebSocketServer({noServer:true,maxPayload:MAX_FRAME_BYTES})
    server.on('upgrade',(request,socket,head)=>{
      const url=new URL(request.url||'/','http://'+(request.headers.host||'localhost'))
      const match=/^\/api\/hub\/runtime\/nodes\/([^/]+)\/ws$/.exec(url.pathname)
      // The ticket is the only credential on this connection. Redeeming it is
      // single use, so a replayed or expired URL never authenticates.
      const session=match?channels.redeem(url.searchParams.get('ticket'),decodeURIComponent(match[1])):undefined
      if(!session){socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');socket.destroy();return}
      wss.handleUpgrade(request,socket,head,connection=>{void serve(connection,session)})
    })
  }

  const serve=async(ws:WebSocket,session:NodeSession)=>{
    const scope={userId:session.userId,organizationId:session.organizationId}
    const credential={nodeId:session.nodeId,epoch:session.epoch,token:session.token}
    const owner:RemoteOwner={organizationId:session.organizationId,userId:session.userId,nodeId:session.nodeId,epoch:session.epoch}
    const live=()=>ws.readyState===WebSocket.OPEN
    let idle:ReturnType<typeof setTimeout>|undefined,beat=0,busy=false,again=false,closed=false
    // Replies of one request must reach its owner in wire order, and a stream
    // must not wait behind a poll's SQL. Each kind of frame runs on its own queue.
    const polls:Queue={tail:Promise.resolve()},replies:Queue={tail:Promise.resolve()}
    const ordered=(queue:Queue,task:()=>Promise<void>)=>{queue.tail=queue.tail.then(task).catch(()=>undefined)}
    const channel:NodeChannel={
      send(frame:Record<string,unknown>){if(live())ws.send(JSON.stringify(frame))},
      close(reason:keyof typeof codes){
        if(!live())return
        // Say why before closing. A peer that never reads it still sees the close code.
        try{ws.send(JSON.stringify({type:'close',reason}))}catch{/* Already closing. */}
        ws.close(codes[reason],reason)
      },
    }
    const touch=()=>{clearTimeout(idle);idle=setTimeout(()=>channel.close('idle'),idleMs);idle.unref?.()}
    const finish=()=>{
      if(closed)return
      closed=true
      clearTimeout(idle)
      channels.detach(session.nodeId,channel)
      // An event feed this socket held is released with it.
      stopEvents()
      // Frames this connection sent are confirmed only by the reply that followed
      // them. A stream carried by it may have lost some, so its owner re-reads a
      // page. Streams on the node's newer connection are left alone.
      relay.interrupted(owner,channel)
    }
    channels.attach(session,channel)
    ws.on('close',finish)
    ws.on('error',finish)
    ws.on('message',(data:Buffer)=>{
      if(closed)return
      let parsed:ReturnType<typeof parseFrame>
      try{parsed=parseFrame(JSON.parse(data.toString('utf8')))}catch{ws.close(1008,'Invalid frame');return}
      if(!parsed)return
      touch()
      if(parsed.type==='ping')channel.send({type:'pong'})
      else if(parsed.type==='poll')ordered(polls,()=>poll(parsed))
      else if(parsed.type==='remote.reply')ordered(replies,()=>reply(parsed))
      else events(parsed)
    })
    touch()

    // The desktop app's event feed. The Hub reads a page for this account and
    // pushes it; the node acknowledges it and only then is the next page read.
    // One page in flight at a time keeps a slow reader from being run past and
    // keeps every event from being sent twice.
    let releaseEvents:(()=>void)|undefined,acked:string|undefined,sent:HubEventPage|undefined,eventMore=false,eventJustOpened=false
    let feedGeneration=0
    let eventRetry:ReturnType<typeof setTimeout>|undefined,ackTimeout:ReturnType<typeof setTimeout>|undefined
    const clearEventTimers=()=>{clearTimeout(eventRetry);clearTimeout(ackTimeout);eventRetry=ackTimeout=undefined}
    const stopEvents=()=>{
      feedGeneration++
      clearEventTimers()
      releaseEvents?.();releaseEvents=undefined
      sent=undefined;eventMore=false
    }
    const pushEvents=async()=>{
      const feed=eventFeed
      // Reserve the slot before reading, so a publication that arrives during
      // the read does not start a second one.
      if(closed||!feed||!releaseEvents)return
      // A publication during a read or while awaiting the ACK needs one more
      // read even when the page we already have says it was the last one.
      if(sent){eventMore=true;return}
      const generation=feedGeneration
      clearTimeout(eventRetry);eventRetry=undefined
      eventMore=false
      sent=EMPTY_PAGE
      try{
        const page=await feed.read(scope,acked)
        if(closed||!releaseEvents||generation!==feedGeneration)return
        // The first page after an open is always sent, even empty: it tells the
        // node the feed is live. Later pages carry something or wait.
        if(!eventJustOpened&&!page.items.length&&!page.has_more){
          sent=undefined
          if(eventMore)void pushEvents()
          return
        }
        eventJustOpened=false
        sent=page;eventMore=eventMore||page.has_more
        channel.send({type:'hub.events',page})
        // A page the node never acknowledges is not pushed again. The feed is
        // handed back and the node reopens it from the cursor it holds.
        ackTimeout=setTimeout(()=>{if(releaseEvents){stopEvents();channel.send({type:'events.reset',reason:'stalled'})}},eventAckMs);ackTimeout.unref?.()
      }catch(error){
        if(closed||!releaseEvents||generation!==feedGeneration)return
        sent=undefined
        // The node's saved cursor is no longer valid. It starts again from the head.
        if((error as {statusCode?:unknown}).statusCode===409){stopEvents();channel.send({type:'events.reset',reason:'cursor'});return}
        // Anything else is a momentary failure. Read again shortly.
        eventRetry=setTimeout(()=>{void pushEvents()},eventRetryMs);eventRetry.unref?.()
      }
    }
    const events=(message:EventOpenFrame|EventAckFrame|EventStopFrame)=>{
      if(message.type==='events.stop'){stopEvents();return}
      if(message.type==='events.ack'){
        // Only the page in flight can be acknowledged.
        if(sent&&sent!==EMPTY_PAGE&&sent.cursor===message.cursor){
          clearTimeout(ackTimeout);ackTimeout=undefined
          acked=message.cursor;sent=undefined
          if(eventMore)void pushEvents()
        }
        return
      }
      if(!eventFeed)return
      stopEvents()
      acked=message.after;eventJustOpened=true
      releaseEvents=eventFeed.subscribe(scope,()=>{void pushEvents()})
      void pushEvents()
    }

    // One optional queue of the poll frame, inside the frame's transaction. A
    // failed statement aborts a PostgreSQL transaction, so the queue runs under a
    // savepoint and a failure is undone up to that point. It is left out when it
    // was not asked for or could not be read. The node ends any run missing from
    // a tools reply, so a failed read must look like "not read" and never like
    // "nothing to do".
    const savepoint=async<T>(c:Client,name:string,read:()=>Promise<T>):Promise<T|undefined>=>{
      await c.query('SAVEPOINT '+name)
      try{const value=await read();await c.query('RELEASE SAVEPOINT '+name);return value}
      catch{
        // If the connection itself is gone this fails too, and the frame fails as a whole.
        await c.query('ROLLBACK TO SAVEPOINT '+name);await c.query('RELEASE SAVEPOINT '+name)
        return undefined
      }
    }
    // One poll at a time. A wake that arrives during a poll asks for exactly one more.
    const poll=async(message:PollFrame)=>{
      if(busy){again=true;return}
      busy=true
      try{
        do{
          again=false
          if(closed)return
          // Read the database per frame. A socket can outlive the app it was opened
          // for, and must then follow the app's current pool.
          const current=database
          if(!current){channel.close('replaced');return}
          try{
            // One transaction authenticates the device once and then reads every
            // queue the frame asks for, with the same services the HTTP routes
            // call. Each of those opens its own transaction for an HTTP request,
            // which is right there; inside one frame it checked one credential
            // four times and locked the device row four times.
            let items:NativeRuntimeTaskDelivery[]=[],tools:RemoteToolDelivery[]|undefined,files:DeviceFileRequest[]|undefined
            const nativeInput=PostgresNativeTaskService.pollBody({version:1,active:message.active??[]})
            await current.transaction(scope, async db=>{
              const devices=new PostgresDeviceStore(db,scope)
              return devices.withDevice(credential, async(c,node)=>{
                if(Date.now()-beat>=HEARTBEAT_MIN_MS){await devices.touch(c,node);beat=Date.now()}
                items=await new PostgresNativeTaskService(db,scope,signingEnv).pollAuthenticated(c,node,nativeInput,message.compact)
                const toolInput=message.tools?{version:1 as const,...message.tools}:undefined
                tools=toolInput?await savepoint(c,'tools',()=>new PostgresCloudDeviceTools(db,scope).pollAuthenticated(c,node,credential,toolInput)):undefined
                files=message.files?await savepoint(c,'files',()=>new PostgresDeviceFileStore(db,scope).claimAuthenticated(c,node,2-Math.min(2,message.files!.busy.length))):undefined
              })
            })
            // Claim relay commands only while the reply can still be delivered.
            const remote=live()?relay.poll(owner,channel):[]
            const carried:Queues={...(tools?{tools}:{}),...(files?{files}:{})}
            channel.send({type:'poll.reply',id:message.id,items,remote,preparedSubmit:true,...carried})
          }catch(error){
            // Credentials, membership or the epoch failed inside the transaction.
            // The device store and the task service raise different error classes.
            const status=(error as {statusCode?:unknown})?.statusCode
            if(typeof status==='number'&&[401,403,409].includes(status)){
              // The rejected poll may belong to a socket already replaced by this node.
              channels.detach(session.nodeId,channel)
              channel.close('revoked')
              return
            }
            // A transient failure keeps the channel; the node's own timer polls again.
            channel.send({type:'poll.error',id:message.id})
          }
        }while(again&&!closed)
      }finally{busy=false}
    }
    // A streamed reply. It enters the same relay as an HTTP answer, so the owner
    // side is identical; only this leg no longer pays a request per frame.
    const reply=async(message:ReplyFrame)=>{
      if(closed)return
      try{
        await relay.answer(owner,message.id,{status:message.status,body:message.body,
          ...(message.more?{more:true}:{}),...(message.timings?{timings:message.timings}:{})},channel)
      }catch{
        // The request ended, timed out, belongs to another device or was never a
        // stream. Tell the node to stop reading instead of pushing into nothing.
        channel.send({type:'remote.stop',id:message.id})
      }
    }
  }

  /** Stops the signal subscription and closes every node socket. */
  const dispose=()=>{stopSignals();channels.dropAll()}

  return {channels,relay,routes,attach,dispose}
}
export type NodeChannelHub=ReturnType<typeof createNodeChannelHub>
