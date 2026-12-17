import type {PostgresExecutionMaintenance} from '@synbeat/core/postgres'
import {deliverOutboxEvent} from './eventOutboxService.js'

/** Each outgoing request uses the stable delivery id; SQL leases are kept private. */
export function postgresExternalDelivery(
  configuredUrl:string|undefined,maintenance:PostgresExecutionMaintenance,fetcher:typeof fetch=fetch,
){
  if(!configuredUrl?.trim())return undefined
  const url=new URL(configuredUrl.trim())
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.hash)
    throw new Error('HUB_EVENT_OUTBOX_URL must be an HTTP(S) endpoint without URL credentials.')
  return async(signal:AbortSignal)=>{
    if(signal.aborted)return
    const events=await maintenance.claimExternalEvents(20)
    const results=await Promise.allSettled(events.map(async({lease_token,...event})=>{
      if(signal.aborted)return
      let success=false
      try{
        await deliverOutboxEvent({...event,actor_workstation:''},url.href,fetcher,15_000,signal)
        success=true
      }catch{
        if(signal.aborted)return // Recovery keeps the same idempotency key if delivery is uncertain.
      }
      await maintenance.finishExternalEvent(event.id,lease_token,success)
    }))
    if(results.some(result=>result.status==='rejected'))throw new Error('External event receipts could not be persisted.')
  }
}
