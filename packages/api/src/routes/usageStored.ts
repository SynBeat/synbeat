import {Hono} from 'hono'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import type {PostgresModelUsageStore,TenantScope} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'

export function createStoredUsageRoutes(identity:IdentityStore,repository:(scope:TenantScope)=>PostgresModelUsageStore) {
  const router=new Hono()
  router.use('*',requireAuth(identity))
  router.use('*',async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  const store=(user:AuthUserRow)=>repository({organizationId:(user as any).__membership.organizationId,userId:user.id})
  router.get('/',async c=>c.json(await store(c.get('user')).report({scope:(c.req.query('scope')??'me') as 'me'|'organization',
    from:c.req.query('from')??'',to:c.req.query('to')??'',timezone:c.req.query('timezone')??'Asia/Shanghai',agentId:c.req.query('agent_id'),funding:c.req.query('funding') as 'shared'|'personal'|undefined})))
  router.get('/runs/:id',async c=>c.json(await store(c.get('user')).execution(c.req.param('id'))))
  return router
}
