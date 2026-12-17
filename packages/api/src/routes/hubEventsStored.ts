import {Hono} from 'hono'
import {streamSSE} from '../sse.js'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {PostgresHubEventStore,ExecutionStoreError,type PostgresDatabase} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'

export function createStoredHubEventRoutes(identity:IdentityStore,database:PostgresDatabase){
  const router=new Hono(),auth=requireAuth(identity),streams=new Map<string,number>();let total=0
  router.use('*',auth)
  router.use('*',async(c,next)=>{c.header('Cache-Control','no-store, no-transform');await next()})
  const scope=(user:AuthUserRow)=>({organizationId:(user as any).__membership.organizationId as string,userId:user.id})
  router.get('/',async c=>{
    const limit=c.req.query('limit'),after=c.req.query('after')
    if(limit!==undefined&&!/^\d{1,3}$/.test(limit))throw new ExecutionStoreError(422,'通知分页参数无效。')
    return c.json(await new PostgresHubEventStore(database,scope(c.get('user'))).page(after,limit===undefined?100:Number(limit)))
  })
  router.get('/stream',async c=>{
    const actor=scope(c.get('user')),key=JSON.stringify(actor),repo=new PostgresHubEventStore(database,actor)
    if(total>=256||(streams.get(key)??0)>=4)return c.json({detail:'实时连接过多，请关闭重复页面后重试。'},429)
    let page=await repo.page(c.req.query('after')??c.req.header('Last-Event-ID'))
    // Recheck after admission I/O; concurrent handshakes must not exceed the limit.
    if(total>=256||(streams.get(key)??0)>=4)return c.json({detail:'实时连接过多，请关闭重复页面后重试。'},429)
    total++;streams.set(key,(streams.get(key)??0)+1)
    return streamSSE(c,async stream=>{
      const deadline=Date.now()+30*60*1000;let sentAt=0,previous=''
      try{
        while(!stream.aborted&&Date.now()<deadline){
          if(page.cursor!==previous||page.items.length||Date.now()-sentAt>=10000){
            await stream.writeSSE({id:page.cursor,event:'hub.events',data:JSON.stringify(page)})
            previous=page.cursor;sentAt=Date.now()
          }
          await stream.sleep(page.has_more?25:1000)
          if(stream.aborted)break
          await auth(c,async()=>{})
          const current=scope(c.get('user'))
          if(current.organizationId!==actor.organizationId||current.userId!==actor.userId)break
          page=await repo.page(page.cursor)
        }
      }finally{total--;const count=(streams.get(key)??1)-1;if(count)streams.set(key,count);else streams.delete(key)}
    },async(_error,stream)=>{await stream.close()})
  })
  return router
}
