import {Hono} from 'hono'
import type {IdentityStore,AuthUserRow} from '@synbeat/core'
import {PostgresContactStore,type PostgresDatabase,CollaborationStoreError} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'

export function createStoredContactRoutes(identity:IdentityStore,database:PostgresDatabase){
  const router=new Hono()
  router.use('*',requireAuth(identity))
  router.use('*',async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  const store=(user:AuthUserRow)=>new PostgresContactStore(database,{organizationId:(user as any).__membership.organizationId,userId:user.id})
  router.get('/',async c=>{
    const raw=c.req.query('limit'),limit=raw===undefined?200:/^[0-9]+$/.test(raw)?Number(raw):NaN
    return c.json(await store(c.get('user')).list(limit,c.req.query('before')))
  })
  for(const method of ['post','delete'] as const)router[method]('/:userId',async c=>{
    const id=c.req.param('userId')
    if(!id||id.length>200||id.includes('\0'))throw new CollaborationStoreError(422,'联系人标识无效。')
    const repo=store(c.get('user'))
    return c.json(await (method==='post'?repo.add(id):repo.remove(id)),method==='post'?201:200)
  })
  return router
}
