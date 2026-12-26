import { NATIVE_STREAM } from '@synbeat/types'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DesktopGroupNode } from './groupNode.js'

describe('group device binding confirmation', () => {
  it.each([true,false])('keeps polls behind verification when the native owner is not ready (%s)',async valid=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-registration-'))),paths:string[]=[]
    const native={connected:vi.fn(),pollInput:vi.fn(),close:vi.fn().mockResolvedValue(undefined)}
    const factory=vi.fn(()=>{throw Error('Unexpected executor')})
    const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',
      user:{organization_id:'org',user_id:'owner',username:'owner'} as never,nativeTasks:native as never,factory,
      request:async path=>{
        paths.push(path)
        if(path.endsWith('/register'))return Response.json({version:2,nodeId:'node',epoch:'epoch',token:'token',publicKey:'key',
          leaseMs:45000,control:{managedTasks:false,nativeTasks:true,workspaceConsentVersion:2}})
        return Response.json({ok:true})
      }})
    try{
      const resume=vi.fn()
      const start=node.start({tools:true,files:false,resume,verified:async()=>{
        expect(resume).toHaveBeenCalledWith(expect.objectContaining({nodeId:'node',epoch:'epoch'}),expect.any(Function))
        expect(native.connected).toHaveBeenCalledOnce()
        expect(paths).toEqual(['/api/hub/runtime/nodes/register'])
        expect(native.pollInput).not.toHaveBeenCalled()
        if(!valid)throw Error('Damaged bundle')
        return {}
      }})
      if(valid){
        await start
        await vi.waitFor(()=>expect(native.pollInput).toHaveBeenCalled())
      }else{
        await expect(start).rejects.toThrow('Damaged bundle')
        expect(native.pollInput).not.toHaveBeenCalled()
      }
      expect(factory).not.toHaveBeenCalled()
    }finally{await node.close();rmSync(root,{recursive:true,force:true})}
  })
  it('never polls retired SQL managed (device_loop) tasks and uses the tool/file/native poll loop',async()=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-sql-poll-'))),paths:string[]=[]
    const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',user:{organization_id:'org',user_id:'owner',username:'owner'} as never,
      factory:()=>{throw new Error('Legacy executor must not open')},request:async path=>{
        paths.push(path)
        if(path.endsWith('/register'))return Response.json({version:2,nodeId:'node',epoch:'epoch',token:'token',publicKey:'key',leaseMs:45000,control:{managedTasks:false,sqlManagedTasks:false,sqlCloudTools:true,nativeTasks:false,deviceFiles:true,workspaceConsentVersion:2}})
        return Response.json({claim:null})
      }})
    try{await node.start();await vi.waitFor(()=>expect(paths).toContain('/api/hub/runtime/nodes/node/heartbeat'))
      expect(paths.some(p=>p.includes('/managed-tasks/'))).toBe(false)
      expect(paths).not.toContain('/api/hub/runtime/nodes/node/poll')
    }finally{await node.close();rmSync(root,{recursive:true,force:true})}
  })
  for (const accepted of [false, true]) it(`only enables local execution after Hub acceptance (${accepted})`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ax-group-binding-')))
    const node = new DesktopGroupNode({
      stateRoot: join(root, 'state'), filesRoot: join(root, 'files'), deviceId: 'device',
      user: { organization_id: 'org', user_id: 1, username: 'owner' } as never,
      factory: () => { throw new Error('No execution expected') },
      request: async path => {
        if (path === '/api/hub/rooms/room') return Response.json({ workspace_id: 'workspace' })
        if (path.endsWith('/bindings')) {
          expect(node.store.consent('room', 'agent')?.enabled).toBe(0)
          return Response.json(accepted ? { enabled: true } : { detail: '只能设置自己拥有且已入群的智能体。' }, { status: accepted ? 200 : 403 })
        }
        return Response.json({})
      },
    })
    // Simulate a connected device and an old falsely enabled local record.
    Object.assign(node, { registration: { nodeId: 'node', epoch: 'epoch', token: 'token' } })
    node.store.allow('room', 'agent', 'Agent', true, 'workspace')
    try {
      const response = await node.handle(new Request('synbeat://team/api/desktop/group/rooms/room/agents/agent', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true }),
      }))
      expect(response?.status).toBe(accepted ? 200 : 403)
      const state = await node.handle(new Request('synbeat://team/api/desktop/group/rooms/room/agents/agent'))
      expect((await state!.json()).enabled).toBe(accepted)
    } finally {
      await node.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

it.each([false,true])('uses explicit native polling without managed executors or legacy polls (combined submit: %s)',async combined=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-native-poll-'))),paths:string[]=[]
  const native={connected:vi.fn().mockResolvedValue(undefined),pollInput:()=>({version:1,active:[]}),accept:vi.fn(),close:vi.fn().mockResolvedValue(undefined)}
  const factory=vi.fn(()=>{throw new Error('Managed runtime must not start')})
  const remoteFiles={connected:vi.fn(),pollInput:()=>({version:1,busy:[]}),accept:vi.fn(),close:vi.fn().mockResolvedValue(undefined)}
  const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',user:{organization_id:'org',user_id:'owner',username:'owner'} as never,
    factory,nativeTasks:native as never,remoteFiles:remoteFiles as never,request:async path=>{
      paths.push(path)
      if(path.endsWith('/register'))return Response.json({version:2,nodeId:'node',epoch:'epoch',token:'token',publicKey:'fixture',leaseMs:45000,control:{managedTasks:false,nativeTasks:true,deviceFiles:true,workspaceConsentVersion:2}})
      if(path.endsWith('/native-tasks/poll'))return Response.json({items:[],...(combined?{preparedSubmit:true}:{})})
      if(path.endsWith('/files/poll'))return Response.json({items:[]})
      return Response.json({ok:true})
    }})
  try{
    await node.start();await vi.waitFor(()=>expect(native.accept).toHaveBeenCalledWith([],[],combined,expect.any(Number)))
    expect(paths).toContain('/api/hub/runtime/nodes/node/heartbeat')
    expect(paths).not.toContain('/api/hub/runtime/nodes/node/poll')
    expect(factory).not.toHaveBeenCalled()
    expect(remoteFiles.connected).toHaveBeenCalledTimes(1);expect(remoteFiles.accept).toHaveBeenCalledWith([])
  }finally{await node.close();rmSync(root,{recursive:true,force:true})}
})

