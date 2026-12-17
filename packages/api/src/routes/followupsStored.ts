import {Hono} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {ExecutionStoreError,PostgresScheduleStore,type PostgresDatabase} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'
import {postgresScheduleTiming} from '../services/postgresScheduleTiming.js'

const change=z.object({action:z.literal('cancel').optional(),due_at:z.string().max(64).optional(),instructions:z.string().trim().min(1).max(2000).optional(),version:z.number().int().positive().optional()}).strict()
const operation=(body:z.infer<typeof change>)=>({action:body.action??'update' as const,...(body.due_at!==undefined?{due_at:body.due_at}:{}),...(body.instructions!==undefined?{instructions:body.instructions}:{})})
function parse<T>(schema:z.ZodType<T>,input:unknown){const r=schema.safeParse(input);if(!r.success)throw new ExecutionStoreError(422,'跟进参数无效。');return r.data}
export function createStoredFollowupRoutes(identity:IdentityStore,database:PostgresDatabase,wake?:()=>void){
  const router=new Hono()
  router.use('*',requireAuth(identity),bodyLimit({maxSize:16*1024,onError:c=>c.json({detail:'跟进请求过大。'},413)}))
  router.use('*',async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  const repo=(u:AuthUserRow)=>new PostgresScheduleStore(database,{organizationId:(u as any).__membership.organizationId,userId:u.id},postgresScheduleTiming)
  router.get('/agents/:agentId/settings',async c=>c.json(await repo(c.get('user')).followupSettings(c.req.param('agentId'))))
  router.put('/agents/:agentId/settings',async c=>{
    const body=parse(z.object({enabled:z.boolean()}).strict(),await c.req.json())
    const result=await repo(c.get('user')).followupSettings(c.req.param('agentId'),body.enabled)
    try{wake?.()}catch{};return c.json(result)
  })
  router.get('/private/:agentId/:sessionId',async c=>{
    const store=repo(c.get('user')),agentId=c.req.param('agentId'),settings=await store.followupSettings(agentId)
    return c.json({...await store.followups({agentId,sessionId:c.req.param('sessionId')}),...settings})
  })
  router.patch('/private/:agentId/:sessionId/:id',async c=>{
    const body=parse(change,await c.req.json())
    const result=await repo(c.get('user')).changeFollowup(c.req.param('id'),operation(body),
      {agentId:c.req.param('agentId'),sessionId:c.req.param('sessionId')},body.version)
    try{wake?.()}catch{};return c.json(result)
  })
  router.get('/:roomId',async c=>c.json(await repo(c.get('user')).followups({roomId:c.req.param('roomId')})))
  router.patch('/:roomId/:id',async c=>{
    const body=parse(change,await c.req.json())
    const result=await repo(c.get('user')).changeFollowup(c.req.param('id'),operation(body),{roomId:c.req.param('roomId')},body.version)
    try{wake?.()}catch{};return c.json(result)
  })
  return router
}
