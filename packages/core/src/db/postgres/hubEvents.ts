import {PostgresDatabase,type TenantScope} from './client.js'
import {ExecutionStoreError} from './executions.js'

/** Replay cursors are decimal strings: BIGINT must never be rounded through a JS number. */
export class PostgresHubEventStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope})}
  async page(after?:string,limit=100){
    if(after!==undefined&&(!/^(0|[1-9][0-9]{0,18})$/.test(after)||BigInt(after)>9223372036854775807n)||!Number.isInteger(limit)||limit<1||limit>100)
      throw new ExecutionStoreError(422,'通知游标无效。')
    return this.database.withScope(this.scope,async c=>{
      const published=(await c.query('SELECT * FROM public.synbeat_publish_hub_events(500)')).rows[0]
      const head=published.cursor_position as string
      if(after!==undefined&&BigInt(after)>BigInt(head))throw new ExecutionStoreError(409,'通知游标已失效，请重新同步。')
      // A fresh browser reconciles current resources and starts at the committed head.
      if(after===undefined)return {items:[],cursor:head,has_more:published.pending as boolean}
      // Bound the scan as well as the returned page: a member must not scan an
      // entire busy organization's invisible room history just to skip it.
      const end=BigInt(head)<BigInt(after)+500n?head:String(BigInt(after)+500n)
      const rows=(await c.query(`SELECT sequence,payload FROM public.hub_event_outbox WHERE sequence>$1 AND sequence<=$2 ORDER BY sequence LIMIT $3`,[after,end,limit+1])).rows
      const more=rows.length>limit,items=rows.slice(0,limit).map(row=>({cursor:row.sequence as string,event:row.payload as Record<string,unknown>}))
      return {items,cursor:more?items.at(-1)!.cursor:end,has_more:more||end!==head||published.pending as boolean}
    })
  }
}