type FakeSocket={send:ReturnType<typeof vi.fn>;close:ReturnType<typeof vi.fn>;onopen:(()=>void)|null;onmessage:((event:{data:unknown})=>void)|null;onerror:(()=>void)|null;onclose:(()=>void)|null}
it.each(['ready','failed','logout','expired','legacy'] as const)('serves only independent native queues during bundle verification (%s)',async outcome=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-early-channel-'))),paths:string[]=[]
  const socket:FakeSocket={send:vi.fn(),close:vi.fn(),onopen:null,onmessage:null,onerror:null,onclose:null}
  const frames=()=>socket.send.mock.calls.map(([raw])=>JSON.parse(raw))
  const openSocket=vi.fn(async()=>{setTimeout(()=>socket.onopen?.(),0);return socket})
  const native={nodeId:'node',connected:vi.fn(),pollInput:()=>({version:1,active:[]}),accept:vi.fn(),
    remote:vi.fn(async()=>({status:200,body:{items:[]}})),close:vi.fn().mockResolvedValue(undefined)}
  const files={connected:vi.fn(),pollInput:vi.fn(()=>({version:1,busy:[]})),accept:vi.fn(),close:vi.fn().mockResolvedValue(undefined)}
  const factory=vi.fn(()=>{throw new Error('Unexpected bundled execution')})
  const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',user:{organization_id:'org',user_id:'owner',username:'owner'} as never,
    factory,nativeTasks:native as never,openSocket,request:async path=>{
      paths.push(path)
      if(path.endsWith('/register'))return Response.json({version:2,nodeId:'node',epoch:'epoch',token:'token',publicKey:'fixture',leaseMs:45000,
        control:{managedTasks:outcome==='legacy',nativeTasks:true,nodeWebSocket:true,deviceFiles:true,nodeChannelPolls:true,remoteReply:true}})
      if(path.endsWith('/ws-ticket'))return Response.json({ticket:'ticket'})
      if(path.endsWith('/heartbeat')&&outcome==='expired')return Response.json({},{status:409})
      if(path.endsWith('/native-tasks/poll'))return Response.json({items:[],remote:[{id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',agentId:'agent',sessionId:'session',connectionId:'cli',bindingRevision:1,harness:'codex',action:{kind:'view'}}]})
      return Response.json({ok:true})
    }})
  let release!:()=>void
  const barrier=new Promise<void>(resolve=>{release=resolve})
  const verified=vi.fn(async()=>{await barrier;if(outcome==='failed'||outcome==='legacy')throw Error('Damaged bundle');return {remoteFiles:files as never}})
  const start=node.start({tools:true,files:true,verified})
  void start.catch(()=>undefined)
  try{
    await vi.waitFor(()=>expect(verified).toHaveBeenCalledOnce())
    if(outcome==='legacy'){
      expect(paths).toEqual(['/api/hub/runtime/nodes/register'])
      release();await expect(start).rejects.toThrow('Damaged bundle')
      expect(openSocket).not.toHaveBeenCalled()
      return
    }
    if(outcome==='expired'){
      await vi.waitFor(()=>expect(native.close).toHaveBeenCalledOnce())
    }else{
      await vi.waitFor(()=>expect(frames()[0]).toEqual({type:'poll',id:1,active:[],compact:true}))
      await vi.waitFor(()=>expect(native.remote).toHaveBeenCalledWith(expect.objectContaining({action:{kind:'view'}})))
      socket.onmessage?.({data:JSON.stringify({type:'poll.reply',id:1,items:[],files:[],remote:[{id:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',agentId:'agent',sessionId:'session',connectionId:'cli',bindingRevision:1,harness:'claude-code',action:{kind:'folders'}}]})})
      await vi.waitFor(()=>expect(native.remote).toHaveBeenCalledWith(expect.objectContaining({action:{kind:'folders'}})))
    }
    expect(factory).not.toHaveBeenCalled()
    expect(files.connected).not.toHaveBeenCalled()
    expect(files.accept).not.toHaveBeenCalled()
    expect(paths.some(path=>path.endsWith('/files/poll'))).toBe(false)
    if(outcome==='logout')await node.close()
    release()
    if(outcome==='ready'){
      await start
      await vi.waitFor(()=>expect(frames().some(frame=>frame.type==='poll'&&frame.files?.version===1)).toBe(true))
      expect(files.connected).toHaveBeenCalledOnce()
      expect(openSocket).toHaveBeenCalledOnce()
    }else{
      await expect(start).rejects.toThrow(outcome==='failed'?'Damaged bundle':'Desktop session ended')
      expect(files.connected).not.toHaveBeenCalled()
      expect(native.close).toHaveBeenCalledOnce()
      expect(node['channel']?.connected).toBe(false)
    }
  }finally{release();await node.close();await start.catch(()=>undefined);rmSync(root,{recursive:true,force:true})}
})
it('moves native work onto the node channel and back to HTTP polling when the socket drops',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-native-channel-'))),paths:string[]=[],sockets:FakeSocket[]=[],diagnostics:string[]=[]
  const native={connected:vi.fn().mockResolvedValue(undefined),remote:vi.fn(async()=>({status:200,body:{items:['folder']}})),pollInput:()=>({version:1,active:[]}),accept:vi.fn(),close:vi.fn().mockResolvedValue(undefined)}
  const openSocket=vi.fn(async(path:string)=>{
    // The URL carries only the single-use ticket; the node token went in headers.
    // A complete request path, exactly as the HTTP requests use; anything shorter is refused at upgrade.
    expect(path).toBe('/api/hub/runtime/nodes/node/ws?ticket=ticket-'+openSocket.mock.calls.length)
    const socket:FakeSocket={send:vi.fn(),close:vi.fn(),onopen:null,onmessage:null,onerror:null,onclose:null}
    socket.close.mockImplementation(()=>{setTimeout(()=>socket.onclose?.(),0)})
    // A real socket opens on a later task, after the client attached its handlers.
    sockets.push(socket);setTimeout(()=>socket.onopen?.(),0)
    return socket
  })
  const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',user:{organization_id:'org',user_id:'owner',username:'owner'} as never,
    factory:vi.fn(()=>{throw new Error('Managed runtime must not start')}),nativeTasks:native as never,openSocket,onDiagnostic:(message:string)=>{diagnostics.push(message)},request:async(path,init)=>{
      paths.push(path)
      if(path.endsWith('/register'))return Response.json({version:2,nodeId:'node',epoch:'epoch',token:'token',publicKey:'fixture',leaseMs:45000,control:{managedTasks:false,nativeTasks:true,nodeWebSocket:true,workspaceConsentVersion:2}})
      if(path.endsWith('/ws-ticket')){
        expect((init?.headers as Record<string,string>)['x-synbeat-node-token']).toBe('token')
        return Response.json({ticket:'ticket-'+(openSocket.mock.calls.length+1),expiresIn:30})
      }
      if(path.endsWith('/native-tasks/poll'))return Response.json({items:[],remote:[],remoteWait:true,preparedSubmit:true})
      // A relay long poll hangs like the real one until it times out.
      if(path.endsWith('/native-tasks/remote-wait'))return new Promise(resolve=>setTimeout(()=>resolve(Response.json({remote:[]})),300))
      return Response.json({ok:true})
    }})
  try{
    await node.start()
    await vi.waitFor(()=>expect(sockets[0]?.send.mock.calls[0]?.[0]).toBe(JSON.stringify({type:'poll',id:1,active:[],compact:true})))
    const httpPolls=()=>paths.filter(path=>path.endsWith('/native-tasks/poll')).length
    const relayWaits=()=>paths.filter(path=>path.endsWith('/native-tasks/remote-wait')).length
    // While the socket is up the HTTP loop neither polls native work nor waits for relay commands.
    const before=httpPolls(),beforeWaits=relayWaits()
    await new Promise(resolve=>setTimeout(resolve,1500))
    expect(httpPolls()).toBe(before)
    expect(relayWaits()).toBe(beforeWaits)
    // A reply is handled exactly like an HTTP poll reply.
    const accepted=native.accept.mock.calls.length
    sockets[0].onmessage?.({data:JSON.stringify({type:'poll.reply',id:1,items:[{task:{id:'task-1'}}],remote:[],preparedSubmit:true})})
    await vi.waitFor(()=>expect(native.accept).toHaveBeenCalledWith([{task:{id:'task-1'}}],[],true,expect.any(Number)))
    // A local submission asks for a poll at once instead of waiting for the timer.
    node.notifyNativeSubmission()
    expect(sockets[0].send).toHaveBeenCalledTimes(2)
    sockets[0].onmessage?.({data:JSON.stringify({type:'poll.reply',id:2,items:[],remote:[{id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',agentId:'agent',sessionId:'session',connectionId:'cli',bindingRevision:1,harness:'codex',action:{kind:'folders'}}]})})
    await vi.waitFor(()=>expect(native.remote).toHaveBeenCalledTimes(1))
    // A Hub wake polls at once.
    sockets[0].onmessage?.({data:JSON.stringify({type:'wake'})})
    await vi.waitFor(()=>expect(sockets[0].send).toHaveBeenCalledTimes(3))
    sockets[0].onmessage?.({data:JSON.stringify({type:'poll.reply',id:3,items:[],remote:[],preparedSubmit:true})})
    await vi.waitFor(()=>expect(native.accept).toHaveBeenCalledTimes(accepted+3))
    expect(native.accept).toHaveBeenLastCalledWith([],[],true,expect.any(Number))
    // Failed and missing queues do not revoke a run. A real empty snapshot does.
    for(const frame of [{type:'poll.error',id:4},{type:'poll.reply',id:5},{type:'poll.reply',id:6,items:null},{type:'poll.reply',id:7,items:[]}]){
      node.notifyNativeSubmission()
      sockets[0].onmessage?.({data:JSON.stringify(frame)})
    }
    await node['channel']!['queue']
    expect(native.accept).toHaveBeenCalledTimes(accepted+4)
    expect(native.accept).toHaveBeenLastCalledWith([],[],false,expect.any(Number))
    // The socket drops: HTTP polling and the relay long poll resume without a cooldown.
    sockets[0].close()
    await vi.waitFor(()=>expect(httpPolls()).toBe(before+1))
    await vi.waitFor(()=>expect(relayWaits()).toBe(beforeWaits+1))
    // A replacement connects after the backoff and takes the work back.
    await vi.waitFor(()=>expect(openSocket).toHaveBeenCalledTimes(2),{timeout:5000})
    await vi.waitFor(()=>expect(sockets[1]?.send.mock.calls[0]?.[0]).toBe(JSON.stringify({type:'poll',id:8,active:[],compact:true})))
    const settled=httpPolls()
    await new Promise(resolve=>setTimeout(resolve,1500))
    expect(httpPolls()).toBe(settled)
  }finally{await node.close();rmSync(root,{recursive:true,force:true})}
  // Shutdown closes the live socket before the registration is revoked.
  expect(sockets.at(-1)!.close).toHaveBeenCalled()
  expect(paths.at(-1)).toContain('/revoke')
},15000)

it('reports a rejected relay page without waiting for a phone timeout or rerunning the command',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-relay-limit-')))
  const onRelay=vi.fn(),answers:Array<{status:number;body:unknown}>=[]
  const native={connected:vi.fn(),pollInput:()=>({version:1,active:[]}),accept:vi.fn(),close:vi.fn(),
    remote:vi.fn(async()=>({status:200,body:{items:['x'.repeat(17500)]}}))}
  const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',
    user:{organization_id:'org',user_id:'owner',username:'owner'} as never,nativeTasks:native as never,onRelay,
    factory:()=>{throw Error('Unexpected executor')},request:async(path,init)=>{
      if(path.endsWith('/register'))return Response.json({version:2,nodeId:'node',epoch:'epoch',token:'token',publicKey:'key',
        leaseMs:45000,control:{managedTasks:false,nativeTasks:true,workspaceConsentVersion:2}})
      if(path.endsWith('/native-tasks/remote/request')){
        const body=String(init?.body)
        answers.push(JSON.parse(body))
        if(Buffer.byteLength(body)>16384)return Response.json({detail:'设备请求过大。'},{status:413})
      }
      return Response.json({ok:true,items:[],remote:[]})
    }})
  try{
    await node.start()
    await node['deliverRemote'](native as never,{id:'request',agentId:'agent',sessionId:'session',
      connectionId:'cli',bindingRevision:1,harness:'codex',action:{kind:'view'}})
    expect(native.remote).toHaveBeenCalledOnce()
    expect(answers.map(a=>a.status)).toEqual([200,413])
    expect(onRelay).toHaveBeenCalledWith(expect.objectContaining({action:'view',status:413,deliveryError:413}))
  }finally{await node.close();rmSync(root,{recursive:true,force:true})}
})

it('streams relay replies on the node socket, starts on HTTP when the socket cannot carry a stream, and never mixes the two',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-native-stream-'))),paths:string[]=[],sockets:FakeSocket[]=[],answers:unknown[]=[]
  const watchers=new Map<string,()=>void>(),cursors:(number|undefined)[]=[]
  let serial=0
  /** Each subscription is a distinct relay request for the same running task. */
  const stream=()=>({id:'bbbbbbbb-bbbb-4bbb-8bbb-'+String(++serial).padStart(12,'0'),agentId:'agent',sessionId:'session',connectionId:'cli',bindingRevision:1,harness:'codex',
    action:{kind:'view',follow:'task-1',cursor:0},stream:true as const,longStream:true as const})
  const delta=(cursor:number,output:string)=>({status:200,body:{delta:{id:'task-1',cursor,append:cursor>1,status:{state:'running'},
    output,reasoning:'',state:'running',controllable:true,approvals:[]}}})
  let reply:unknown=delta(1,'Hello')
  const native={connected:vi.fn().mockResolvedValue(undefined),pollInput:()=>({version:1,active:['task-1']}),accept:vi.fn(),close:vi.fn().mockResolvedValue(undefined),
    // Each read returns everything since the cursor the caller holds.
    remote:vi.fn(async(command:{action:{cursor?:number}})=>{cursors.push(command.action.cursor);return structuredClone(reply)}),
    watch:vi.fn((id:string,notify:()=>void)=>{watchers.set(id,notify);return ()=>{watchers.delete(id)}})}
  const openSocket=vi.fn(async()=>{
    const socket:FakeSocket={send:vi.fn(),close:vi.fn(),onopen:null,onmessage:null,onerror:null,onclose:null}
    socket.close.mockImplementation(()=>{setTimeout(()=>socket.onclose?.(),0)})
    sockets.push(socket);setTimeout(()=>socket.onopen?.(),0)
    return socket
  })
  const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',user:{organization_id:'org',user_id:'owner',username:'owner'} as never,
    factory:vi.fn(()=>{throw new Error('Managed runtime must not start')}),nativeTasks:native as never,openSocket,request:async(path,init)=>{
      paths.push(path)
      if(/\/native-tasks\/remote\/[-0-9a-f]{36}$/.test(path))answers.push(JSON.parse(String(init?.body)))
      if(path.endsWith('/register'))return Response.json({version:2,nodeId:'node',epoch:'epoch',token:'token',publicKey:'fixture',leaseMs:45000,control:{managedTasks:false,nativeTasks:true,nodeWebSocket:true,remoteReply:true,workspaceConsentVersion:2}})
      return Response.json({ticket:'ticket',remote:[],ok:true})
    }})
  const live=()=>sockets.at(-1)!
  // Every frame any socket sent, so clearing or replacing a socket hides nothing.
  const frames=()=>sockets.flatMap(socket=>socket.send.mock.calls.map(call=>JSON.parse(String(call[0]))))
  const replies=()=>frames().filter((frame:{type:string})=>frame.type==='remote.reply')
  const polls=()=>frames().filter((frame:{type:string})=>frame.type==='poll')
  const httpReplies=()=>paths.filter(path=>/\/native-tasks\/remote\/[-0-9a-f]{36}$/.test(path)).length
  /** Answers the latest poll, asks for a fresh one and answers that with a new stream subscription. */
  const subscribe=async()=>{
    // A poll waiting for its reply absorbs a wake, so answer the latest one first.
    // It may have been answered already; the node ignores a stale reply.
    live().onmessage?.({data:JSON.stringify({type:'poll.reply',id:polls().at(-1).id,items:[],remote:[]})})
    const before=polls().length
    node.notifyNativeSubmission()
    await vi.waitFor(()=>expect(polls().length).toBe(before+1))
    live().onmessage?.({data:JSON.stringify({type:'poll.reply',id:polls().at(-1).id,items:[],remote:[stream()]})})
  }
  /** Produces new output and waits for the node to carry it. */
  const carried=async(total:number)=>{watchers.get('task-1')?.();await vi.waitFor(()=>expect(replies()).toHaveLength(total))}
  try{
    await node.start()
    // The socket opens on a later task and polls at once.
    await vi.waitFor(()=>expect(polls().length).toBe(1))
    await subscribe()
    // The first frame travels on the socket; nothing is posted for it over HTTP.
    await vi.waitFor(()=>expect(replies()).toHaveLength(1))
    expect(replies()[0]).toMatchObject({type:'remote.reply',id:'bbbbbbbb-bbbb-4bbb-8bbb-000000000001',status:200,more:true,body:{delta:{cursor:1,output:'Hello'}}})
    expect(httpReplies()).toBe(0)
    // A later frame is the increment since the cursor the stream holds.
    reply=delta(2,' world')
    await carried(2)
    expect(replies()[1]).toMatchObject({more:true,body:{delta:{cursor:2,append:true,output:' world'}}})
    expect(cursors.at(-1)).toBe(1)
    // The last frame ends the stream on the same socket.
    reply={status:200,body:{items:[]}}
    watchers.get('task-1')?.()
    await vi.waitFor(()=>expect(watchers.has('task-1')).toBe(false))
    expect(replies().at(-1)).toMatchObject({id:'bbbbbbbb-bbbb-4bbb-8bbb-000000000001',status:200,body:{items:[]}})
    expect(replies().at(-1).more).toBeUndefined()
    expect(httpReplies()).toBe(0)
    expect(watchers.size).toBe(0)
    // The Hub ends the stream because its owner left: the node stops reading at once.
    reply=delta(1,'Again')
    await subscribe()
    await vi.waitFor(()=>expect(replies()).toHaveLength(4))
    const reads=native.remote.mock.calls.length
    live().onmessage?.({data:JSON.stringify({type:'remote.stop',id:'bbbbbbbb-bbbb-4bbb-8bbb-000000000002'})})
    await vi.waitFor(()=>expect(watchers.has('task-1')).toBe(false))
    await new Promise(resolve=>setTimeout(resolve,150))
    expect(native.remote).toHaveBeenCalledTimes(reads)
    expect(replies()).toHaveLength(4)
    expect(httpReplies()).toBe(0)
    // A frame above the reply limit goes by HTTP, and so does everything after it on that stream.
    reply=delta(1,'x'.repeat(NATIVE_STREAM.replyBytes))
    await subscribe()
    await vi.waitFor(()=>expect(httpReplies()).toBe(1))
    expect(replies()).toHaveLength(4)
    reply=delta(2,'y')
    watchers.get('task-1')?.()
    await vi.waitFor(()=>expect(httpReplies()).toBe(2))
    expect(replies()).toHaveLength(4)
    expect(cursors.slice(-2)).toEqual([0,1])
    reply={status:200,body:{items:[]}}
    watchers.get('task-1')?.()
    await vi.waitFor(()=>expect(watchers.size).toBe(0))
    expect(httpReplies()).toBe(3)
    // The socket drops mid-stream. Frames already sent on it may still be in
    // flight, so the stream ends at once over HTTP with a reason its owner can
    // recover from. It does not continue on a second transport.
    reply=delta(1,'Last')
    await subscribe()
    await vi.waitFor(()=>expect(replies()).toHaveLength(5))
    live().close()
    await vi.waitFor(()=>expect(node['channel']?.connected).toBe(false))
    watchers.get('task-1')?.()
    await vi.waitFor(()=>expect(watchers.size).toBe(0))
    expect(httpReplies()).toBe(4)
    expect(answers.at(-1)).toEqual({status:503,body:{detail:'电脑连接已中断，正在重新同步。'}})
    expect(replies()).toHaveLength(5)
    expect(native.remote.mock.calls.at(-1)![0].action.cursor).toBe(1)
    // A frame too large for a live socket, after frames already went out on it,
    // ends the stream the same way. The owner's next stream starts with a full
    // page, which takes HTTP from the start, so a long output never loops here.
    await vi.waitFor(()=>expect(node['channel']?.connected).toBe(true),{timeout:8000})
    reply=delta(1,'Again')
    await subscribe()
    await vi.waitFor(()=>expect(replies()).toHaveLength(6))
    reply=delta(2,'z'.repeat(NATIVE_STREAM.replyBytes))
    watchers.get('task-1')?.()
    await vi.waitFor(()=>expect(watchers.size).toBe(0))
    expect(httpReplies()).toBe(5)
    expect(answers.at(-1)).toEqual({status:503,body:{detail:'输出更新较大，正在重新同步。'}})
    expect(replies()).toHaveLength(6)
    // A v3 snapshot is a read stream even without a running task. No large
    // HTTP POST, additional read or incomplete final event is needed.
    const page={items:[{content:{outputText:'正文🌏'.repeat(70000)}}],permissionMode:'request'}
    reply={status:200,body:page}
    const request={...stream(),harness:'codex' as const,action:{kind:'view' as const},parts:true as const}
    const before=native.remote.mock.calls.length
    await node['deliverRemote'](native as never,request)
    const pieces=replies().slice(6)
    expect(pieces.length).toBeGreaterThan(1)
    expect(pieces.every(frame=>frame.id===request.id&&Buffer.byteLength(JSON.stringify(frame))<=NATIVE_STREAM.replyBytes)).toBe(true)
    expect(pieces.slice(0,-1).every(frame=>frame.more===true)).toBe(true)
    expect(pieces.at(-1).more).toBeUndefined()
    expect(JSON.parse(pieces.map(frame=>frame.body.text).join(''))).toEqual(page)
    expect(native.remote.mock.calls.length).toBe(before+1)
    expect(httpReplies()).toBe(5)
  }finally{await node.close();rmSync(root,{recursive:true,force:true})}
},30000)

it('carries answers to reads on the node socket and keeps answers to writes on HTTP',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-relay-reads-'))),paths:string[]=[],sockets:FakeSocket[]=[]
  let body:unknown={kind:'folders'}
  const native={connected:vi.fn().mockResolvedValue(undefined),pollInput:()=>({version:1,active:[]}),accept:vi.fn(),close:vi.fn().mockResolvedValue(undefined),
    remote:vi.fn(async(command:{action:{kind:string}})=>({status:200,body:command.action.kind==='folders'?body:{kind:command.action.kind}}))}
  const openSocket=vi.fn(async()=>{
    const socket:FakeSocket={send:vi.fn(),close:vi.fn(),onopen:null,onmessage:null,onerror:null,onclose:null}
    socket.close.mockImplementation(()=>{setTimeout(()=>socket.onclose?.(),0)})
    sockets.push(socket);setTimeout(()=>socket.onopen?.(),0)
    return socket
  })
  const build=(name:string,remoteReply:boolean)=>new DesktopGroupNode({stateRoot:join(root,name),filesRoot:join(root,name+'-files'),deviceId:'device',
    user:{organization_id:'org',user_id:'owner',username:'owner'} as never,factory:vi.fn(()=>{throw new Error('Managed runtime must not start')}),
    nativeTasks:native as never,openSocket,request:async path=>{
      paths.push(path)
      if(path.endsWith('/register'))return Response.json({version:2,nodeId:'node',epoch:'epoch',token:'token',publicKey:'fixture',leaseMs:45000,
        control:{managedTasks:false,nativeTasks:true,nodeWebSocket:true,...(remoteReply?{remoteReply:true}:{}),workspaceConsentVersion:2}})
      return Response.json({ticket:'ticket',remote:[],ok:true})
    }})
  const frames=()=>sockets.flatMap(socket=>socket.send.mock.calls.map(call=>JSON.parse(String(call[0]))))
  const replies=()=>frames().filter((frame:{type:string})=>frame.type==='remote.reply')
  const httpReplies=()=>paths.filter(path=>/\/native-tasks\/remote\/[-0-9a-f]{36}$/.test(path))
  const command=(n:number,action:unknown)=>({id:'cccccccc-cccc-4ccc-8ccc-'+String(n).padStart(12,'0'),agentId:'agent',sessionId:'session',
    connectionId:'cli',bindingRevision:1,harness:'codex',action}) as never
  const deliver=(node:DesktopGroupNode,n:number,action:unknown)=>node['deliverRemote'](native as never,command(n,action))
  const reads=[{kind:'folders'},{kind:'projectFiles',workspaceGrantId:'grant',operation:'directory'},{kind:'view'},{kind:'projects'},
    {kind:'history',workspaceGrantId:'grant',operation:'list'},{kind:'codexWriter',workspaceGrantId:'grant'}]
  const writes=[{kind:'projects',projectId:'9d0e8ac0-3d8c-4e3a-9a1e-000000000001'},
    {kind:'history',workspaceGrantId:'grant',operation:'resume',ref:'9d0e8ac0-3d8c-4e3a-9a1e-000000000002'},
    {kind:'warm',workspaceGrantId:'grant'},{kind:'submit',requestId:'request',workspaceGrantId:'grant',message:'hello'},{kind:'permission',mode:'full'}]
  try{
    const node=build('state',true)
    try{
      await node.start()
      await vi.waitFor(()=>expect(node['channel']?.connected).toBe(true))
      // Each read is answered with one frame and no request of its own to the Hub.
      for(const [index,action] of reads.entries())await deliver(node,index+1,action)
      expect(replies().map((frame:{body:{kind:string}})=>frame.body.kind)).toEqual(reads.map(action=>action.kind))
      expect(replies().every((frame:{more?:true})=>frame.more===undefined)).toBe(true)
      expect(httpReplies()).toEqual([])
      // Nothing has changed on the computer for these, so they still post their answer.
      for(const [index,action] of writes.entries())await deliver(node,20+index,action)
      expect(replies()).toHaveLength(reads.length)
      expect(httpReplies()).toHaveLength(writes.length)
      // An answer above the frame limit still goes by HTTP, whole.
      body={kind:'folders',items:[{name:'x'.repeat(NATIVE_STREAM.replyBytes)}]}
      await deliver(node,40,{kind:'folders'})
      expect(httpReplies()).toHaveLength(writes.length+1)
      expect(replies()).toHaveLength(reads.length)
      // An outstanding HTTP wait can hand off a command after the socket opened.
      await node['deliverRemote'](native as never,command(41,{kind:'view'}),false)
      expect(httpReplies()).toHaveLength(writes.length+2)
      expect(replies()).toHaveLength(reads.length)
    }finally{await node.close()}
    // A Hub that never said it reads replies off the socket is answered over HTTP, as before.
    sockets.length=0;paths.length=0
    const legacy=build('legacy',false)
    try{
      await legacy.start()
      await vi.waitFor(()=>expect(legacy['channel']?.connected).toBe(true))
      await deliver(legacy,1,{kind:'folders'})
      await deliver(legacy,2,{kind:'view'})
      expect(replies()).toEqual([])
      expect(httpReplies()).toHaveLength(2)
    }finally{await legacy.close()}
  }finally{rmSync(root,{recursive:true,force:true})}
},20000)

it('keeps posting streamed replies over HTTP when the Hub does not carry them on the socket',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-native-stream-http-'))),paths:string[]=[],sockets:FakeSocket[]=[]
  const watchers=new Map<string,()=>void>()
  const delta=(cursor:number)=>({status:200,body:{delta:{id:'task-1',cursor,append:cursor>1,status:{state:'running'},output:'text',reasoning:'',
    state:'running',controllable:true,approvals:[]}}})
  let reply:unknown=delta(1)
  const native={connected:vi.fn().mockResolvedValue(undefined),pollInput:()=>({version:1,active:['task-1']}),accept:vi.fn(),close:vi.fn().mockResolvedValue(undefined),
    remote:vi.fn(async()=>structuredClone(reply)),
    watch:vi.fn((id:string,notify:()=>void)=>{watchers.set(id,notify);return ()=>{watchers.delete(id)}})}
  const openSocket=vi.fn(async()=>{
    const socket:FakeSocket={send:vi.fn(),close:vi.fn(),onopen:null,onmessage:null,onerror:null,onclose:null}
    socket.close.mockImplementation(()=>{setTimeout(()=>socket.onclose?.(),0)})
    sockets.push(socket);setTimeout(()=>socket.onopen?.(),0)
    return socket
  })
  const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',user:{organization_id:'org',user_id:'owner',username:'owner'} as never,
    factory:vi.fn(()=>{throw new Error('Managed runtime must not start')}),nativeTasks:native as never,openSocket,request:async path=>{
      paths.push(path)
      // A Hub with the node channel but without streamed replies on it.
      if(path.endsWith('/register'))return Response.json({version:2,nodeId:'node',epoch:'epoch',token:'token',publicKey:'fixture',leaseMs:45000,control:{managedTasks:false,nativeTasks:true,nodeWebSocket:true,workspaceConsentVersion:2}})
      return Response.json({ticket:'ticket',remote:[],ok:true})
    }})
  const frames=()=>sockets.flatMap(socket=>socket.send.mock.calls.map(call=>JSON.parse(String(call[0]))))
  const polls=()=>frames().filter((frame:{type:string})=>frame.type==='poll'),live=()=>sockets.at(-1)!
  try{
    await node.start()
    await vi.waitFor(()=>expect(polls().length).toBe(1))
    expect(node['channel']?.connected).toBe(true)
    live().onmessage?.({data:JSON.stringify({type:'poll.reply',id:polls()[0].id,items:[],remote:[]})})
    const before=polls().length
    node.notifyNativeSubmission()
    await vi.waitFor(()=>expect(polls().length).toBe(before+1))
    live().onmessage?.({data:JSON.stringify({type:'poll.reply',id:polls().at(-1).id,items:[],remote:[{id:'dddddddd-dddd-4ddd-8ddd-dddddddddddd',agentId:'agent',sessionId:'session',
      connectionId:'cli',bindingRevision:1,harness:'codex',action:{kind:'view',follow:'task-1',cursor:0},stream:true,longStream:true}]})})
    await vi.waitFor(()=>expect(paths.filter(path=>path.includes('/native-tasks/remote/dddddddd-dddd-4ddd-8ddd-dddddddddddd')).length).toBe(1))
    // The socket still carries polls; it never carries a reply.
    expect(frames().some((frame:{type:string})=>frame.type==='remote.reply')).toBe(false)
    expect(watchers.has('task-1')).toBe(true)
  }finally{await node.close();rmSync(root,{recursive:true,force:true})}
},10000)

