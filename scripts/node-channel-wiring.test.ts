import {execFileSync} from 'node:child_process'
import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {createServer} from 'node:http'
import type {AddressInfo} from 'node:net'
import {createHash,randomBytes} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {expect,it,vi} from 'vitest'
// Both ends are the real implementations: the desktop node and the Hub's node
// channel. Each side's own unit tests talk to hand-written frames of the other,
// which is how a wrong path and a mismatched id once passed every test.
// The stand-ins are the database behind the Hub, answered statement by statement
// for a node that has no work, and the desktop's HTTP client, because the Hub's
// ticket route needs that database.
import {WebSocket} from '../packages/api/node_modules/ws/wrapper.mjs'
import {createNodeChannelHub} from '../packages/api/src/routes/nodeChannelStored.js'
import {signalNodeWork} from '../packages/api/src/services/nodeWorkSignals.js'
import {createHubEventFeed} from '../packages/api/src/services/hubEventFeed.js'
import {DesktopGroupNode} from '../packages/desktop/src/groupNode.js'
import {connectDurableHubEvents} from '../packages/desktop/src/hubEvents.js'
import {createHubEventsRide} from '../packages/desktop/src/hubEventsRide.js'
import {desktopNodeRequestUrl} from '../packages/desktop/src/nodeRequestHeaders.js'

type Frame=Record<string,any>
const nodeId='11111111-2222-4333-8444-555555555555',epoch='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
// A node token is 43 characters; the Hub hashes it before comparing.
const token=randomBytes(32).toString('base64url')
const toolPoll={version:1,active:[] as string[],busyAgents:[] as string[],stopped:[] as string[]}

