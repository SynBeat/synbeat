import {afterEach,describe,expect,it,vi} from 'vitest'
import {createServer,type Server} from 'node:http'
import {connect as netConnect,type AddressInfo} from 'node:net'
import {createHash,randomBytes} from 'node:crypto'
import {WebSocket} from 'ws'
import type {IdentityStore} from '@synbeat/core'
import type {HubEventFeed,HubEventPage} from '../services/hubEventFeed.js'
import type {PostgresDatabase} from '@synbeat/core/postgres'
import {Hono} from 'hono'
import {DeviceStoreError} from '@synbeat/core/postgres'
import {signalNodeWork} from '../services/nodeWorkSignals.js'
import {createNodeChannelHub,type NodeChannelHub} from './nodeChannelStored.js'

type Frame=Record<string,any>&{type:string}
type Peer={frames:Frame[];send(frame:object):void;next(type:string):Promise<Frame>;closed:Promise<{code:number;reason:string}>;close():void}
const nodeId='11111111-2222-4333-8444-555555555555'
const session=()=>({nodeId,epoch:'epoch',token:'token',userId:1,organizationId:'org'})

let running:{hub:NodeChannelHub;server:Server}|undefined
afterEach(async()=>{
  if(!running)return
  running.hub.channels.dropAll()
  await new Promise<void>(resolve=>running!.server.close(()=>resolve()))
  running=undefined
})

/** No SQL runs here: every transaction becomes a controlled failure. The
 * PostgreSQL integration suite covers the real poll and heartbeat path. */
/** `failure` returns what every transaction raises, or a promise that never
 * settles, for a poll stuck on SQL. */
async function setup(idleMs:number,failure:()=>unknown=()=>new Error('database unavailable'),options:{feed?:HubEventFeed;eventAckMs?:number;eventRetryMs?:number;database?:PostgresDatabase}={}){
  // A frame opens one transaction, which is where a failing database shows.
  const database=options.database??{transaction:vi.fn(async()=>{const result=failure();await result;throw result})} as unknown as PostgresDatabase
  // An app mounts the routes with its own database; that is where the Hub takes it.
  const hub=createNodeChannelHub({}, {idleMs,eventAckMs:options.eventAckMs,eventRetryMs:options.eventRetryMs}),server=createServer()
  hub.routes({} as unknown as IdentityStore,database,options.feed)
  server.on('request',(_request,response)=>{response.writeHead(404);response.end()})
  hub.attach(server)
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  running={hub,server}
  return {hub,server,url:'ws://127.0.0.1:'+(server.address() as AddressInfo).port+'/api/hub/runtime/nodes/'+nodeId+'/ws'}
}

/** Opens a socket and collects frames. Each reader takes one frame of its type. */
function connect(url:string){
  return new Promise<Peer>((resolve,reject)=>{
    const socket=new WebSocket(url),frames:Frame[]=[]
    const waiters:{type:string;resolve:(frame:Frame)=>void;timer:ReturnType<typeof setTimeout>}[]=[]
    let settle!:(value:{code:number;reason:string})=>void
    const closed=new Promise<{code:number;reason:string}>(done=>{settle=done})
    const opening=setTimeout(()=>{socket.terminate();reject(Error('Channel did not open'))},5000)
    socket.on('open',()=>{
      clearTimeout(opening)
      resolve({frames,send:frame=>socket.send(JSON.stringify(frame)),close:()=>socket.close(),closed,
        next:type=>new Promise<Frame>((nextResolve,rejectNext)=>{
          const present=frames.findIndex(frame=>frame.type===type)
          if(present>=0)return nextResolve(frames.splice(present,1)[0])
          const waiter:{type:string;resolve:(frame:Frame)=>void;timer:ReturnType<typeof setTimeout>}={type,resolve:frame=>{clearTimeout(waiter.timer);nextResolve(frame)},timer:setTimeout(()=>{
            const at=waiters.indexOf(waiter);if(at>=0)waiters.splice(at,1);rejectNext(Error('Frame timed out: '+type))},5000)}
          waiters.push(waiter)
        })})
    })
    socket.on('message',data=>{
      const frame:Frame=JSON.parse(String(data)),index=waiters.findIndex(waiter=>waiter.type===frame.type)
      if(index>=0)waiters.splice(index,1)[0].resolve(frame);else frames.push(frame)
    })
    // A reader waiting on a socket that closes gets a synthetic frame instead of hanging.
    socket.on('close',(code,reason)=>{for(const waiter of waiters.splice(0)){clearTimeout(waiter.timer);waiter.resolve({type:'closed'})}settle({code,reason:String(reason)})})
    socket.on('unexpected-response',(_request,response)=>{clearTimeout(opening);reject(Object.assign(Error('Upgrade rejected'),{status:response.statusCode}))})
    socket.on('error',()=>undefined)
  })
}