it('reads the cloud tool and device file queues on the node channel while it is up',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-channel-queues-'))),paths:string[]=[],sockets:FakeSocket[]=[]
  const poll={version:1 as const,active:[] as string[],busyAgents:[] as string[],stopped:[] as string[]}
  const tools={connected:vi.fn(),pollInput:()=>({...poll,active:[...poll.active]}),accept:vi.fn().mockResolvedValue(undefined),close:vi.fn().mockResolvedValue(undefined)}
  const files={connected:vi.fn(),pollInput:()=>({version:1 as const,busy:[]}),accept:vi.fn(),close:vi.fn().mockResolvedValue(undefined)}
  const native={connected:vi.fn().mockResolvedValue(undefined),pollInput:()=>({version:1,active:[]}),accept:vi.fn(),close:vi.fn().mockResolvedValue(undefined)}
  const control={managedTasks:false,nativeTasks:true,nodeWebSocket:true,remoteReply:true,nodeChannelPolls:true,sqlCloudTools:true,deviceFiles:true}
  const openSocket=vi.fn(async()=>{
    const socket:FakeSocket={send:vi.fn(),close:vi.fn(),onopen:null,onmessage:null,onerror:null,onclose:null}
    socket.close.mockImplementation(()=>{setTimeout(()=>socket.onclose?.(),0)})
    sockets.push(socket);setTimeout(()=>socket.onopen?.(),0)
    return socket
  })
  const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',user:{organization_id:'org',user_id:'owner',username:'owner'} as never,
    factory:vi.fn(()=>{throw new Error('Managed runtime must not start')}),nativeTasks:native as never,remoteTools:tools as never,remoteFiles:files as never,openSocket,
    request:async path=>{
      paths.push(path)
      if(path.endsWith('/register'))return Response.json({version:2,nodeId:'node',epoch:'epoch',token:'token',publicKey:'fixture',leaseMs:45000,control})
      return Response.json({ticket:'ticket',items:[],remote:[]})
    }})
  const live=()=>sockets.at(-1)!
  const frames=()=>live().send.mock.calls.map(call=>JSON.parse(String(call[0])))
  const polls=()=>frames().filter((frame:{type:string})=>frame.type==='poll')
  const http=(suffix:string)=>paths.filter(path=>path.endsWith(suffix)).length
  /** Asks for a fresh poll, then answers it as the Hub would. A poll is answered once. */
  const answered=new Set<unknown>()
  const answer=async(extra:object)=>{
    let id=polls().at(-1).id
    if(answered.has(id)){
      const before=polls().length
      node.notifyNativeSubmission()
      await vi.waitFor(()=>expect(polls().length).toBe(before+1))
      id=polls().at(-1).id
    }
    answered.add(id)
    live().onmessage?.({data:JSON.stringify({type:'poll.reply',id,items:[],remote:[],preparedSubmit:true,...extra})})
  }
  try{
    await node.start()
    await vi.waitFor(()=>expect(polls().length).toBe(1))
    // Both queue inputs ride on the frame the node already sends.
    expect(polls()[0]).toEqual({type:'poll',id:1,active:[],compact:true,tools:poll,files:{version:1,busy:[]}})
    // Until the channel was up, HTTP was the only reader.
    const httpTools=http('/cloud-tools/poll'),httpFiles=http('/files/poll')
    await new Promise(resolve=>setTimeout(resolve,1500))
    // Nothing else polls them from now on: two readers of the cloud tool queue would answer out of order.
    expect(http('/cloud-tools/poll')).toBe(httpTools)
    expect(http('/files/poll')).toBe(httpFiles)
    const delivery={run:{version:1,scope:{runId:'job-1'}}},request={version:1,id:'request-1'}
    const acceptedTools=tools.accept.mock.calls.length,acceptedFiles=files.accept.mock.calls.length
    await answer({tools:[delivery],files:[request]})
    await vi.waitFor(()=>expect(tools.accept).toHaveBeenCalledWith([delivery]))
    expect(files.accept).toHaveBeenCalledWith([request])
    // A reply that does not carry a queue was not a read of it. The tool peer ends
    // any Run missing from a reply, so it must not see this one.
    await answer({files:[]})
    await vi.waitFor(()=>expect(files.accept.mock.calls.length).toBe(acceptedFiles+2))
    expect(tools.accept.mock.calls.length).toBe(acceptedTools+1)
    // A Run the node is serving arrives in a reply, and that reply sets the next
    // poll a second later: the Run is kept alive by polling, as over HTTP.
    poll.active=['job-1']
    await answer({tools:[delivery]})
    const before=polls().length
    // An idle node would have waited five seconds. One poll is in flight at a
    // time, and this one is never answered here.
    await vi.waitFor(()=>expect(polls().length).toBe(before+1),{timeout:1800})
    // The socket drops: both queues go back to HTTP at once.
    live().close()
    await vi.waitFor(()=>expect(http('/cloud-tools/poll')).toBeGreaterThan(httpTools))
    await vi.waitFor(()=>expect(http('/files/poll')).toBeGreaterThan(httpFiles))
    expect(polls().some((frame:{tools?:unknown})=>frame.tools===undefined)).toBe(false)
  }finally{await node.close();rmSync(root,{recursive:true,force:true})}
},15000)

