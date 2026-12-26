import {randomUUID} from 'node:crypto'
import {Hono} from 'hono'
import {streamSSE} from '../sse.js'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {PostgresHubEventStore,ExecutionStoreError,TenantAccessError,type PostgresDatabase,type TenantScope} from '@synbeat/core/postgres'
import {requireAuth} from '../routes/auth.js'
import {HubEventPump} from './hubEventPump.js'
import type {PostgresEventListener} from './postgresEventListener.js'

// A live subscription re-verifies its token on this cadence; membership loss
// still ends the next read at once.
const IDENTITY_RECHECK_MS=30_000
// Notifications are not durable. These timers bound a missed notification.
const NOTIFY_FALLBACK_MS=2000,POLL_FALLBACK_MS=500,HEARTBEAT_MS=10000,MAX_WAIT_MS=30_000
// Opt-in diagnostics: counts and timings only, never cursors, payloads or users.
const debug=process.env.SYNBEAT_EVENT_DEBUG==='1'?(...args:unknown[])=>console.error('[hub-events]',...args):()=>{}

export type HubEventPage={cursor:string;items:{cursor:string;event:Record<string,unknown>}[];has_more:boolean}

/** One event feed per Hub process. Browsers and phones read it over HTTP and
 * SSE; a desktop node has the same pages pushed over its node channel. There is
 * one publication per organization, so every reader of an organization sees the
 * same head, whichever way it reads. */
