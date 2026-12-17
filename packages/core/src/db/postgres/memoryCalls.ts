import type {PoolClient} from 'pg'
import type {AgentMemoryReceipt} from '@synbeat/types'
import type {TenantScope} from './client.js'

export class MemoryStoreError extends Error {
  constructor(readonly statusCode:403|404|409|422,message:string){super(message);this.name='MemoryStoreError'}
}
export type MemoryGrantRef={jobId:string;attempt:number;grantDigest:string}
export const memoryConflict=()=>new MemoryStoreError(409,'记忆、提案或执行授权已变化，请重新读取后重试。')
export const memoryText=(value:unknown,max:number):value is string=>typeof value==='string'&&!value.includes('\0')&&Buffer.byteLength(value)<=max

/** One receipt namespace for both scopes prevents replaying a call as a different side effect. */
export async function memoryCall(c:PoolClient,ref:MemoryGrantRef,callId:string,digest:string) {
  const grant=(await c.query(`SELECT g.payload FROM public.execution_jobs j JOIN public.execution_grants g ON g.job_id=j.id AND g.attempt=j.attempt
    WHERE j.id=$1 AND j.attempt=$2 AND j.state='running' AND j.lease_expires_at>clock_timestamp() AND g.status='issued'
      AND ((g.payload_digest=$3 AND g.expires_at>clock_timestamp()) OR (g.previous_payload_digest=$3 AND g.previous_expires_at>clock_timestamp()))`,[ref.jobId,ref.attempt,ref.grantDigest])).rows[0]
  if(!grant)throw memoryConflict()
  const previous=(await c.query('SELECT digest,receipt FROM public.memory_calls WHERE job_id=$1 AND attempt=$2 AND call_id=$3',[ref.jobId,ref.attempt,callId])).rows[0]
  if(previous&&previous.digest!==digest)throw memoryConflict()
  return {payload:grant.payload,previous:previous?.receipt as AgentMemoryReceipt|undefined}
}
export async function saveMemoryCall(c:PoolClient,scope:TenantScope,ref:MemoryGrantRef,callId:string,digest:string,receipt:AgentMemoryReceipt) {
  await c.query('INSERT INTO public.memory_calls(organization_id,user_id,job_id,attempt,call_id,digest,receipt) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)',
    [scope.organizationId,scope.userId,ref.jobId,ref.attempt,callId,digest,JSON.stringify(receipt)])
}