it('keeps both HTTP queue polls when the Hub does not read them on the channel',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-channel-queues-http-'))),paths:string[]=[],sockets:FakeSocket[]=[]
  const tools={connected:vi.fn(),pollInput:()=>({version:1,active:[],busyAgents:[],stopped:[]}),accept:vi.fn().mockResolvedValue(undefined),close:vi.fn().mockResolvedValue(undefined)}
  const files={connected:vi.fn(),pollInput:()=>({version:1,busy:[]}),accept:vi.fn(),close:vi.fn().mockResolvedValue(undefined)}
  const native={connected:vi.fn().mockResolvedValue(undefined),pollInput:()=>({version:1,active:[]}),accept:vi.fn(),close:vi.fn().mockResolvedValue(undefined)}
  const openSocket=vi.fn(async()=>{
    const socket:FakeSocket={send:vi.fn(),close:vi.fn(),onopen:null,onmessage:null,onerror:null,onclose:null}
    socket.close.mockImplementation(()=>{setTimeout(()=>socket.onclose?.(),0)})
    sockets.push(socket);setTimeout(()=>socket.onopen?.(),0)
    return socket
  })
  const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',user:{organization_id:'org',user_id:'owner',username:'owner'} as never,
    factory:vi.fn(()=>{throw new Error('Managed runtime must not start')}),nativeTasks:native as never,remoteTools:tools as never,remoteFiles:files as never,openSocket,
    request:async path=>{
      paths.push(path)
      // A Hub with the channel but without the queues on it.
      if(path.endsWith('/register'))return Response.json({version:2,nodeId:'node',epoch:'epoch',token:'token',publicKey:'fixture',leaseMs:45000,
        control:{managedTasks:false,nativeTasks:true,nodeWebSocket:true,sqlCloudTools:true,deviceFiles:true}})
      return Response.json({ticket:'ticket',items:[],remote:[]})
    }})
  try{
    await node.start()
    await vi.waitFor(()=>expect(tools.accept).toHaveBeenCalled())
    await vi.waitFor(()=>expect(files.accept).toHaveBeenCalled())
    expect(sockets).toHaveLength(1)
    // The node sends no queue input the Hub did not offer to read.
    expect(JSON.parse(String(sockets[0]!.send.mock.calls[0]![0]))).toEqual({type:'poll',id:1,active:[],compact:true})
  }finally{await node.close();rmSync(root,{recursive:true,force:true})}
},10000)