export function createHubEventFeed(database:PostgresDatabase,listener?:PostgresEventListener){
  // `streams` counts open streams per member, for the limit. `scopes` holds one
  // publishing identity per open reader: a member's phone and desktop share the
  // member key, and closing one of them must not remove the other's identity.
  const streams=new Map<string,number>();let total=0,opened=0
  // Publication takes an organization-level lock. Any active reader may drive
  // it; a revoked actor is replaced by the next subscriber on the following wake.
  const scopes=new Map<string,Map<string,TenantScope>>()
  // Readers that are told each time an organization has published: node channels.
  const published=new Map<string,Set<() => void>>()
  const pump=new HubEventPump(async organizationId=>{
    let last:unknown
    for(const scope of scopes.get(organizationId)?.values()??[]){
      try{const head=await new PostgresHubEventStore(database,scope).publish();debug('published',{pending:head.pending});return head}
      catch(error){if(!(error instanceof TenantAccessError)&&(error as {code?:string}).code!=='42501')throw error;last=error}
    }
    throw last??new Error('No active subscriber for '+organizationId)
  },(organizationId,error)=>debug('publish-failed',{reason:error instanceof Error?error.message:'unknown'}))
  // Told by the pump once it has recorded the head. A reader that was told
  // earlier would read against the previous head and miss this publication.
  pump.onPublished(organizationId=>{for(const notify of published.get(organizationId)??[])notify()})
  listener?.onNotify(organizationId=>{debug('notified');pump.wake(organizationId)})
  // LISTEN is in place again after a reconnect: catch up before trusting notifications.
  listener?.onReady(()=>{debug('listener-ready');pump.wakeAll()})
  let fallback:ReturnType<typeof setInterval>|undefined
  const ensureFallback=()=>{
    if(fallback)return
    fallback=setInterval(()=>pump.wakeAll(),listener?NOTIFY_FALLBACK_MS:POLL_FALLBACK_MS)
    fallback.unref?.()
  }
  const stopFallback=()=>{if(fallback&&!pump.organizations.length){clearInterval(fallback);fallback=undefined}}

  const routes=(identity:IdentityStore)=>{
    const router=new Hono(),auth=requireAuth(identity)
    router.use('*',auth)
    router.use('*',async(c,next)=>{c.header('Cache-Control','no-store, no-transform');await next()})
    const scope=(user:AuthUserRow)=>({organizationId:(user as any).__membership.organizationId as string,userId:user.id})
    router.get('/',async c=>{
      const limit=c.req.query('limit'),after=c.req.query('after')
      if(limit!==undefined&&!/^\d{1,3}$/.test(limit))throw new ExecutionStoreError(422,'通知分页参数无效。')
      const actor=scope(c.get('user'))
      // A cursor poller publishes only while no live subscriber drives the organization.
      return c.json(await new PostgresHubEventStore(database,actor).page(after,limit===undefined?100:Number(limit),pump.head(actor.organizationId)))
    })
    router.get('/stream',async c=>{
      const actor=scope(c.get('user')),key=JSON.stringify(actor),repo=new PostgresHubEventStore(database,actor),organizationId=actor.organizationId
      if(total>=256||(streams.get(key)??0)>=4)return c.json({detail:'实时连接过多，请关闭重复页面后重试。'},429)
      let page=await repo.page(c.req.query('after')??c.req.header('Last-Event-ID'))
      // Recheck after admission I/O; concurrent handshakes must not exceed the limit.
      if(total>=256||(streams.get(key)??0)>=4)return c.json({detail:'实时连接过多，请关闭重复页面后重试。'},429)
      total++;streams.set(key,(streams.get(key)??0)+1)
      const slot=String(++opened)
      const actors=scopes.get(organizationId)??new Map<string,TenantScope>()
      actors.set(slot,actor);scopes.set(organizationId,actors)
      const unsubscribe=pump.subscribe(organizationId)
      ensureFallback()
      debug('stream-open',{streams:total})
      return streamSSE(c,async stream=>{
        const reader=new AbortController()
        stream.onAbort(()=>reader.abort())
        const deadline=Date.now()+30*60*1000;let sentAt=0,previous='',checkedAt=Date.now()
        try{
          while(!stream.aborted&&Date.now()<deadline){
            if(page.cursor!==previous||page.items.length||Date.now()-sentAt>=HEARTBEAT_MS){
              await stream.writeSSE({id:page.cursor,event:'hub.events',data:JSON.stringify(page)})
              previous=page.cursor;sentAt=Date.now()
            }
            // Wake on publication; a backlog page re-reads at once, an idle reader
            // still wakes for its heartbeat instead of polling every second.
            const untilHeartbeat=Math.max(1000,HEARTBEAT_MS-(Date.now()-sentAt))
            const waiting=Date.now()
            await pump.waitFor(organizationId,page.has_more?25:Math.min(MAX_WAIT_MS,untilHeartbeat),reader.signal)
            debug('woke',{after:Date.now()-waiting,aborted:stream.aborted})
            if(stream.aborted)break
            if(Date.now()-checkedAt>=IDENTITY_RECHECK_MS){
              await auth(c,async()=>{})
              const current=scope(c.get('user'))
              if(current.organizationId!==actor.organizationId||current.userId!==actor.userId)break
              checkedAt=Date.now()
            }
            // Membership and visibility are enforced by this scoped read on every wake.
            page=await repo.page(page.cursor,100,pump.head(organizationId))
            debug('read',{items:page.items.length,more:page.has_more})
          }
        }catch(error){debug('stream-failed',{reason:error instanceof Error?error.message:'unknown'});throw error}
        finally{
          total--;const count=(streams.get(key)??1)-1;if(count)streams.set(key,count);else streams.delete(key)
          unsubscribe();actors.delete(slot);if(!actors.size)scopes.delete(organizationId);stopFallback()
        }
      },async(_error,stream)=>{await stream.close()})
    })
    return router
  }

  /** For a desktop node's socket. The account becomes one of the organization's
   * publishing identities and the organization is driven while the socket holds
   * this subscription. `onPublish` runs each time the organization publishes.
   * The returned function releases all of it. */
  const subscribe=(scope:TenantScope,onPublish:()=>void)=>{
    const slot='node-'+randomUUID(),actors=scopes.get(scope.organizationId)??new Map<string,TenantScope>()
    actors.set(slot,scope);scopes.set(scope.organizationId,actors)
    const notify=published.get(scope.organizationId)??new Set<() => void>()
    notify.add(onPublish);published.set(scope.organizationId,notify)
    const unsubscribe=pump.subscribe(scope.organizationId)
    ensureFallback()
    return ()=>{unsubscribe();notify.delete(onPublish);if(!notify.size)published.delete(scope.organizationId)
      actors.delete(slot);if(!actors.size)scopes.delete(scope.organizationId);stopFallback()}
  }
  return {
    routes,subscribe,
    /** The next page for an account, with the visibility its HTTP reads have. */
    read:(scope:TenantScope,after?:string)=>new PostgresHubEventStore(database,scope).page(after,100,pump.head(scope.organizationId)),
  }
}
export type HubEventFeed=ReturnType<typeof createHubEventFeed>
