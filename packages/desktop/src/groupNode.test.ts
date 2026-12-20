import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DesktopGroupNode } from './groupNode.js'

describe('group device binding confirmation', () => {
  it.each([true,false])('registers native tools early and gates all task polls on bundle verification (%s)',async valid=>{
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

it('uses explicit native polling without starting managed executors or sending legacy polls',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-native-poll-'))),paths:string[]=[]
  const native={connected:vi.fn().mockResolvedValue(undefined),pollInput:()=>({version:1,active:[]}),accept:vi.fn(),close:vi.fn().mockResolvedValue(undefined)}
  const factory=vi.fn(()=>{throw new Error('Managed runtime must not start')})
  const remoteFiles={connected:vi.fn(),pollInput:()=>({version:1,busy:[]}),accept:vi.fn(),close:vi.fn().mockResolvedValue(undefined)}
  const node=new DesktopGroupNode({stateRoot:join(root,'state'),filesRoot:join(root,'files'),deviceId:'device',user:{organization_id:'org',user_id:'owner',username:'owner'} as never,
    factory,nativeTasks:native as never,remoteFiles:remoteFiles as never,request:async path=>{
      paths.push(path)
      if(path.endsWith('/register'))return Response.json({version:2,nodeId:'node',epoch:'epoch',token:'token',publicKey:'fixture',leaseMs:45000,control:{managedTasks:false,nativeTasks:true,deviceFiles:true,workspaceConsentVersion:2}})
      if(path.endsWith('/native-tasks/poll')||path.endsWith('/files/poll'))return Response.json({items:[]})
      return Response.json({ok:true})
    }})
  try{
    await node.start();await vi.waitFor(()=>expect(native.accept).toHaveBeenCalledWith([],[]))
    expect(paths).toContain('/api/hub/runtime/nodes/node/heartbeat')
    expect(paths).not.toContain('/api/hub/runtime/nodes/node/poll')
    expect(factory).not.toHaveBeenCalled()
    expect(remoteFiles.connected).toHaveBeenCalledTimes(1);expect(remoteFiles.accept).toHaveBeenCalledWith([])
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