describe('node channel hub',()=>{
  it('answers pings, forwards wakes and admits only a valid unused ticket',async()=>{
    const {hub,url}=await setup(60_000)
    // The ticket is bound to the node in the path. Trying it elsewhere spends it.
    const elsewhere=hub.channels.issue(session())
    await expect(connect(url)).rejects.toMatchObject({status:401})
    await expect(connect(url.replace(nodeId,'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')+'?ticket='+elsewhere)).rejects.toMatchObject({status:401})
    await expect(connect(url+'?ticket='+elsewhere)).rejects.toMatchObject({status:401})
    // A valid ticket opens one socket and is then spent.
    const ticket=hub.channels.issue(session())
    const live=await connect(url+'?ticket='+ticket)
    live.send({type:'ping'})
    expect(await live.next('pong')).toEqual({type:'pong'})
    await expect(connect(url+'?ticket='+ticket)).rejects.toMatchObject({status:401})
    expect(hub.channels.wake('another-node')).toBe(false)
    expect(hub.channels.wake(nodeId)).toBe(true)
    expect(await live.next('wake')).toEqual({type:'wake'})
    expect(hub.channels.size).toBe(1)
    live.close()
    expect(await live.closed).toMatchObject({code:1005})
    await vi.waitFor(()=>expect(hub.channels.size).toBe(0))
  })

  it('keeps the channel through a transient failure',async()=>{
    const {hub,url}=await setup(60_000)
    const live=await connect(url+'?ticket='+hub.channels.issue(session()))
    live.send({type:'poll',id:'1',active:[],compact:true})
    expect(await live.next('poll.error')).toEqual({type:'poll.error',id:'1'})
    expect(hub.channels.size).toBe(1)
    live.send({type:'ping'})
    expect(await live.next('pong')).toEqual({type:'pong'})
    live.close()
    expect(await live.closed).toMatchObject({code:1005})
  })

  it('does not revoke a replacement when an earlier poll finishes with a stale credential',async()=>{
    let rejectPoll!:(error:Error)=>void
    const wait=new Promise<never>((_,reject)=>{rejectPoll=reject})
    const pending=vi.fn(()=>wait)
    const {hub,url}=await setup(60_000,pending)
    const old=await connect(url+'?ticket='+hub.channels.issue(session()))
    old.send({type:'poll',id:'old',active:[]})
    await vi.waitFor(()=>expect(pending).toHaveBeenCalledOnce())
    const current=await connect(url+'?ticket='+hub.channels.issue({...session(),epoch:'next'}))
    await old.closed
    rejectPoll(new DeviceStoreError(403,'Expired credential'))
    await new Promise<void>(resolve=>setImmediate(resolve))
    expect(hub.channels.wake(nodeId)).toBe(true)
    expect(await current.next('wake')).toEqual({type:'wake'})
  })

  it('says why and closes with 4003 when the device credential is rejected',async()=>{
    const {hub,url}=await setup(60_000,()=>new DeviceStoreError(403,'设备授权已失效。'))
    const live=await connect(url+'?ticket='+hub.channels.issue(session()))
    live.send({type:'poll',id:'1',active:[],compact:true})
    expect(await live.next('close')).toEqual({type:'close',reason:'revoked'})
    expect(await live.closed).toMatchObject({code:4003,reason:'revoked'})
    expect(hub.channels.size).toBe(0)
  })

  it('closes a silent socket, ignores unknown frames and rejects malformed ones',async()=>{
    const {hub,url}=await setup(120)
    // Any frame proves liveness; silence does not.
    const quiet=await connect(url+'?ticket='+hub.channels.issue(session()))
    expect(await quiet.closed).toMatchObject({code:4001,reason:'idle'})
    await vi.waitFor(()=>expect(hub.channels.size).toBe(0))
    const busy=await connect(url+'?ticket='+hub.channels.issue(session()))
    for(let round=0;round<4;round++){
      await new Promise(resolve=>setTimeout(resolve,50))
      busy.send({type:'ping',extra:'ignored'})
      expect(await busy.next('pong')).toEqual({type:'pong'})
    }
    expect(hub.channels.size).toBe(1)
    // A frame the Hub does not know is ignored; one it cannot parse ends the socket.
    busy.send({type:'future.frame'})
    busy.send({type:'ping'})
    expect(await busy.next('pong')).toEqual({type:'pong'})
    busy.close()
    expect(await busy.closed).toMatchObject({code:1005})
    const raw=new WebSocket(url+'?ticket='+hub.channels.issue(session()))
    const codes:number[]=[]
    raw.on('open',()=>{raw.send('not json');raw.on('close',code=>codes.push(code))})
    await vi.waitFor(()=>expect(codes).toEqual([1008]))
    await vi.waitFor(()=>expect(hub.channels.size).toBe(0))
  })

  /** Queues a phone stream for the node and returns the claimed command. */
  async function stream(hub:NodeChannelHub,owner:{organizationId:string;userId:number;nodeId:string;epoch:string}){
    const target={...owner,connectionId:'cli',bindingRevision:1,harness:'codex' as const}
    const progress:unknown[]=[]
    // The relay serves only a device it has seen; a node poll records that.
    hub.relay.poll(owner)
    const request=hub.relay.exchange('agent','session',{connectionId:'cli',bindingRevision:1,action:{kind:'view',follow:'task',cursor:0}},
      new AbortController().signal,async()=>target,reply=>{progress.push(reply)},true)
    let command:Awaited<ReturnType<typeof hub.relay.poll>>[number]|undefined
    // waitFor only retries while the callback throws; a plain false would end it at once.
    await vi.waitFor(()=>{command=hub.relay.poll(owner)[0];expect(command?.stream).toBe(true)})
    return {request,progress,command:command!}
  }

  it('forwards streamed replies to the owner and refuses a reply for an ended request',async()=>{
    const {hub,url}=await setup(60_000)
    const owner={organizationId:'org',userId:1,nodeId,epoch:'epoch'}
    const {request,progress,command}=await stream(hub,owner)
    const live=await connect(url+'?ticket='+hub.channels.issue(session()))
    const frame=(id:string,more:true|undefined,body:unknown)=>live.send({type:'remote.reply',id,status:200,body,...(more?{more}:{})})
    frame(command.id,true,{delta:{cursor:1}})
    frame(command.id,true,{delta:{cursor:2}})
    await vi.waitFor(()=>expect(progress).toHaveLength(2))
    expect(progress).toEqual([{status:200,body:{delta:{cursor:1}}},{status:200,body:{delta:{cursor:2}}}])
    frame(command.id,undefined,{delta:{cursor:3}})
    // The owner sees exactly what an HTTP answer would have delivered.
    expect(await request).toEqual({status:200,body:{delta:{cursor:3}}})
    // The request is over: a late frame is refused and the node is told to stop.
    frame(command.id,true,{delta:{cursor:4}})
    expect(await live.next('remote.stop')).toEqual({type:'remote.stop',id:command.id})
    const unknown='cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    frame(unknown,undefined,{items:[]})
    expect(await live.next('remote.stop')).toEqual({type:'remote.stop',id:unknown})
    expect(progress).toHaveLength(2)
  })

  it('keeps streamed replies moving while a poll waits on the database',async()=>{
    const {hub,url}=await setup(60_000,()=>new Promise(()=>{}))
    const owner={organizationId:'org',userId:1,nodeId,epoch:'epoch'}
    const {request,progress,command}=await stream(hub,owner)
    const live=await connect(url+'?ticket='+hub.channels.issue(session()))
    // This poll never returns and holds the poll queue for the rest of the test.
    live.send({type:'poll',id:'stuck',active:[],compact:true})
    live.send({type:'remote.reply',id:command.id,status:200,body:{delta:{cursor:1}},more:true})
    live.send({type:'remote.reply',id:command.id,status:200,body:{delta:{cursor:2}}})
    expect(await request).toEqual({status:200,body:{delta:{cursor:2}}})
    expect(progress).toEqual([{status:200,body:{delta:{cursor:1}}}])
  })

  it('ends a stream its socket carried as soon as that socket closes',async()=>{
    const {hub,url}=await setup(60_000)
    const owner={organizationId:'org',userId:1,nodeId,epoch:'epoch'}
    const {request,progress,command}=await stream(hub,owner)
    const live=await connect(url+'?ticket='+hub.channels.issue(session()))
    live.send({type:'remote.reply',id:command.id,status:200,body:{delta:{cursor:1}},more:true})
    await vi.waitFor(()=>expect(progress).toHaveLength(1))
    // Frames after the last confirmed one may be lost with the socket.
    live.close()
    expect(await request).toEqual({status:503,body:{detail:'电脑连接已中断，正在重新同步。'}})
    expect(progress).toHaveLength(1)
  })

  it('guards only its own route when mounted at /api beside other routers',async()=>{
    const hub=createNodeChannelHub({})
    // Mounted exactly as postgresApp.ts mounts it: the node channel routes at /api,
    // then sibling routers after it. Model calls carry a run grant, never an account token.
    const app=new Hono()
    app.onError((error,c)=>c.json({detail:error.message},(error as {status?:unknown}).status===401?401:500))
    app.route('/api',hub.routes({} as unknown as IdentityStore,{} as PostgresDatabase))
    app.post('/api/model-gateway/:provider/chat/completions',c=>c.json({gateway:true}))
    const call=(headers?:Record<string,string>)=>app.request('http://hub/api/model-gateway/p1/chat/completions',{method:'POST',headers})
    expect(await (await call({Authorization:'Bearer run-grant-capability'})).json()).toEqual({gateway:true})
    // A request without any token is for the sibling to judge, not for this router to refuse.
    expect((await call()).status).toBe(200)
    // The ticket route itself still needs the account.
    const denied=await app.request('http://hub/api/hub/runtime/nodes/'+nodeId+'/ws-ticket',{method:'POST'})
    expect(denied.status).toBe(401)
    expect(await denied.json()).toEqual({detail:'Authentication required.'})
  })

  it('uses the database of the latest app its routes were mounted in',async()=>{
    // The first app is built on a pool that later closes, and the service rebuilds
    // itself around a new one. A channel that kept the old pool would fail every
    // request from then on.
    const closed={transaction:vi.fn(async()=>{throw new Error('Cannot use a pool after calling end on the pool')})} as unknown as PostgresDatabase
    const hub=createNodeChannelHub({},{idleMs:60_000}),server=createServer()
    hub.routes({} as unknown as IdentityStore,closed)
    hub.attach(server)
    running=await new Promise<{hub:NodeChannelHub;server:Server}>(resolve=>{server.listen(0,'127.0.0.1',()=>resolve({hub,server}))})
    const url='ws://127.0.0.1:'+(server.address() as AddressInfo).port+'/api/hub/runtime/nodes/'+nodeId+'/ws'
    const live=await connect(url+'?ticket='+hub.channels.issue(session()))
    live.send({type:'poll',id:'1',active:[],compact:true})
    expect(await live.next('poll.error')).toEqual({type:'poll.error',id:'1'})
    expect(closed.transaction).toHaveBeenCalledTimes(1)
    // The rebuilt app mounts the routes with its new pool. The open channel follows it.
    const rebuilt={transaction:vi.fn(async()=>{throw new DeviceStoreError(403,'设备授权已失效。')})} as unknown as PostgresDatabase
    hub.routes({} as unknown as IdentityStore,rebuilt)
    live.send({type:'poll',id:'2',active:[],compact:true})
    expect(await live.next('close')).toEqual({type:'close',reason:'revoked'})
    expect(await live.closed).toMatchObject({code:4003,reason:'revoked'})
    expect(rebuilt.transaction).toHaveBeenCalledTimes(1)
    expect(closed.transaction).toHaveBeenCalledTimes(1)
  })

  it('wakes a node from a work signal while the Hub listens, and not after it is disposed',async()=>{
    const {hub,url}=await setup(60_000)
    const live=await connect(url+'?ticket='+hub.channels.issue(session()))
    const wake=vi.spyOn(hub.channels,'wake')
    // Work was queued for this node somewhere deep inside the Hub.
    signalNodeWork(nodeId)
    expect(wake).toHaveBeenCalledWith(nodeId)
    expect(await live.next('wake')).toEqual({type:'wake'})
    // Disposal stops listening and closes the node's socket. A signal after it
    // reaches nothing, and the node's own poll still finds the work.
    hub.dispose()
    expect(await live.closed).toMatchObject({code:4000,reason:'replaced'})
    wake.mockClear()
    signalNodeWork(nodeId)
    expect(wake).not.toHaveBeenCalled()
  })

  it('accepts a poll whose queue inputs are malformed and simply reads no queue for it',async()=>{
    const {hub,url}=await setup(60_000)
    const live=await connect(url+'?ticket='+hub.channels.issue(session()))
    // Too many references, and a file id that is not an id.
    live.send({type:'poll',id:'1',active:[],compact:true,tools:{active:new Array(33).fill('job'),busyAgents:[]},files:{busy:['not-a-uuid']}})
    // The poll itself is still answered. There is no database here, so the answer says so.
    expect(await live.next('poll.error')).toEqual({type:'poll.error',id:'1'})
    expect(hub.channels.size).toBe(1)
  })

  /** A database that answers the statements of a poll frame for a node with no work,
   * statement by statement, and records them in order. */
  function scripted(){
    const nodeId='11111111-2222-4333-8444-555555555555',epoch='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',token='t'.repeat(43)
    const device={id:nodeId,epoch,token_hash:createHash('sha256').update(token).digest('hex'),revoked_at:null,membership_version:1,user_token_version:0,capabilities:{remoteToolExecution:1}}
    const answers:[RegExp,unknown[]][]=[
      [/^SELECT public\.synbeat_lock_execution_users/,[]],
      [/^SELECT set_config\('synbeat\.organization_id'/,[]],
      [/^SELECT 1 FROM public\.memberships m JOIN public\.users u/,[{}]],
      [/^SELECT m\.access_version AS version,u\.token_version FROM public\.memberships/,[{version:1,token_version:0}]],
      [/^SELECT \* FROM public\.execution_devices WHERE id=\$1 FOR UPDATE$/,[device]],
      [/^UPDATE public\.execution_devices SET heartbeat_at/,[{heartbeat_at:new Date()}]],
      [/^SELECT \* FROM public\.native_runtime_tasks WHERE node_id=\$1/,[]],
      [/^UPDATE public\.execution_devices SET cloud_tool_heartbeat_at/,[]],
      [/^SELECT j\.id,j\.attempt,j\.lease_expires_at/,[]],
      [/^SELECT count\(\*\)::integer AS n FROM public\.device_file_requests/,[{n:0}]],
      [/^SELECT r\.\* FROM public\.device_file_requests r/,[]],
      [/^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) [a-z]+$/,[]],
    ]
    const statements:string[]=[],failing:{pattern:RegExp,error:Error}[]=[]
    const client={query:async(text:string)=>{
      statements.push(text)
      const broken=failing.find(item=>item.pattern.test(text))
      if(broken)throw broken.error
      const answer=answers.find(([pattern])=>pattern.test(text))
      if(!answer)throw new Error('No answer prepared for statement: '+text.slice(0,90))
      return {rows:structuredClone(answer[1]) as Record<string,unknown>[],rowCount:answer[1].length}
    }}
    const scoped={withScope:async(_scope:unknown,work:(c:typeof client)=>unknown)=>work(client)}
    const database={transaction:async(_scope:unknown,work:(db:typeof scoped)=>unknown)=>work(scoped)} as unknown as PostgresDatabase
    return {database,statements,session:{nodeId,epoch,token,userId:1,organizationId:'org'},
      since:(count:number)=>statements.slice(count),
      fail:(pattern:RegExp,error=new Error('statement failed'))=>{failing.push({pattern,error})},
      recover:()=>{failing.length=0}}
  }
  const deviceRow=/^SELECT \* FROM public\.execution_devices WHERE id=\$1 FOR UPDATE$/

  it('recovers a read lost before the first reply on a new socket without repeating a write',async()=>{
    const script=scripted(),{hub,url}=await setup(60_000,undefined,{database:script.database})
    const open=()=>connect(url+'?ticket='+hub.channels.issue(script.session))
    const first=await open()
    const poll={type:'poll',id:'initial',active:[],compact:true}
    first.send(poll)
    await first.next('poll.reply')
    const {nodeId,epoch,userId,organizationId}=script.session
    const target={nodeId,epoch,userId,organizationId,harness:'codex' as const,connectionId:'cli',bindingRevision:1}
    const run=(action:object)=>hub.relay.exchange('agent','session',{connectionId:'cli',bindingRevision:1,action},new AbortController().signal,()=>target)
    const read=run({kind:'folders'}),write=run({kind:'permission',mode:'request'})
    await first.next('wake')
    first.send({...poll,id:'claim'})
    const {remote}=await first.next('poll.reply')
    expect(remote.map((c:{action:{kind:string}})=>c.action.kind)).toEqual(['folders','permission'])
    first.close()
    await first.closed
    await vi.waitFor(()=>expect(hub.channels.size).toBe(0))
    const second=await open()
    second.send({...poll,id:'retry'})
    const retried=(await second.next('poll.reply')).remote
    expect(retried).toHaveLength(1)
    expect(retried[0].action).toEqual({kind:'folders'})
    expect(retried[0].id).not.toBe(remote[0].id)
    second.send({type:'remote.reply',id:remote[0].id,status:200,body:'late'})
    expect((await second.next('remote.stop')).id).toBe(remote[0].id)
    second.send({type:'remote.reply',id:retried[0].id,status:200,body:'fresh'})
    expect(await read).toEqual({status:200,body:'fresh'})
    await hub.relay.answer(target,remote[1].id,{status:200,body:'saved'})
    expect(await write).toEqual({status:200,body:'saved'})
    second.close()
  })

  it('authenticates the device once for a poll frame, reads every queue behind that, and keeps the frame when an optional queue fails',async()=>{
    const script=scripted()
    const {hub,url}=await setup(60_000,undefined,{database:script.database})
    const live=await connect(url+'?ticket='+hub.channels.issue(script.session))
    const poll={type:'poll',id:'p1',active:[],compact:true,tools:{active:[],busyAgents:[],stopped:[]},files:{busy:[]}}
    live.send(poll)
    expect(await live.next('poll.reply')).toEqual({type:'poll.reply',id:'p1',items:[],remote:[],preparedSubmit:true,tools:[],files:[]})
    const first=script.statements.slice()
    // One transaction: the device row is locked and its authority read once, for all four queues.
    expect(first.filter(sql=>deviceRow.test(sql))).toHaveLength(1)
    expect(first.filter(sql=>/^SELECT public\.synbeat_lock_execution_users/.test(sql))).toHaveLength(1)
    expect(first.filter(sql=>/^SELECT m\.access_version AS version/.test(sql))).toHaveLength(1)
    // Heartbeat, then the three queues in order, the two optional ones under savepoints.
    const order=[
      'UPDATE public.execution_devices SET heartbeat_at',
      'FROM public.native_runtime_tasks',
      'SAVEPOINT tools',
      'UPDATE public.execution_devices SET cloud_tool_heartbeat_at',
      'FROM public.execution_jobs j JOIN',
      'RELEASE SAVEPOINT tools',
      'SAVEPOINT files',
      'FROM public.device_file_requests',
      'RELEASE SAVEPOINT files',
    ].map(needle=>first.findIndex(sql=>sql.includes(needle)))
    expect(order.every(index=>index>=0)).toBe(true)
    expect([...order].sort((a,b)=>a-b)).toEqual(order)
    // The cloud tool queue now fails. It is left out of the reply, and nothing else suffers.
    script.fail(/^SELECT j\.id,j\.attempt/)
    const before=script.statements.length
    live.send({...poll,id:'p2'})
    expect(await live.next('poll.reply')).toEqual({type:'poll.reply',id:'p2',items:[],remote:[],preparedSubmit:true,files:[]})
    const second=script.since(before)
    expect(second.filter(sql=>deviceRow.test(sql))).toHaveLength(1)
    // The heartbeat is not due again within five seconds, so this frame did not write it.
    expect(second.some(sql=>/^UPDATE public\.execution_devices SET heartbeat_at/.test(sql))).toBe(false)
    const undone=second.findIndex(sql=>sql.startsWith('ROLLBACK TO SAVEPOINT tools'))
    const files=second.findIndex(sql=>sql.includes('FROM public.device_file_requests'))
    expect(undone).toBeGreaterThan(-1)
    // The failure was undone at its savepoint and the file queue was still read after it.
    expect(files).toBeGreaterThan(undone)
    expect(hub.channels.size).toBe(1)
    // The queue recovers, and so does its place in the reply.
    script.recover()
    live.send({...poll,id:'p3'})
    expect(await live.next('poll.reply')).toEqual({type:'poll.reply',id:'p3',items:[],remote:[],preparedSubmit:true,tools:[],files:[]})
  })

  it("leaves the stream on the node's newer connection alone when an old one finishes closing",async()=>{
    const {hub,url}=await setup(60_000)
    const owner={organizationId:'org',userId:1,nodeId,epoch:'epoch'}
    const {request,progress,command}=await stream(hub,owner)
    // The node's previous connection. It completes the upgrade and then never
    // answers a close frame, so from the Hub it stays half-closed for a while.
    const target=new URL(url),stale=netConnect(Number(target.port),'127.0.0.1')
    stale.write('GET '+target.pathname+'?ticket='+encodeURIComponent(hub.channels.issue(session()))+' HTTP/1.1\r\nHost: localhost\r\n'+
      'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: '+randomBytes(16).toString('base64')+'\r\nSec-WebSocket-Version: 13\r\n\r\n')
    await vi.waitFor(()=>expect(hub.channels.size).toBe(1))
    // The node has already replaced that connection. The new one carries the stream.
    const current=await connect(url+'?ticket='+hub.channels.issue(session()))
    current.send({type:'remote.reply',id:command.id,status:200,body:{delta:{cursor:1}},more:true})
    await vi.waitFor(()=>expect(progress).toHaveLength(1))
    // Only now does the old connection finish closing.
    stale.destroy()
    await new Promise(resolve=>setTimeout(resolve,300))
    expect(progress).toHaveLength(1)
    // The stream on the newer connection is not touched and completes there.
    current.send({type:'remote.reply',id:command.id,status:200,body:{delta:{cursor:2}}})
    expect(await request).toEqual({status:200,body:{delta:{cursor:2}}})
  })

  /** Stands in for the app's event feed: one page at a time, published on demand. */
  function feed(){
    let page:HubEventPage={cursor:'10',items:[],has_more:false},failure:unknown,publish:(()=>void)|undefined
    const released=vi.fn()
    const stub={
      subscribe:vi.fn((_scope:unknown,notify:()=>void)=>{publish=notify;return released}),
      read:vi.fn(async(_scope:unknown,_after?:string)=>{if(failure)throw failure;return page}),
      routes:vi.fn(),
    }
    return {stub:stub as unknown as HubEventFeed&typeof stub,released,
      page:(next:HubEventPage)=>{page=next},
      failWith:(error:unknown)=>{failure=error},
      publish:()=>publish?.()}
  }
  const firstPage={type:'hub.events',page:{cursor:'10',items:[],has_more:false}}

  it("pushes the account's event pages to the node and reads the next only after the node acknowledged the last",async()=>{
    const events=feed()
    const {hub,url}=await setup(60_000,undefined,{feed:events.stub})
    const live=await connect(url+'?ticket='+hub.channels.issue(session()))
    live.send({type:'events.open',after:'9'})
    // The first page goes out at once, even empty: it tells the node the feed is live.
    expect(await live.next('hub.events')).toEqual(firstPage)
    expect(events.stub.read.mock.calls.at(-1)).toEqual([{userId:1,organizationId:'org'},'9'])
    expect(events.stub.subscribe.mock.calls[0]![0]).toEqual({userId:1,organizationId:'org'})
    // A page in flight is not followed, and a publication does not run past it.
    events.page({cursor:'15',items:[{cursor:'15',event:{type:'a'}}],has_more:true})
    events.publish()
    expect(events.stub.read).toHaveBeenCalledTimes(1)
    // Only the page in flight can be acknowledged.
    live.send({type:'events.ack',cursor:'99'})
    events.publish()
    expect(events.stub.read).toHaveBeenCalledTimes(1)
    live.send({type:'events.ack',cursor:'10'})
    live.send({type:'ping'})
    expect(await live.next('pong')).toEqual({type:'pong'})
    // The publications that arrived before the ACK cause a single catch-up read.
    expect(await live.next('hub.events')).toEqual({type:'hub.events',page:{cursor:'15',items:[{cursor:'15',event:{type:'a'}}],has_more:true}})
    // That page had more. Acknowledging it continues the backlog with no publication in between.
    events.page({cursor:'16',items:[{cursor:'16',event:{type:'c'}}],has_more:false})
    live.send({type:'events.ack',cursor:'15'})
    expect(await live.next('hub.events')).toEqual({type:'hub.events',page:{cursor:'16',items:[{cursor:'16',event:{type:'c'}}],has_more:false}})
    live.send({type:'events.ack',cursor:'16'})
    events.page({cursor:'17',items:[],has_more:false})
    // It was the last page: nothing more is sent until something is published.
    live.send({type:'ping'})
    expect(await live.next('pong')).toEqual({type:'pong'})
    expect(live.frames.some(frame=>frame.type==='hub.events')).toBe(false)
    events.publish()
    live.send({type:'ping'})
    expect(await live.next('pong')).toEqual({type:'pong'})
    // A publication with nothing new for this account sends nothing.
    expect(live.frames.some(frame=>frame.type==='hub.events')).toBe(false)
    // Open, two publications and one continuation: each page was read exactly once.
    expect(events.stub.read).toHaveBeenCalledTimes(4)
    // The node ends the feed itself.
    live.send({type:'events.stop'})
    await vi.waitFor(()=>expect(events.released).toHaveBeenCalledTimes(1))
    live.send({type:'ping'})
    expect(await live.next('pong')).toEqual({type:'pong'})
  })

  it('hands the feed back when the node never acknowledges, and starts the node over when its cursor is no longer valid',async()=>{
    const events=feed()
    const {hub,url}=await setup(60_000,undefined,{feed:events.stub,eventAckMs:80,eventRetryMs:40})
    const live=await connect(url+'?ticket='+hub.channels.issue(session()))
    live.send({type:'events.open'})
    expect(await live.next('hub.events')).toEqual(firstPage)
    // A stale ACK cannot cancel the timeout for the current page.
    live.send({type:'events.ack',cursor:'9'})
    // The node stops acknowledging. The page is not sent again. The node is told
    // to open the feed again from the cursor it holds.
    expect(await live.next('events.reset')).toEqual({type:'events.reset',reason:'stalled'})
    await vi.waitFor(()=>expect(events.released).toHaveBeenCalledTimes(1))
    live.send({type:'events.ack',cursor:'10'})
    live.send({type:'ping'})
    expect(await live.next('pong')).toEqual({type:'pong'})
    expect(events.stub.read).toHaveBeenCalledTimes(1)
    // A momentary failure to read is retried, and the page goes out once it can be read.
    events.failWith(new Error('connection lost'))
    live.send({type:'events.open',after:'10'})
    live.send({type:'ping'})
    expect(await live.next('pong')).toEqual({type:'pong'})
    await vi.waitFor(()=>expect(events.stub.read.mock.calls.length).toBeGreaterThan(3))
    events.failWith(undefined)
    events.page({cursor:'11',items:[{cursor:'11',event:{type:'b'}}],has_more:false})
    await vi.waitFor(()=>expect(live.frames.some(frame=>frame.type==='hub.events'&&frame.page.items.length===1)).toBe(true))
    live.send({type:'events.ack',cursor:'11'})
    live.send({type:'ping'})
    expect(await live.next('pong')).toEqual({type:'pong'})
    // The saved cursor is no longer valid: start again from what is committed now.
    events.failWith(new DeviceStoreError(409,'通知游标已失效，请重新同步。'))
    events.publish()
    expect(await live.next('events.reset')).toEqual({type:'events.reset',reason:'cursor'})
    // Both subscriptions were released: the one that stalled and the one that hit the invalid cursor.
    await vi.waitFor(()=>expect(events.released).toHaveBeenCalledTimes(2))
    expect(events.stub.subscribe).toHaveBeenCalledTimes(2)
  })

  it('ignores a late read from a feed that was stopped and reopened',async()=>{
    const events=feed()
    let release!:(page:HubEventPage)=>void
    events.stub.read.mockImplementationOnce(()=>new Promise<HubEventPage>(resolve=>{release=resolve}))
    const {hub,url}=await setup(60_000,undefined,{feed:events.stub})
    const live=await connect(url+'?ticket='+hub.channels.issue(session()))
    live.send({type:'events.open',after:'2'})
    await vi.waitFor(()=>expect(events.stub.read).toHaveBeenCalledOnce())
    live.send({type:'events.stop'})
    live.send({type:'events.open',after:'9'})
    expect(await live.next('hub.events')).toEqual(firstPage)
    release({cursor:'3',items:[{cursor:'3',event:{type:'stale'}}],has_more:false})
    live.send({type:'ping'})
    await live.next('pong')
    expect(live.frames.some(frame=>frame.type==='hub.events')).toBe(false)
  })

  it('releases the feed when the socket closes, and carries none when the app has no feed',async()=>{
    const events=feed()
    const withFeed=await setup(60_000,undefined,{feed:events.stub})
    const live=await connect(withFeed.url+'?ticket='+withFeed.hub.channels.issue(session()))
    live.send({type:'events.open'})
    expect(await live.next('hub.events')).toEqual(firstPage)
    live.close()
    await vi.waitFor(()=>expect(events.released).toHaveBeenCalledTimes(1))
    withFeed.hub.dispose()
    await new Promise<void>(resolve=>withFeed.server.close(()=>resolve()))
    running=undefined
    const bare=await setup(60_000)
    const plain=await connect(bare.url+'?ticket='+bare.hub.channels.issue(session()))
    plain.send({type:'events.open',after:'9'})
    plain.send({type:'events.ack',cursor:'12'})
    // Frames the Hub cannot make sense of change nothing either.
    plain.send({type:'events.open',after:'not-a-cursor'})
    plain.send({type:'events.ack'})
    plain.send({type:'events.unknown'})
    plain.send({type:'ping'})
    expect(await plain.next('pong')).toEqual({type:'pong'})
    expect(bare.hub.channels.size).toBe(1)
    expect(plain.frames.some(frame=>frame.type==='hub.events'||frame.type==='events.reset')).toBe(false)
  })

  it('replaces an older socket of the same node and drops every socket on request',async()=>{
    const {hub,url}=await setup(60_000)
    const first=await connect(url+'?ticket='+hub.channels.issue(session()))
    const second=await connect(url+'?ticket='+hub.channels.issue(session()))
    expect(await first.closed).toMatchObject({code:4000,reason:'replaced'})
    expect(hub.channels.size).toBe(1)
    expect(hub.channels.wake(nodeId)).toBe(true)
    expect(await second.next('wake')).toEqual({type:'wake'})
    expect(hub.channels.dropAll()).toBe(1)
    expect(await second.closed).toMatchObject({code:4000,reason:'replaced'})
    expect(hub.channels.size).toBe(0)
  })
})
