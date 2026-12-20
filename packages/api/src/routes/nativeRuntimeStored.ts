import {Hono,type Context} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {DeviceStoreError,PostgresNativeRuntimeStore,type PostgresDatabase} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'
import {PostgresNativeTaskService} from '../services/postgresNativeTasks.js'

function parse<T>(schema:z.ZodType<T>,value:unknown){const result=schema.safeParse(value);if(!result.success)throw new DeviceStoreError(422,'原生连接请求无效。');return result.data}
export function createStoredNativeRuntimeRoutes(identity:IdentityStore,database:PostgresDatabase,signingEnv:NodeJS.ProcessEnv=process.env){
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
  router.delete(connections+'/:id',async c=>c.json(await store(c).revoke(c.req.param('id')!)))
  router.get(binding,async c=>c.json(await store(c).binding(c.req.param('agentId')!)))
  router.put(binding,async c=>{
    const body=parse(z.object({connection_id:z.string().uuid().nullable(),expected_revision:z.number().int().min(0).max(2147483645)}).strict(),await c.req.json())
    return c.json(await store(c).bind(c.req.param('agentId')!,body.connection_id,body.expected_revision))
  })
  const taskPath='/agents/:agentId/sessions/:sessionId/native-tasks'
  for(const path of [taskPath,taskPath+'/*','/hub/runtime/nodes/:nodeId/native-projects','/hub/runtime/nodes/:nodeId/native-configurations','/hub/runtime/nodes/:nodeId/native-tasks/*']){
    router.use(path,async(c,next)=>{c.header('Cache-Control','no-store');await next()})
    router.use(path,requireAuth(identity))
    router.use(path,bodyLimit({maxSize:path.startsWith('/agents/')?1024*1024:8192,onError:c=>c.json({detail:'原生任务请求过大。'},413)}))
  }
  const tasks=(c:Context)=>{const user=c.get('user') as AuthUserRow;return new PostgresNativeTaskService(database,{userId:user.id,organizationId:(user as any).__membership.organizationId},signingEnv)}
  const credential=(c:Context)=>({nodeId:c.req.param('nodeId')!,epoch:c.req.header('x-synbeat-node-epoch')??'',token:c.req.header('x-synbeat-node-token')??''})
  router.post(taskPath,async c=>c.json(await tasks(c).submit(c.req.param('agentId'),c.req.param('sessionId'),await c.req.json()),201))
  router.get(taskPath+'/:taskId',async c=>c.json(await tasks(c).get(c.req.param('agentId')!,c.req.param('sessionId')!,c.req.param('taskId')!)))
  router.post(taskPath+'/:taskId/cancel',async c=>c.json(await tasks(c).cancel(c.req.param('agentId')!,c.req.param('sessionId')!,c.req.param('taskId')!)))
  router.post(taskPath+'/:taskId/review',async c=>c.json(await tasks(c).review(c.req.param('agentId')!,c.req.param('sessionId')!,c.req.param('taskId')!,await c.req.json())))
  router.post('/hub/runtime/nodes/:nodeId/native-projects',async c=>c.json(await tasks(c).project(credential(c),await c.req.json())))
  router.post('/hub/runtime/nodes/:nodeId/native-configurations',async c=>c.json(await tasks(c).prepare(credential(c),await c.req.json())))
  router.post('/hub/runtime/nodes/:nodeId/native-tasks/poll',async c=>c.json({items:await tasks(c).poll(credential(c),await c.req.json(),c.req.header('X-Synbeat-Native-Compaction')==='1')}))
  router.post('/hub/runtime/nodes/:nodeId/native-tasks/:taskId/report',async c=>c.json(await tasks(c).report(credential(c),c.req.param('taskId'),await c.req.json())))
  return router
}
