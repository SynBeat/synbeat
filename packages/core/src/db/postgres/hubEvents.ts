import {PostgresDatabase,type TenantScope} from './client.js'
import {ExecutionStoreError} from './executions.js'

export type HubEventHead={cursor:string;pending:boolean}

/** Replay cursors are decimal strings: BIGINT must never be rounded through a JS number. */
export class PostgresHubEventStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope})}
  /** Assigns commit sequences to the organization's pending rows and returns the
   * committed head. Any active member may drive publication; the clock row itself
   * is only visible through this function. */
  async publish():Promise<HubEventHead>{
    return this.database.withScope(this.scope,async c=>{
      const row=(await c.query<{cursor_position:string;pending:boolean}>('SELECT cursor_position,pending FROM public.synbeat_publish_hub_events(500)')).rows[0]
      return {cursor:row.cursor_position,pending:row.pending}
    })
  }
  /** `live` is the head most recently returned by the organization's publisher.
   * Without it this read publishes first, which is how cursor pollers stay current. */
  async page(after?:string,limit=100,live?:HubEventHead){
    if(after!==undefined&&(!/^(0|[1-9][0-9]{0,18})$/.test(after)||BigInt(after)>9223372036854775807n)||!Number.isInteger(limit)||limit<1||limit>100)
      throw new ExecutionStoreError(422,'通知游标无效。')
    return this.database.withScope(this.scope,async c=>{
      const head=live??await (async()=>{
        const row=(await c.query<{cursor_position:string;pending:boolean}>('SELECT cursor_position,pending FROM public.synbeat_publish_hub_events(500)')).rows[0]
        return {cursor:row.cursor_position,pending:row.pending}
      })()
      if(after!==undefined&&BigInt(after)>BigInt(head.cursor))throw new ExecutionStoreError(409,'通知游标已失效，请重新同步。')
      // A fresh browser reconciles current resources and starts at the committed head.
      if(after===undefined)return {items:[],cursor:head.cursor,has_more:head.pending}
      // Bound the scan as well as the returned page: a member must not scan an
      // entire busy organization's invisible room history just to skip it.
      const end=BigInt(head.cursor)<BigInt(after)+500n?head.cursor:String(BigInt(after)+500n)
      const rows=(await c.query(`SELECT sequence,payload FROM public.hub_event_outbox WHERE sequence>$1 AND sequence<=$2 ORDER BY sequence LIMIT $3`,[after,end,limit+1])).rows
      const more=rows.length>limit,items=rows.slice(0,limit).map(row=>({cursor:row.sequence as string,event:row.payload as Record<string,unknown>}))
      return {items,cursor:more?items.at(-1)!.cursor:end,has_more:more||end!==head.cursor||head.pending}
    })
  }
}