it('hands the app event feed to the channel while the Hub carries it, and takes it back when the channel drops',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-channel-events-'))),paths:string[]=[],sockets:FakeSocket[]=[]
  const native={connected:vi.fn().mockResolvedValue(undefined),pollInput:()=>({version:1,active:[]}),accept:vi.fn(),close:vi.fn().mockResolvedValue(undefined)}
  const peer={attach:vi.fn(),page:vi.fn(),reset:vi.fn()}
  const openSocket=vi.fn(async()=>{
    const socket:FakeSocket={send:vi.fn(),close:vi.fn(),onopen:null,onmessage:null,onerror:null,onclose:null}
    socket.close.mockImplementation(()=>{setTimeout(()=>socket.onclose?.(),0)})
    sockets.push(socket);setTimeout(()=>socket.onopen?.(),0)
    return socket
  })
  const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',user:{organization_id:'org',user_id:'owner',username:'owner'} as never,
    factory:vi.fn(()=>{throw new Error('Managed runtime must not start')}),nativeTasks:native as never,hubEvents:peer as never,openSocket,
    request:async path=>{
      paths.push(path)
      if(path.endsWith('/register'))return Response.json({version:2,nodeId:'node',epoch:'epoch',token:'token',publicKey:'fixture',leaseMs:45000,
        control:{managedTasks:false,nativeTasks:true,nodeWebSocket:true,nodeChannelEvents:true}})
      return Response.json({ticket:'ticket',items:[],remote:[]})
    }})
  const live=()=>sockets.at(-1)!
  const frames=()=>live().send.mock.calls.map(call=>JSON.parse(String(call[0])))
  try{
    await node.start()
    // The channel came up: the app was given the channel's end of the feed.
    await vi.waitFor(()=>expect(peer.attach.mock.calls.at(-1)?.[0]).toBeDefined())
    const transport=peer.attach.mock.calls.at(-1)![0] as {open(after?:string):void;ack(cursor:string):void;stop():void}
    expect(frames()[0]).toEqual({type:'poll',id:1,active:[],compact:true})
    transport.open('12')
    transport.ack('20')
    transport.stop()
    transport.open(undefined)
    expect(frames().slice(1)).toEqual([{type:'events.open',after:'12'},{type:'events.ack',cursor:'20'},{type:'events.stop'},{type:'events.open'}])
    const page={cursor:'20',items:[{cursor:'20',event:{type:'message.new'}}],has_more:false}
    live().onmessage?.({data:JSON.stringify({type:'hub.events',page})})
    expect(peer.page).toHaveBeenCalledWith(page)
    live().onmessage?.({data:JSON.stringify({type:'events.reset',reason:'cursor'})})
    expect(peer.reset).toHaveBeenCalledWith('cursor')
    // A reason the node does not know still means "open it again from the cursor you hold".
    live().onmessage?.({data:JSON.stringify({type:'events.reset',reason:'future-reason'})})
    expect(peer.reset).toHaveBeenLastCalledWith('stalled')
    // The channel drops: the app gets its feed back and reads over HTTP.
    live().close()
    await vi.waitFor(()=>expect(peer.attach).toHaveBeenLastCalledWith(undefined))
  }finally{await node.close();rmSync(root,{recursive:true,force:true})}
},10000)

