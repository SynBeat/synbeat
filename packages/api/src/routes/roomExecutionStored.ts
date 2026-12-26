import {Hono} from 'hono'
import {createHash} from 'node:crypto'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {ExecutionStoreError,PostgresRoomExecutionSettingsStore,PostgresRoomTaskStore,type PostgresDatabase,type PostgresModelService,type TenantScope} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'
import type {StoredPrivateTasksOptions} from './privateTasksStored.js'

const id=z.string().min(1).max(200),version=z.number().int().min(0).max(2147483646)
const settings=z.object({version,member_grant_id:z.string().uuid(),enabled:z.boolean(),read_only:z.boolean(),network_enabled:z.boolean().optional(),permission_mode:z.enum(['request','full'])}).strict()
const submit=z.object({request_id:id,agent_id:id,message:z.string().trim().min(1).max(65536),expected_consent_id:z.string().uuid()}).strict()
const control=z.discriminatedUnion('type',[
  z.object({type:z.literal('cancel')}).strict(),
  z.object({type:z.literal('review'),version,attempt:z.number().int().min(1).max(10)}).strict(),
  z.object({type:z.literal('approval'),id,action_digest:z.string().regex(/^[a-f0-9]{64}$/),decision:z.enum(['approved','rejected'])}).strict(),
])
const parse=<T>(schema:z.ZodType<T>,value:unknown)=>{const result=schema.safeParse(value);if(!result.success)throw new ExecutionStoreError(422,'群执行请求参数无效。');return result.data}
export function createStoredRoomExecutionRoutes(identity:IdentityStore,database:PostgresDatabase,models:PostgresModelService,options:StoredPrivateTasksOptions&{networkAvailable?:()=>boolean}) {
  // Not under /hub/rooms/, where a single word after it is the id of a room.
  const router=new Hono(),base='/hub/rooms/:id/execution',activity='/hub/room-activity'
  for(const path of [base,base+'/*',activity]){
    router.use(path,requireAuth(identity))
    router.use(path,bodyLimit({maxSize:256*1024,onError:c=>c.json({detail:'群执行请求过大。'},413)}))
    router.use(path,async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  }
  const scope=(user:AuthUserRow):TenantScope=>({organizationId:(user as any).__membership.organizationId,userId:user.id})
  const tasks=(user:AuthUserRow)=>new PostgresRoomTaskStore(database,scope(user))
  const configuration=(user:AuthUserRow)=>new PostgresRoomExecutionSettingsStore(database,scope(user),models)
  router.get(base+'/agents/:agentId',async c=>c.json({...await configuration(c.get('user')).get(c.req.param('id')!,c.req.param('agentId')!),available:options.available(),network_available:Boolean(options.networkAvailable?.())}))
  router.put(base+'/agents/:agentId',async c=>{
    const body=parse(settings,await c.req.json())
    const current=await configuration(c.get('user')).get(c.req.param('id')!,c.req.param('agentId')!)
    if(body.enabled&&!body.read_only&&(body.network_enabled??current.network_enabled)&&!options.networkAvailable?.())return c.json({detail:'云端网络出口尚未配置。'},503)
    const saved=await configuration(c.get('user')).update(c.req.param('id')!,c.req.param('agentId')!,body)
    try{options.wake()}catch{}
    return c.json({...saved,available:options.available(),network_available:Boolean(options.networkAvailable?.())})
  })
  // A poll that already shows this exact answer gets its revision back alone. The revision is the
  // hash of the answer as served, so nothing a client can see is left out of the comparison.
  router.get(base+'/tasks',async c=>{
    const items=await tasks(c.get('user')).list(c.req.param('id')!),available=options.available()
    const revision=createHash('sha256').update(JSON.stringify({items,available})).digest('base64url')
    return c.json({items,available,revision,...(c.req.query('revision')===revision?{unchanged:true,items:[]}:{})})
  })
  // What is running in every room at once: the conversation list polls it in one request in place of
  // one per room. Only tasks that are still running come back, so the answer is usually empty.
  router.get(activity,async c=>{
    const items=await tasks(c.get('user')).active(),available=options.available()
    const revision=createHash('sha256').update(JSON.stringify({items,available})).digest('base64url')
    return c.json({items,available,revision,...(c.req.query('revision')===revision?{unchanged:true,items:[]}:{})})
  })
  router.post(base+'/tasks',async c=>{
    const body=parse(submit,await c.req.json()),room=c.req.param('id')!
    await configuration(c.get('user')).get(room,body.agent_id)
    if(!options.available())return c.json({detail:'群任务执行服务尚未就绪。'},503)
    const task=await tasks(c.get('user')).submit(room,body.agent_id,{requestId:body.request_id,message:body.message,consentId:body.expected_consent_id})
    try{options.wake()}catch{}
    return c.json(task,201)
  })
  router.get(base+'/tasks/:taskId',async c=>c.json(await tasks(c.get('user')).get(c.req.param('id')!,c.req.param('taskId')!)))
  router.post(base+'/tasks/:taskId/retry',async c=>{
    const body=parse(z.object({request_id:id,expected_consent_id:z.string().uuid()}).strict(),await c.req.json())
    if(!options.available())return c.json({detail:'群任务执行服务尚未就绪。'},503)
    const result=await tasks(c.get('user')).retry(c.req.param('id')!,c.req.param('taskId')!,body)
    try{options.wake()}catch{}
    return c.json(result,201)
  })
  router.post(base+'/tasks/:taskId/control',async c=>{
    const body=parse(control,await c.req.json()),repo=tasks(c.get('user')),room=c.req.param('id')!,task=c.req.param('taskId')!
    const result=body.type==='approval'?await repo.decide(room,task,body.id,body.action_digest,body.decision)
      :await repo.control(room,task,body.type,body.type==='review'?body:undefined)
    try{options.wake()}catch{}
    return c.json(result)
  })
  return router
}
