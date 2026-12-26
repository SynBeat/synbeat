import {Hono,type Context} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {DeviceStoreError,PostgresNativeRuntimeStore,type PostgresDatabase} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'
import {NativeRemoteRelay} from '../services/nativeRemote.js'
import type {NodeChannels} from '../services/nodeChannels.js'
import {PostgresNativeTaskService} from '../services/postgresNativeTasks.js'

function parse<T>(schema:z.ZodType<T>,value:unknown){const result=schema.safeParse(value);if(!result.success)throw new DeviceStoreError(422,'原生连接请求无效。');return result.data}
export function createStoredNativeRuntimeRoutes(identity:IdentityStore,database:PostgresDatabase,signingEnv:NodeJS.ProcessEnv=process.env,hub?:{relay:NativeRemoteRelay;channels:NodeChannels}){
  const router=new Hono(),connections='/hub/runtime/native-connections',binding='/agents/:agentId/runtime-binding'
  for(const path of [connections,connections+'/*',binding]){
    router.use(path,async(c,next)=>{c.header('Cache-Control','no-store');await next()})
    router.use(path,requireAuth(identity))
    router.use(path,bodyLimit({maxSize:4096,onError:c=>c.json({detail:'原生连接请求过大。'},413)}))
  }
  const store=(c:Context)=>{const user=c.get('user') as AuthUserRow;return new PostgresNativeRuntimeStore(database,{userId:user.id,organizationId:(user as any).__membership.organizationId})}
  router.get(connections,async c=>{
    const query=parse(z.object({limit:z.coerce.number().int().min(1).max(200).default(50),after:z.string().uuid().optional(),organization_context:z.string().optional()}).strict(),c.req.query())
    return c.json(await store(c).list(query.limit,query.after))
  })
  router.post(connections,async c=>{
    const body=parse(z.object({device_id:z.string().max(64),harness_kind:z.enum(['codex','claude-code'])}).strict(),await c.req.json())
    return c.json(await store(c).register(body.device_id,body.harness_kind),201)
  })
  router.delete(connections+'/:id',async c=>{
    const result=await store(c).revoke(c.req.param('id')!)
    // A stream is cut at once, not on its next frame.
    relay.revoke(command=>command.connectionId===c.req.param('id')!)
    return c.json(result)
  })
  router.get(binding,async c=>c.json(await store(c).binding(c.req.param('agentId')!)))
  router.put(binding,async c=>{
    const body=parse(z.object({connection_id:z.string().uuid().nullable(),expected_revision:z.number().int().min(0).max(2147483645)}).strict(),await c.req.json())
    const result=await store(c).bind(c.req.param('agentId')!,body.connection_id,body.expected_revision)
    relay.revoke(command=>command.agentId===c.req.param('agentId')!)
    return c.json(result)
  })
  // The node channel hub shares its relay so a queued command wakes the live socket.
  const relay=hub?.relay??new NativeRemoteRelay()
  const taskPath='/agents/:agentId/sessions/:sessionId/native-tasks'
  // Work that changes what a device should claim reaches its socket at once.
  const announce=(task:{nodeId:string})=>{hub?.channels.wake(task.nodeId)}
  for(const path of [taskPath,taskPath+'/*','/hub/runtime/nodes/:nodeId/native-projects','/hub/runtime/nodes/:nodeId/native-configurations','/hub/runtime/nodes/:nodeId/native-tasks/*']){
    router.use(path,async(c,next)=>{c.header('Cache-Control','no-store');await next()})
    router.use(path,requireAuth(identity))
    const limit=(maxSize:number)=>bodyLimit({maxSize,onError:c=>c.json({detail:'原生任务请求过大。'},413)})
    const normal=limit(path.startsWith('/agents/')?1024*1024:8192),view=limit(12*1024*1024),submit=limit(1024*1024+8192)
    router.use(path,(c,next)=>{
      if(c.req.path.includes('/hub/runtime/nodes/')){
        if(c.req.path.endsWith('/native-tasks/submit'))return submit(c,next)
        if(c.req.path.includes('/native-tasks/remote/'))return view(c,next)
      }
      return normal(c,next)
    })
  }
  const tasks=(c:Context)=>{const user=c.get('user') as AuthUserRow;return new PostgresNativeTaskService(database,{userId:user.id,organizationId:(user as any).__membership.organizationId},signingEnv)}
  const credential=(c:Context)=>({nodeId:c.req.param('nodeId')!,epoch:c.req.header('x-synbeat-node-epoch')??'',token:c.req.header('x-synbeat-node-token')??''})
  router.post(taskPath+'/remote',async c=>{
    const service=tasks(c),agent=c.req.param('agentId')!,session=c.req.param('sessionId')!
    const user=c.get('user') as AuthUserRow
    if(user.token_use==='worker'||(user as any).__jwtPayload?.token_use==='worker')throw new DeviceStoreError(403,'原生任务需要用户身份。')
    const input=await c.req.json(),authorize=()=>service.remoteTarget(agent,session)
    const version=c.req.query('stream')
    if(version==='3'||c.req.header('accept')==='text/event-stream')
      return relay.stream(agent,session,input,c.req.raw.signal,authorize,version==='2'||version==='3',version==='3')
    const reply=await relay.exchange(agent,session,input,c.req.raw.signal,authorize)
    return c.json(reply.body as object,reply.status as 200)
  })
  router.post(taskPath,async c=>{const task=await tasks(c).submit(c.req.param('agentId'),c.req.param('sessionId'),await c.req.json());announce(task);return c.json(task,201)})
  router.get(taskPath+'/:taskId',async c=>c.json(await tasks(c).get(c.req.param('agentId')!,c.req.param('sessionId')!,c.req.param('taskId')!)))
  router.post(taskPath+'/:taskId/cancel',async c=>{const task=await tasks(c).cancel(c.req.param('agentId')!,c.req.param('sessionId')!,c.req.param('taskId')!);announce(task);return c.json(task)})
  router.post(taskPath+'/:taskId/review',async c=>c.json(await tasks(c).review(c.req.param('agentId')!,c.req.param('sessionId')!,c.req.param('taskId')!,await c.req.json())))
  router.post('/hub/runtime/nodes/:nodeId/native-projects',async c=>c.json(await tasks(c).project(credential(c),await c.req.json())))
  router.post('/hub/runtime/nodes/:nodeId/native-configurations',async c=>c.json(await tasks(c).prepare(credential(c),await c.req.json())))
  router.post('/hub/runtime/nodes/:nodeId/native-tasks/submit',async c=>{
    const user=c.get('user') as AuthUserRow
    if(user.token_use==='worker'||(user as any).__jwtPayload?.token_use==='worker')throw new DeviceStoreError(403,'原生任务需要用户身份。')
    const task=await tasks(c).submitPrepared(credential(c),await c.req.json())
    announce(task)
    return c.json(task,201)
  })
  router.post('/hub/runtime/nodes/:nodeId/native-tasks/poll',async c=>{
    const service=tasks(c),device=credential(c)
    const items=await service.poll(device,await c.req.json(),c.req.header('X-Synbeat-Native-Compaction')==='1')
    // poll() authenticated this exact device and epoch. Do not add a second DB round trip.
    const user=c.get('user') as AuthUserRow
    const remoteOwner=c.req.header('X-Synbeat-Native-Remote')==='1'?{
      organizationId:(user as any).__membership.organizationId,userId:user.id,nodeId:device.nodeId,epoch:device.epoch}:undefined
    // One delivery channel per device. A live socket or a long poll claims the
    // commands; this short poll must not take them first.
    const remote=remoteOwner&&!relay.waiting(remoteOwner)&&!hub?.channels.has(device.nodeId)?relay.poll(remoteOwner):undefined
    return c.json({items,remote,remoteWait:remoteOwner!==undefined,preparedSubmit:true})
  })
  router.post('/hub/runtime/nodes/:nodeId/native-tasks/remote-wait',async c=>{
    const service=tasks(c),device=credential(c)
    // A device with a live socket is signalled there; nothing waits here.
    if(hub?.channels.has(device.nodeId))return c.json({remote:[]})
    return c.json({remote:await relay.wait(()=>service.remoteOwner(device),c.req.raw.signal)})
  })
  router.post('/hub/runtime/nodes/:nodeId/native-tasks/remote/:id',async c=>{
    const owner=await tasks(c).remoteOwner(credential(c))
    return c.json(await relay.answer(owner,c.req.param('id'),await c.req.json()))
  })
  router.post('/hub/runtime/nodes/:nodeId/native-tasks/:taskId/report',async c=>c.json(await tasks(c).report(credential(c),c.req.param('taskId'),await c.req.json())))
  return router
}