it('leaves the app event feed alone when the Hub does not carry it',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-channel-events-none-'))),sockets:FakeSocket[]=[]
  const native={connected:vi.fn().mockResolvedValue(undefined),pollInput:()=>({version:1,active:[]}),accept:vi.fn(),close:vi.fn().mockResolvedValue(undefined)}
  const peer={attach:vi.fn(),page:vi.fn(),reset:vi.fn()}
  const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',user:{organization_id:'org',user_id:'owner',username:'owner'} as never,
    factory:vi.fn(()=>{throw new Error('Managed runtime must not start')}),nativeTasks:native as never,hubEvents:peer as never,
    openSocket:async()=>{
      const socket:FakeSocket={send:vi.fn(),close:vi.fn(),onopen:null,onmessage:null,onerror:null,onclose:null}
      socket.close.mockImplementation(()=>{setTimeout(()=>socket.onclose?.(),0)})
      sockets.push(socket);setTimeout(()=>socket.onopen?.(),0)
      return socket
    },
    request:async path=>path.endsWith('/register')
      ?Response.json({version:2,nodeId:'node',epoch:'epoch',token:'token',publicKey:'fixture',leaseMs:45000,control:{managedTasks:false,nativeTasks:true,nodeWebSocket:true}})
      :Response.json({ticket:'ticket',items:[],remote:[]})})
  try{
    await node.start()
    await vi.waitFor(()=>expect(sockets[0]?.send.mock.calls.length).toBeGreaterThan(0))
    await new Promise(resolve=>setTimeout(resolve,300))
    expect(peer.attach).not.toHaveBeenCalled()
    expect(sockets[0]!.send.mock.calls.map(call=>JSON.parse(String(call[0])).type)).toEqual(['poll'])
  }finally{await node.close();rmSync(root,{recursive:true,force:true})}
},10000)

