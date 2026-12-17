import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { ExecutionStoreError,type PostgresExecutionStore,type TenantScope } from '@synbeat/core/postgres'
import type { AuthUserRow,IdentityStore } from '@synbeat/core'
import { requireAuth } from './auth.js'

/** Status/cancellation only. Enqueue and worker leases stay internal until runtime migration is complete. */
export function createStoredExecutionRoutes(identity:IdentityStore,repository:(scope:TenantScope)=>Pick<PostgresExecutionStore,'get'|'attempts'|'cancel'>) {
  const router=new Hono()
  router.use('*',requireAuth(identity))
  router.use('*',bodyLimit({maxSize:1024,onError:c=>c.json({detail:'请求过大。'},413)}))
  const store=(user:AuthUserRow)=>repository({organizationId:(user as any).__membership.organizationId,userId:user.id})
  router.get('/:id',async c=>c.json(await store(c.get('user')).get(c.req.param('id'))))
  router.get('/:id/attempts',async c=>c.json({items:await store(c.get('user')).attempts(c.req.param('id'))}))
  router.post('/:id/cancel',async c=> {
    const body=await c.req.text()
    if(body.trim()) {
      const value:unknown=JSON.parse(body)
      if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length) throw new ExecutionStoreError(422,'取消请求不接受执行参数。')
    }
    return c.json(await store(c.get('user')).cancel(c.req.param('id')))
  })
  return router
}