it('opens the node channel from the desktop node to the Hub, polls every queue in one frame, is woken for new work, carries a phone stream and pushes the app event feed',async()=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'ax-node-wiring-')))
  // Elevated Windows runners can assign new directories to Administrators.
  // Create only these fresh fixtures with the runner's SID as owner. The real
  // storage helper still applies and verifies the private ACL on both paths.
  if(process.platform==='win32'){
    try{
      execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',`
        $ErrorActionPreference = 'Stop'
        $security = [System.Security.AccessControl.DirectorySecurity]::new()
        $owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
        $security.SetOwner($owner)
        $security.SetAccessRuleProtection($true, $false)
        $security.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
          $owner, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
        foreach ($name in 'state','files') {
          $path = [IO.Path]::Combine($env:SYNBEAT_TEST_ROOT, $name)
          [void][IO.Directory]::CreateDirectory($path, $security)
        }
      `],{env:{...process.env,SYNBEAT_TEST_ROOT:root},windowsHide:true,timeout:10000})
    }catch(error){
      rmSync(root,{recursive:true,force:true})
      throw error
    }
  }
  // The Hub takes a database when an app mounts its routes. This one answers the
  // statements a poll runs for a node with no work. Anything else is a mistake.
  const device={id:nodeId,epoch,token_hash:createHash('sha256').update(token).digest('hex'),revoked_at:null,membership_version:1,user_token_version:0,
    capabilities:{remoteToolExecution:1}}
  const answers:[RegExp,unknown[]][]=[
    [/^(BEGIN|COMMIT|ROLLBACK)$/,[]],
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
  // The event feed's two statements answer from state the test changes.
  let head={cursor_position:'10',pending:false},outbox:Record<string,unknown>[]=[]
  const statements:string[]=[]
  const client={query:async(text:string)=>{
    if(/^SELECT cursor_position,pending FROM public\.synbeat_publish_hub_events\(500\)$/.test(text)){
      statements.push(text);return {rows:[{...head}],rowCount:1}
    }
    if(/^SELECT sequence,payload FROM public\.hub_event_outbox/.test(text)){
      statements.push(text);return {rows:outbox.map(row=>({...row})),rowCount:outbox.length}
    }
    const answer=answers.find(([pattern])=>pattern.test(text))
    if(!answer)throw new Error('No answer prepared for statement: '+text.slice(0,90))
    statements.push(text)
    return {rows:structuredClone(answer[1]) as Record<string,unknown>[],rowCount:answer[1].length}
  }}
  const scoped={withScope:async(_scope:unknown,work:(c:typeof client)=>unknown)=>work(client)}
  const database={...scoped,transaction:async(_scope:unknown,work:(db:typeof scoped)=>unknown)=>work(scoped)}
  const hub=createNodeChannelHub({},{idleMs:60_000})
  // The app's real event feed, bound to the channel the way the app binds it.
  const feed=createHubEventFeed(database as never)
  hub.routes({} as never,database as never,feed)
  const server=createServer((_request,response)=>{response.writeHead(404);response.end()})
  hub.attach(server)
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  const origin='http://127.0.0.1:'+(server.address() as AddressInfo).port
  const sent:string[]=[],received:Frame[]=[],diagnostics:string[]=[],socketRef:{close():void}[]=[]
  const openSocket=vi.fn(async(path:string,signal:AbortSignal)=>{
    // The same two steps the desktop app takes (packages/desktop/src/main.ts).
    const url=new URL(desktopNodeRequestUrl(origin,path,'org',true))
    url.protocol=url.protocol==='https:'?'wss:':'ws:'
    const socket=new WebSocket(url)
    const adapted={send:(text:string)=>{sent.push(text);socket.send(text)},close:()=>socket.close(),
      get bufferedAmount(){return socket.bufferedAmount},onopen:null,onmessage:null,onerror:null,onclose:null}
    socket.on('open',()=>adapted.onopen?.())
    socket.on('message',data=>{const text=String(data);received.push(JSON.parse(text));adapted.onmessage?.({data:text})})
    socket.on('close',()=>adapted.onclose?.())
    socket.on('error',()=>adapted.onerror?.())
    socket.on('unexpected-response',(_request,response)=>{Object.assign(adapted,{status:response.statusCode});adapted.onerror?.()})
    signal.addEventListener('abort',()=>socket.close(),{once:true})
    socketRef[0]=adapted
    return adapted
  })
  // A running native task, as the desktop's peer presents it to a remote reader:
  // each read returns what changed since the cursor the reader holds.
  const watchers=new Map<string,()=>void>(),cursors:(number|undefined)[]=[]
  const delta=(cursor:number,output:string)=>({status:200,body:{delta:{id:'task',cursor,append:cursor>1,state:'running',controllable:true,approvals:[],
    status:{state:'running'},output,reasoning:''}}})
  let output:unknown=delta(1,'Hello')
  const tools={connected:vi.fn(),pollInput:()=>({...toolPoll,active:[...toolPoll.active]}),accept:vi.fn().mockResolvedValue(undefined),close:vi.fn().mockResolvedValue(undefined)}
  const files={connected:vi.fn(),pollInput:()=>({version:1,busy:[]}),accept:vi.fn(),close:vi.fn().mockResolvedValue(undefined)}
  const hubEvents=createHubEventsRide()
  const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',user:{organization_id:'org',user_id:'owner',username:'owner'} as never,
    factory:vi.fn(()=>{throw new Error('Managed runtime must not start')}),openSocket,remoteTools:tools as never,remoteFiles:files as never,hubEvents:hubEvents.peer,
    nativeTasks:{connected:vi.fn().mockResolvedValue(undefined),pollInput:()=>({version:1,active:[]}),accept:vi.fn(),close:vi.fn().mockResolvedValue(undefined),
      remote:vi.fn(async(command:{action:{cursor?:number}})=>{cursors.push(command.action.cursor);return structuredClone(output)}),
      watch:vi.fn((id:string,notify:()=>void)=>{watchers.set(id,notify);return ()=>{watchers.delete(id)}})} as never,
    onDiagnostic:(message:string)=>{diagnostics.push(message)},
    // The node has no other way to reach a Hub than this socket in this check.
    request:async(path:string)=>{
      expect(path).not.toMatch(/\/native-tasks\/remote\/|\/cloud-tools\/poll|\/files\/poll/)
      if(path.endsWith('/register'))return Response.json({version:2,nodeId,epoch,token,publicKey:'fixture',leaseMs:45000,
        control:{managedTasks:false,nativeTasks:true,nodeWebSocket:true,remoteReply:true,nodeChannelPolls:true,nodeChannelEvents:true,sqlCloudTools:true,deviceFiles:true,workspaceConsentVersion:2}})
      // Issued on the real Hub, as its ticket route would.
      if(path.endsWith('/ws-ticket'))return Response.json({ticket:hub.channels.issue({nodeId,epoch,token,userId:1,organizationId:'org'}),expiresIn:30})
      return Response.json({items:[],remote:[],remoteWait:true,preparedSubmit:true})
    }})
  const frames=()=>sent.map(text=>JSON.parse(text))
  const polls=()=>frames().filter(frame=>frame.type==='poll')
  const liveSocket=()=>socketRef[0]!
  try{
    await node.start()
    // The Hub accepted the upgrade from the address the node built and registered the socket.
    await vi.waitFor(()=>expect(hub.channels.size).toBe(1))
    expect(node['channel']?.connected).toBe(true)
    expect(openSocket).toHaveBeenCalledTimes(1)
    // The node numbers its polls and asks for every queue it serves in the same frame.
    expect(frames()[0]).toEqual({type:'poll',id:1,active:[],compact:true,tools:toolPoll,files:{version:1,busy:[]}})
    // The Hub authenticated the node, renewed its heartbeat, and read the native
    // task, cloud tool and device file queues with its real services.
    const reply=()=>received.find(frame=>frame.type==='poll.reply'||frame.type==='poll.error')
    await vi.waitFor(()=>expect(reply()?.type).toBe('poll.reply'))
    expect(typeof reply()?.id).toBe('number')
    expect(reply()).toEqual({type:'poll.reply',id:1,items:[],remote:[],preparedSubmit:true,tools:[],files:[]})
    expect(statements.some(sql=>/cloud_tool_heartbeat_at/.test(sql))).toBe(true)
    expect(statements.some(sql=>/FROM public\.device_file_requests/.test(sql))).toBe(true)
    // The whole frame ran in one transaction: the real device store locked the
    // node's row and read its authority once, for all four queues.
    expect(statements.filter(sql=>/FROM public\.execution_devices WHERE id=\$1 FOR UPDATE$/.test(sql))).toHaveLength(1)
    expect(statements.filter(sql=>/^SELECT public\.synbeat_lock_execution_users/.test(sql))).toHaveLength(1)
    expect(statements.filter(sql=>/^UPDATE public\.execution_devices SET heartbeat_at/.test(sql))).toHaveLength(1)
    await vi.waitFor(()=>expect(tools.accept).toHaveBeenCalledWith([]))
    expect(files.accept).toHaveBeenCalledWith([])
    // Work queued for the node anywhere in the Hub reaches it at once, well
    // before its next timer.
    signalNodeWork(nodeId)
    await vi.waitFor(()=>expect(polls().length).toBe(2))
    expect(received.some(frame=>frame.type==='wake')).toBe(true)
    // The node kept this socket: nothing timed out and no replacement was opened.
    await new Promise(resolve=>setTimeout(resolve,1200))
    expect(diagnostics).not.toContain('poll-timeout')
    expect(openSocket).toHaveBeenCalledTimes(1)
    expect(hub.channels.size).toBe(1)

    // A phone subscribes to the task's output. From here nothing is fed to either
    // side by hand: the Hub queues the request on its relay and wakes the node,
    // the node polls, the Hub hands the request over in that poll's reply, the
    // desktop's own delivery code answers on the socket, and the Hub's own relay
    // passes each frame to the phone.
    const owner={organizationId:'org',userId:1,nodeId,epoch}
    const target={...owner,connectionId:'cli',bindingRevision:1,harness:'codex' as const}
    const progress:unknown[]=[]
    // The relay only queues for a device it has seen, which a node poll records.
    hub.relay.poll(target)
    const request=hub.relay.exchange('agent','session',{connectionId:'cli',bindingRevision:1,action:{kind:'view',follow:'task',cursor:0}},
      new AbortController().signal,async()=>target,reply=>{progress.push(reply)},true)
    const delivered=()=>received.find(frame=>frame.type==='poll.reply'&&Array.isArray(frame.remote)&&frame.remote.length)?.remote[0] as {id:string;action:unknown}|undefined
    await vi.waitFor(()=>expect(progress).toEqual([{status:200,body:{delta:{...delta(1,'Hello').body.delta}}}]))
    expect(delivered()?.action).toEqual({kind:'view',follow:'task',cursor:0})
    output=delta(2,' world');watchers.get('task')?.()
    await vi.waitFor(()=>expect(progress).toHaveLength(2))
    expect((progress[1] as {body:{delta:{output:string;append:boolean}}}).body.delta).toMatchObject({cursor:2,append:true,output:' world'})
    output={status:200,body:{items:[]}};watchers.get('task')?.()
    // The last frame ends the phone's request through the same path.
    expect(await request).toEqual({status:200,body:{items:[]}})
    // Every read asked for what changed since the cursor the stream had acknowledged.
    expect(cursors).toEqual([0,1,2])
    const replies=frames().filter(frame=>frame.type==='remote.reply')
    expect(replies.map((frame:{more?:true})=>frame.more===true)).toEqual([true,true,false])
    expect(replies.every((frame:{id:string;status:number})=>frame.id===delivered()!.id&&frame.status===200)).toBe(true)
    await vi.waitFor(()=>expect(watchers.size).toBe(0))

    // The desktop app's event feed. It is the app's real feed code, given the
    // channel's end of the ride; nothing here is fed to either side by hand.
    const session=new AbortController(),messages:string[]=[]
    const http=vi.fn(async(url:URL)=>{expect(url.pathname).toBe('/api/hub/events');return Response.json({cursor:httpCursor,items:[],has_more:false})})
    let httpCursor='10'
    expect(hubEvents.ride.carried()).toBe(true)
    const stopFeed=connectDurableHubEvents({network:{fetch:(url:URL)=>http(url)} as never,origin,token:'account',signal:session.signal,ride:hubEvents.ride,
      onMessage:text=>{messages.push(text)}})
    // Opening the feed is answered with a page at once, which also announces the reconnect.
    await vi.waitFor(()=>expect(messages).toEqual([JSON.stringify({type:'hub.reconnected'})]))
    // An event is committed for this organization. The Hub publishes it and pushes it to the node.
    head={cursor_position:'11',pending:false}
    outbox=[{sequence:'11',payload:{type:'test.event',n:1}}]
    await vi.waitFor(()=>expect(messages).toContain(JSON.stringify({type:'test.event',n:1})))
    // Nothing was read over HTTP while the channel carried the feed.
    expect(http).not.toHaveBeenCalled()
    // The node told the Hub where it got to.
    expect(frames().filter(frame=>frame.type==='events.ack').map(frame=>frame.cursor)).toEqual(['10','11'])
    // A second event reaches it the same way, without reopening the feed.
    head={cursor_position:'12',pending:false}
    outbox=[{sequence:'12',payload:{type:'test.event',n:2}}]
    await vi.waitFor(()=>expect(messages).toContain(JSON.stringify({type:'test.event',n:2})))
    expect(http).not.toHaveBeenCalled()
    // The channel drops. The feed goes back to HTTP from the cursor it reached.
    const socketsBefore=openSocket.mock.calls.length
    liveSocket().close()
    await vi.waitFor(()=>expect(http.mock.calls.length).toBeGreaterThan(0))
    expect(http.mock.calls[0]![0].searchParams.get('after')).toBe('12')
    expect(socketsBefore).toBeGreaterThan(0)
    stopFeed();session.abort()
  }finally{
    await node.close()
    hub.dispose()
    await new Promise<void>(resolve=>server.close(()=>resolve()))
    rmSync(root,{recursive:true,force:true})
  }
},20000)
