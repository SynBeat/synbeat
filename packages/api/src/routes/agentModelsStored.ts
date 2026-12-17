import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { AuthUserRow,IdentityStore } from '@synbeat/core'
import { ModelStoreError,type PostgresAgentModelStore,type TenantScope } from '@synbeat/core/postgres'
import { requireAuth } from './auth.js'

export function createStoredAgentModelRoutes(identity:IdentityStore,repository:(scope:TenantScope)=>PostgresAgentModelStore) {
  const router=new Hono()
  router.use('/agents/:id/model-binding',requireAuth(identity))
  router.use('/agents/:id/model-binding',bodyLimit({maxSize:2048,onError:c=>c.json({detail:'模型绑定请求过大。'},413)}))
  router.use('/agents/:id/model-binding',async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  const store=(user:AuthUserRow)=>repository({userId:user.id,organizationId:(user as any).__membership.organizationId})
  const input=z.object({version:z.number().int().min(0).max(2147483646),provider_id:z.string().min(1).max(200),model:z.string().min(1).max(256)}).strict()
  router.get('/agents/:id/model-binding',async c=>c.json({binding:await store(c.get('user')).get(c.req.param('id'))}))
  router.put('/agents/:id/model-binding',async c=> {
    const body=input.safeParse(await c.req.json());if(!body.success) throw new ModelStoreError(422,'模型绑定参数无效。')
    return c.json({binding:await store(c.get('user')).bind(c.req.param('id'),body.data.version,body.data.provider_id,body.data.model)})
  })
  router.delete('/agents/:id/model-binding',async c=> {
    const raw=c.req.query('version')??'';if(!/^[1-9]\d*$/.test(raw)) throw new ModelStoreError(422,'模型绑定版本无效。')
    await store(c.get('user')).remove(c.req.param('id'),Number(raw));return c.json({status:'deleted'})
  })
  return router
}