it('keeps HTTP polling when the Hub does not advertise the node channel',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-native-no-channel-'))),paths:string[]=[]
  const openSocket=vi.fn()
  const native={connected:vi.fn().mockResolvedValue(undefined),pollInput:()=>({version:1,active:[]}),accept:vi.fn(),close:vi.fn().mockResolvedValue(undefined)}
  const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',user:{organization_id:'org',user_id:'owner',username:'owner'} as never,
    factory:vi.fn(()=>{throw new Error('Managed runtime must not start')}),nativeTasks:native as never,openSocket,request:async path=>{
      paths.push(path)
      if(path.endsWith('/register'))return Response.json({version:2,nodeId:'node',epoch:'epoch',token:'token',publicKey:'fixture',leaseMs:45000,control:{managedTasks:false,nativeTasks:true,workspaceConsentVersion:2}})
      if(path.endsWith('/native-tasks/poll'))return Response.json({items:[]})
      return Response.json({ok:true})
    }})
  try{
    await node.start();await vi.waitFor(()=>expect(native.accept).toHaveBeenCalled())
    expect(openSocket).not.toHaveBeenCalled()
    expect(paths.some(path=>path.includes('ws-ticket'))).toBe(false)
  }finally{await node.close();rmSync(root,{recursive:true,force:true})}
})

it.each([false,true])('only polls the SQL cloud tool channel when the server advertises it (%s)',async enabled=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-cloud-tool-poll-'))),paths:string[]=[]
  const poll={version:1,active:[],busyAgents:[],stopped:[]}
  const tools={connected:vi.fn(),pollInput:()=>poll,accept:vi.fn().mockResolvedValue(undefined),close:vi.fn().mockResolvedValue(undefined)}
  const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',
    user:{organization_id:'org',user_id:'owner',username:'owner'} as never,remoteTools:tools as never,
    factory:()=>{throw new Error('Legacy executor must not open')},request:async(path,init)=>{
      paths.push(path)
      if(path.endsWith('/register'))return Response.json({version:2,nodeId:'node',epoch:'epoch',token:'token',publicKey:'fixture',leaseMs:45000,
        control:{managedTasks:false,nativeTasks:false,workspaceConsentVersion:2,sqlCloudTools:enabled}})
      if(path.endsWith('/cloud-tools/poll')){
        expect(new Headers(init?.headers).get('x-synbeat-node-token')).toBe('token')
        expect(JSON.parse(String(init?.body))).toEqual(poll)
        return Response.json({items:[]})
      }
      return Response.json({ok:true})
    }})
  try{
    await node.start()
    if(enabled)await vi.waitFor(()=>expect(tools.accept).toHaveBeenCalledWith([]))
    else await vi.waitFor(()=>expect(paths).toContain('/api/hub/runtime/nodes/node/heartbeat'))
    expect(paths.includes('/api/hub/runtime/nodes/node/cloud-tools/poll')).toBe(enabled)
    expect(paths).not.toContain('/api/hub/runtime/nodes/node/poll')
  }finally{await node.close();rmSync(root,{recursive:true,force:true})}
})

