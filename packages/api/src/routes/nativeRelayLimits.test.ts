import {Hono,type Context,type Next} from 'hono'
import {afterEach,expect,it,vi} from 'vitest'
import type {IdentityStore} from '@synbeat/core'
import type {PostgresDatabase} from '@synbeat/core/postgres'
import {NativeRemoteRelay} from '../services/nativeRemote.js'
import {NodeChannels} from '../services/nodeChannels.js'
import {PostgresNativeTaskService} from '../services/postgresNativeTasks.js'
import {createStoredDeviceRoutes} from './devicesStored.js'
import {createStoredNativeRuntimeRoutes} from './nativeRuntimeStored.js'

vi.mock('./auth.js',()=>({requireAuth:()=>async(c:Context,next:Next)=>{
  const user={id:1,username:'test',publicId:'test',email:null,role:'member',status:'active',
    passwordHash:'',createdAt:'2026-01-01T00:00:00Z',__membership:{organizationId:'org'}}
  c.set('user',user)
  await next()
}}))
afterEach(()=>{vi.restoreAllMocks()})

function fixture(){
  const app=new Hono(),identity={} as IdentityStore,db={} as PostgresDatabase
  const relay=new NativeRemoteRelay(false)
  const owner={organizationId:'org',userId:1,nodeId:'pc',epoch:'epoch'}
  const target={...owner,connectionId:'connection',bindingRevision:1,harness:'codex' as const}
  vi.spyOn(PostgresNativeTaskService.prototype,'remoteOwner').mockResolvedValue(owner)
  vi.spyOn(PostgresNativeTaskService.prototype,'remoteTarget').mockResolvedValue(target)
  // Keep the same mount order as postgresApp. A test of just the native router
  // would miss a sibling's wildcard intercepting the reply before relay.answer.
  app.route('/api/hub/runtime',createStoredDeviceRoutes(identity,db))
  app.route('/api',createStoredNativeRuntimeRoutes(identity,db,{}, {relay,channels:new NodeChannels()}))
  relay.poll(owner)
  const post=(path:string,body:string)=>app.request('/api/hub/runtime/nodes/pc/'+path,{
    method:'POST',body,headers:{'Content-Type':'application/json','Content-Length':String(Buffer.byteLength(body))}})
  return {app,relay,owner,post}
}

it.each([815,16384,16385,17500,27719,31217])('delivers a %i-byte desktop reply to the waiting phone',async bytes=>{
  const {app,relay,owner,post}=fixture()
  const controller=new AbortController()
  const queued=new Promise<void>(resolve=>relay.onQueued(()=>resolve()))
  const phone=app.request('/api/agents/agent/sessions/chat/native-tasks/remote',{method:'POST',signal:controller.signal,
    body:JSON.stringify({connectionId:'connection',bindingRevision:1,action:{kind:'view'}})})
  try{
    await queued
    const [cmd]=relay.poll(owner)
    const frame={status:200,body:{permissionMode:'request',items:[{text:'会话'}]}}
    frame.body.items[0].text+='x'.repeat(bytes-Buffer.byteLength(JSON.stringify(frame)))
    const ack=await post('native-tasks/remote/'+cmd.id,JSON.stringify(frame))
    expect(ack.status).toBe(200)
    const page=await phone
    expect(page.status).toBe(200)
    expect(await page.json()).toEqual(frame.body)
  }finally{controller.abort()}
})

it.each(['view','toolDetail'])('negotiates v3 %s on the mounted Hub and streams read-only results',async kind=>{
  const {app,relay,owner,post}=fixture()
  const controller=new AbortController()
  const queued=new Promise<void>(resolve=>relay.onQueued(()=>resolve()))
  const action=kind==='view'?{kind}:{kind,taskId:'t1',index:0,revision:'a'.repeat(64)}
  const phone=app.request('/api/agents/agent/sessions/chat/native-tasks/remote?stream=3',{
    method:'POST',signal:controller.signal,headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json'},
    body:JSON.stringify({connectionId:'connection',bindingRevision:1,action})})
  try{
    const response=await phone
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    await queued
    const [cmd]=relay.poll(owner)
    expect(cmd).toMatchObject({action,parts:true,stream:true})
    const path='native-tasks/remote/'+cmd.id
    const content=response.text()
    for(const [offset,last] of [[0,false],[20000,true]] as const){
      const ack=await post(path,JSON.stringify({status:200,body:{kind:'native.part',offset,text:'x'.repeat(20000),last},...(!last?{more:true}:{})}))
      expect(ack.status).toBe(200)
    }
    expect((await content).match(/^event: .+$/gm)).toEqual(['event: native.progress','event: native.end'])
  }finally{controller.abort()}
})

it('keeps distinct limits for device control, polls, prepared submissions and remote replies',async()=>{
  const {post}=fixture()
  for(const [path,max] of [
    ['heartbeat',16*1024],['native-tasks/poll',8192],['native-tasks/submit',1024*1024+8192],
    ['native-tasks/remote/id',12*1024*1024],['tool-calls/id/result',7*1024*1024],
  ] as const){
    expect((await post(path,'x'.repeat(max+1))).status,path).toBe(413)
  }
})
