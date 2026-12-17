import {Hono} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {AgentMemoryStoreError,PostgresAgentMemoryStore,type PostgresDatabase} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'

const edit=z.object({content:z.string().max(64000),expected_version:z.number().int().min(0).max(2147483645)}).strict()
export function createStoredAgentMemoryRoutes(identity:IdentityStore,database:PostgresDatabase) {
  const router=new Hono(),path='/agents/:id/memory'
  for(const entry of [path,path+'/*']) {
    router.use(entry,requireAuth(identity))
    router.use(entry,bodyLimit({maxSize:512*1024,onError:c=>c.json({detail:'记忆请求过大。'},413)}))
    router.use(entry,async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  }
  const store=(user:AuthUserRow)=>new PostgresAgentMemoryStore(database,{userId:user.id,organizationId:(user as any).__membership.organizationId})
  router.get(path,async c=>c.json(await store(c.get('user')).get(c.req.param('id'))))
  router.get(path+'/versions',async c=>{
    const query=z.object({limit:z.coerce.number().int().min(1).max(20).default(20),before:z.coerce.number().int().min(1).max(2147483646).optional()}).strict().safeParse(c.req.query())
    if(!query.success)throw new AgentMemoryStoreError(422,'记忆历史分页参数无效。')
    return c.json(await store(c.get('user')).history(c.req.param('id')!,query.data.limit,query.data.before))
  })
  router.post(path+'/restore/:version',async c=>{
    const body=z.object({expected_version:z.number().int().min(0).max(2147483645)}).strict().safeParse(await c.req.json())
    const version=z.coerce.number().int().min(1).max(2147483646).safeParse(c.req.param('version'))
    if(!body.success||!version.success)throw new AgentMemoryStoreError(422,'恢复记忆需要有效的历史版本和当前版本。')
    return c.json(await store(c.get('user')).restore(c.req.param('id')!,version.data,body.data.expected_version))
  })
  router.put(path,async c=>{
    const body=edit.safeParse(await c.req.json())
    if(!body.success)throw new AgentMemoryStoreError(422,'记忆内容和版本无效。')
    return c.json(await store(c.get('user')).update(c.req.param('id'),body.data.content,body.data.expected_version))
  })
  return router
}