it('restores already shared versions from the server and keeps them shared after reopening',async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-group-shares-')))
 const create=()=>new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',user:{organization_id:'org',user_id:1,username:'owner'}as never,factory:()=>{throw new Error('No execution expected')},request:async path=>{
  if(path==='/api/hub/rooms/room')return Response.json({workspace_id:'workspace'})
  if(path.endsWith('/artifacts'))return Response.json({items:[{path:'report.md',sha256:'one'}]})
  return Response.json({})
 }})
 let node=create()
 try{
  Object.assign(node,{registration:{nodeId:'node',epoch:'epoch',token:'token'}})
  node.store.allow('room','agent','Agent',true,'workspace')
  node.store.filesKey('room','agent','workspace')
  node.store.begin({epoch:'epoch',roomId:'room',grant:{payloadDigest:'digest',payload:{runId:'run',agentId:'agent',workspaceId:'workspace'}}}as never)
  node.store.finish('run','completed',[{path:'report.md',sha256:'one',size:1}])
  const state=await node.handle(new Request('synbeat://team/api/desktop/group/rooms/room/agents/agent'))
  expect((await state!.json()).runs[0].files[0].shared).toBe(true)
  await node.close();node=create()
  const restored=await node.handle(new Request('synbeat://team/api/desktop/group/rooms/room/agents/agent'))
  expect((await restored!.json()).runs[0].files[0].shared).toBe(true)
 }finally{await node.close();rmSync(root,{recursive:true,force:true})}
})


describe('automatic execution when joining a room or team', () => {
  for (const scenario of ['new', 'other-owner', 'configured', 'opted-out', 'offline', 'hub-rejected'] as const) {
    it(scenario, async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'ax-auto-binding-')))
      let bindings = 0
      const node = new DesktopGroupNode({
        stateRoot: join(root, 'state'), filesRoot: join(root, 'files'), deviceId: 'device',
        user: { organization_id: 'org', user_id: 1, username: 'owner' } as never,
        factory: () => { throw new Error('No execution expected') },
        request: async path => {
          if (path === '/api/hub/rooms/room') return Response.json({ workspace_id: 'workspace' })
          if (path.endsWith('/members')) return Response.json({ items: [{ agent: { id: 'agent', createdBy: scenario === 'other-owner' ? 'someone' : 'owner', harnessKind: 'pi', roomExecution: { configured: scenario === 'configured' } } }] })
          if (path.endsWith('/bindings')) {
            bindings++
            return Response.json(scenario === 'hub-rejected' ? { detail: 'Permission changed' } : { enabled: true }, { status: scenario === 'hub-rejected' ? 403 : 200 })
          }
          return Response.json({})
        },
      })
      if (scenario !== 'offline') Object.assign(node, { registration: { nodeId: 'node', epoch: 'epoch', token: 'token' } })
      if (scenario === 'opted-out') node.store.allow('room', 'agent', 'Agent', false, 'workspace')
      try {
        const response = await node.handle(new Request('synbeat://team/api/desktop/group/rooms/room/agents/agent', { method: 'POST', body: JSON.stringify({ enabled: true, automatic: true }) }))
        expect(response?.status).toBe(scenario === 'offline' ? 409 : scenario === 'hub-rejected' ? 403 : 200)
        expect(bindings).toBe(scenario === 'new' || scenario === 'hub-rejected' ? 1 : 0)
        expect(Boolean(node.store.consent('room', 'agent')?.enabled)).toBe(scenario === 'new')
      } finally { await node.close(); rmSync(root, { recursive: true, force: true }) }
    })
  }
})


it('browses and edits local group files without uploading; rejects stale saves and busy writes', async () => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-group-files-')))
  let hubWrites=0
  const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',user:{organization_id:'org',user_id:1,username:'owner'} as never,factory:()=>{throw new Error('No execution expected')},request:async(path,init)=>{
    if(init?.method&&init.method!=='GET')hubWrites++
    return Response.json({items:[{agent:{id:'agent',name:'Agent',createdBy:'owner'}}]})
  }})
  const key=node.store.filesKey('room','agent','workspace'),base=`synbeat://team/api/workspace/workspaces/${encodeURIComponent('local-group:'+key)}/files`
  const call=(suffix:string,method='GET',body?:unknown)=>node.handle(new Request(base+suffix,{method,...(body?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})}))
  try {
    expect((await call('/new','POST',{path:'draft.md',content:'original'}))?.status).toBe(201)
    const list=await node.handle(new Request('synbeat://team/api/desktop/group/rooms/room/file-spaces?workspace_id=workspace'))
    expect((await list!.json()).items).toMatchObject([{id:'local-group:'+key,storage:'local',agent_id:'agent',read_only:false}])
    expect((await call('/content','PUT',{path:'draft.md',content:'edited',expected_content:'original'}))?.status).toBe(200)
    expect((await call('/content','PUT',{path:'draft.md',content:'stale',expected_content:'original'}))?.status).toBe(409)
    expect((await (await call('/read?path=draft.md'))!.json()).content).toBe('edited')
    expect((await call('/new','POST',{path:'../escape',content:'no'}))?.status).not.toBe(201)
    const active=(node as any).active as Map<string,unknown>
    active.set('busy',{envelope:{roomId:'room',grant:{payload:{agentId:'agent',workspaceId:'workspace'}}}})
    expect((await call('/content','PUT',{path:'draft.md',content:'busy',expected_content:'edited'}))?.status).toBe(409)
    expect((await call('?path=draft.md','DELETE'))?.status).toBe(409)
    active.clear()
    expect(hubWrites).toBe(0)
  } finally {await node.close();rmSync(root,{recursive:true,force:true})}
})


it('shares a newly created and edited local file using current bytes without any completed run', async () => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-share-current-'))),uploaded:any[]=[]
  const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',user:{organization_id:'org',user_id:1,username:'owner'} as never,factory:()=>{throw new Error('No execution expected')},request:async(path,init)=>{
    expect(path).toBe('/api/workspace/rooms/room/files/share')
    uploaded.push(JSON.parse(String(init?.body)))
    return Response.json({published:1,items:[{path:'shared/Agent/new.md'}]})
  }})
  const key=node.store.filesKey('room','agent','workspace'),base=`synbeat://team/api/workspace/workspaces/${encodeURIComponent('local-group:'+key)}/files`
  const call=(suffix:string,method='POST',body?:unknown)=>node.handle(new Request(base+suffix,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}))
  try {
    await call('/new','POST',{path:'new.md',content:'before'})
    await call('/content','PUT',{path:'new.md',content:'after',expected_content:'before'})
    expect((await call('/share','POST',{path:'new.md'}))?.status).toBe(200)
    expect(uploaded).toHaveLength(1)
    expect(uploaded[0]).toMatchObject({workspace_id:'workspace',agent_id:'agent',file:{path:'new.md',size:5}})
    expect(Buffer.from(uploaded[0].file.data,'base64').toString()).toBe('after')
    expect(node.store.completed('room','agent')).toHaveLength(0)
    expect((await call('/share','POST',{path:'../escape'}))?.status).toBe(422)
    expect(uploaded).toHaveLength(1)
  } finally {await node.close();rmSync(root,{recursive:true,force:true})}
})
