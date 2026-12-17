import {Hono} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {ExecutionStoreError,PostgresScheduleStore,type PostgresDatabase,type TenantScope} from '@synbeat/core/postgres'
import type {ScheduleAction} from '@synbeat/types'
import {requireAuth} from './auth.js'
import {postgresScheduleTiming} from '../services/postgresScheduleTiming.js'

const id=z.string().min(1).max(200),version=z.number().int().min(1).max(2147483646)
const fields={name:z.string().trim().min(1).max(160),description:z.string().max(2000),cron_expression:z.string().min(1).max(120),timezone:z.string().min(1).max(100),
  agent_id:id,room_id:z.union([id,z.literal('')]),session_id:id,prompt:z.string().trim().max(8000),enabled:z.boolean(),expires_at:z.string().max(64).nullable(),notification_mode:z.enum(['always','changes']),version}
const create=z.object(fields).partial().required({name:true,cron_expression:true,agent_id:true}).strict()
const update=z.object(fields).partial().strict()
const parse=<T>(schema:z.ZodType<T>,value:unknown)=>{const r=schema.safeParse(value);if(!r.success)throw new ExecutionStoreError(422,'计划参数无效。');return r.data}
const operation=(b:z.infer<typeof update>):Partial<ScheduleAction>=>({...(b.name!==undefined?{name:b.name}:{}),...(b.description!==undefined?{reason:b.description}:{}),
  ...(b.prompt!==undefined?{instructions:b.prompt}:{}),...(b.cron_expression!==undefined?{cron:b.cron_expression}:{}),...(b.timezone!==undefined?{timezone:b.timezone}:{}),
  ...(b.expires_at!==undefined?{ends_at:b.expires_at}:{}),...(b.notification_mode!==undefined?{notification:b.notification_mode}:{})})
export function createStoredScheduleRoutes(identity:IdentityStore,database:PostgresDatabase,wake?:()=>void) {
  const router=new Hono()
  router.use('*',requireAuth(identity),bodyLimit({maxSize:64*1024,onError:c=>c.json({detail:'计划请求过大。'},413)}))
  router.use('*',async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  const repo=(u:AuthUserRow)=>new PostgresScheduleStore(database,{organizationId:(u as any).__membership.organizationId,userId:u.id} as TenantScope,postgresScheduleTiming)
  router.get('/',async c=>c.json({items:await repo(c.get('user')).list({roomId:c.req.query('room_id'),agentId:c.req.query('agent_id'),sessionId:c.req.query('session_id')})}))
  router.get('/:id/runs',async c=>c.json({items:await repo(c.get('user')).runs(c.req.param('id'))}))
  router.post('/',async c=>{
    const body=parse(create,await c.req.json()),store=repo(c.get('user'))
    if(Boolean(body.room_id)===Boolean(body.session_id))throw new ExecutionStoreError(422,'计划需要绑定一个群聊或具体私聊会话。')
    const row=await store.create(body.room_id?{roomId:body.room_id,agentId:body.agent_id}:{sessionId:body.session_id!},
      {action:'create',timezone:'UTC',ends_at:null,...operation(body),instructions:body.prompt?.trim()||'请执行定时计划：'+body.name,reason:body.description?.trim()||'用户创建的定时计划'},
      {expectedAgent:body.agent_id,enabled:body.enabled})
    try{wake?.()}catch{}
    return c.json(row,201)
  })
  router.patch('/:id',async c=>{
    const body=parse(update,await c.req.json()),store=repo(c.get('user')),id=c.req.param('id'),current=await store.get(id)
    if(body.agent_id!==undefined&&body.agent_id!==current.agent_id||body.room_id!==undefined&&(body.room_id||null)!==current.room_id||body.session_id!==undefined&&body.session_id!==current.session_id)
      throw new ExecutionStoreError(422,'计划不能更换会话或智能体，请重新创建。')
    const row=await store.change(id,{...operation(body),...(body.prompt!==undefined?{instructions:body.prompt.trim()||'请执行定时计划：'+(body.name??current.name)}:{}),id,action:body.enabled===false?'pause':body.enabled===true?'resume':'update'},body.version)
    try{wake?.()}catch{};return c.json(row)
  })
  router.post('/:id/toggle',async c=>{
    const body=parse(z.object({version:version.optional()}).strict(),await c.req.json().catch(()=>({}))),store=repo(c.get('user')),id=c.req.param('id'),row=await store.get(id)
    const saved=await store.change(id,{action:row.enabled?'pause':'resume',id},body.version??row.version)
    try{wake?.()}catch{};return c.json(saved)
  })
  router.delete('/:id',async c=>{await repo(c.get('user')).change(c.req.param('id'),{action:'cancel'});return c.body(null,204)})
  return router
}
