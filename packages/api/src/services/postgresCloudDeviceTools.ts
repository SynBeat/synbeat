import {createHash} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {DeviceStoreError,ExecutionStoreError,PostgresDeviceStore,PostgresToolExecutionStore,ToolExecutionStoreError,
  type AuthenticatedDevice,type DeviceCredential,type PostgresDatabase,type PostgresRuntimePreparationSnapshot,type TenantScope} from '@synbeat/core/postgres'
import {parseRemoteToolCall,parseRemoteToolResult,type RemoteToolPoll,type RemoteToolDelivery} from '@synbeat/types'
import type {SandboxToolRun} from '../worker/sandboxProvider.js'
import {signalNodeWork} from './nodeWorkSignals.js'

type PoolClient=Parameters<Parameters<PostgresDatabase['withScope']>[1]>[0]
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const conflict=()=>new DeviceStoreError(409,'设备工具或任务授权已变化。')

export class PostgresCloudDeviceTools {
  constructor(private readonly database:PostgresDatabase,private readonly scope:TenantScope){}

  poll(credential:DeviceCredential,input:RemoteToolPoll):Promise<RemoteToolDelivery[]>{
    return this.database.transaction(this.scope,db=>new PostgresDeviceStore(db,this.scope).withDevice(credential,(c,node)=>this.pollAuthenticated(c,node,credential,input,db)))
  }
  /** The same read for a device already authenticated on `c`. `db` is the facade
   * bound to that transaction, so the tool store's own checks run on it. */
  async pollAuthenticated(c:PoolClient,node:AuthenticatedDevice,credential:DeviceCredential,input:RemoteToolPoll,db:PostgresDatabase=this.database):Promise<RemoteToolDelivery[]>{
    if(node.capabilities.remoteToolExecution!==1)throw conflict()
    await c.query('UPDATE public.execution_devices SET cloud_tool_heartbeat_at=clock_timestamp() WHERE id=$1',[node.id])
    const rows=(await c.query(`SELECT j.id,j.attempt,j.lease_expires_at,g.payload_digest,c.call,c.device_result
      FROM public.execution_jobs j JOIN public.execution_tool_grants g ON g.job_id=j.id AND g.attempt=j.attempt
      LEFT JOIN public.execution_tool_calls c ON c.job_id=j.id AND c.attempt=j.attempt AND c.state='dispatched'
      WHERE j.state='running' AND j.lease_expires_at>clock_timestamp()
        AND j.authorization_snapshot->>'deviceMode'='cloud_loop'
        AND j.authorization_snapshot->>'deviceNodeId'=$1 AND j.authorization_snapshot->>'deviceEpoch'=$2
        AND g.status='issued' AND g.expires_at>clock_timestamp() AND g.payload->'toolExecution'->>'deviceWorkspace'='true'
        AND NOT (j.id=ANY($3::text[])) AND NOT (j.agent_id=ANY($4::text[]))
        AND (j.id=ANY($5::text[]) OR c.call IS NOT NULL)
      ORDER BY (j.id=ANY($5::text[])) DESC,j.created_at,j.id LIMIT 1`,
    [credential.nodeId,credential.epoch,input.stopped??[],input.busyAgents,input.active])).rows
    const row=rows[0]
    if(!row)return []
    const toolStore=new PostgresToolExecutionStore(db,this.scope,credential)
    let live
    try{live=await toolStore.active({jobId:row.id,attempt:row.attempt,toolGrantDigest:row.payload_digest})}
    catch(error){if(error instanceof ToolExecutionStoreError||error instanceof DeviceStoreError||error instanceof ExecutionStoreError)return [];throw error}
    const {context,grant}=live
    const deadlineAt=Date.parse(grant.payload.expiresAt)
    return [{
      run:{version:1,scope:parseRemoteToolCall({version:1,id:'projection',scope:grant.payload.toolExecution!.scope,deadlineAt,
        operation:{operation:'read',path:'.'}}).scope,deadlineAt,readOnly:context.environment!.readOnly,
        projectMemory:grant.payload.toolExecution!.projectMemory},
      leaseUntil:Math.min(Date.now()+12000,row.lease_expires_at.getTime(),deadlineAt),
      stopped:false,...(row.call&&!row.device_result?{call:parseRemoteToolCall(row.call)}:{}),
    }]
  }

  async report(credential:DeviceCredential,id:string,input:unknown){
    let result:ReturnType<typeof parseRemoteToolResult>
    try{result=parseRemoteToolResult(input)}catch{throw new DeviceStoreError(422,'设备工具回执无效。')}
    if(result.id!==id)throw conflict()
    return this.database.transaction(this.scope,db=>new PostgresDeviceStore(db,this.scope).withDevice(credential,async c=>{
      const row=(await c.query(`SELECT c.job_id,c.attempt,c.grant_digest,c.device_result,c.state FROM public.execution_tool_calls c
        JOIN public.execution_jobs j ON j.id=c.job_id AND j.attempt=c.attempt
        WHERE c.id=$1 AND c.call_digest=$2 AND j.authorization_snapshot->>'deviceMode'='cloud_loop'
          AND j.authorization_snapshot->>'deviceNodeId'=$3 AND j.authorization_snapshot->>'deviceEpoch'=$4`,
      [id,result.digest,credential.nodeId,credential.epoch])).rows[0]
      if(!row)throw conflict()
      if(!row.device_result){
        if(row.state!=='done'){
          const store=new PostgresToolExecutionStore(db,this.scope,credential)
          await store.active({jobId:row.job_id,attempt:row.attempt,toolGrantDigest:row.grant_digest})
        }
        // A late report clears the desktop journal without changing the Hub's terminal outcome.
        const saved=await c.query(`UPDATE public.execution_tool_calls SET device_result=$4::jsonb
          WHERE job_id=$1 AND attempt=$2 AND id=$3 AND device_result IS NULL
            AND (state='done' OR state='dispatched' AND deadline_at>clock_timestamp()) RETURNING id`,[row.job_id,row.attempt,id,JSON.stringify(result)])
        if(!saved.rowCount)throw conflict()
      }else if(hash(parseRemoteToolResult(row.device_result))!==hash(result))throw conflict()
      return {id,digest:result.digest,result_digest:hash(result)}
    }))
  }
}

/** Uses the ordinary durable tool receipt. The Desktop only supplies the transport result. */
export function openPostgresCloudDeviceTools(database:PostgresDatabase,scope:TenantScope,snapshot:PostgresRuntimePreparationSnapshot):SandboxToolRun{
  const controller=new AbortController(),ref=snapshot.context
  return {close:async()=>controller.abort(),release:async()=>controller.abort(),async execute(call,signal){
    const active=signal?AbortSignal.any([signal,controller.signal]):controller.signal
    // The call is already committed as dispatched when this runs. Tell the node
    // now: one that is not yet serving this Run only learns of it from a poll.
    if(ref.device?.nodeId)signalNodeWork(ref.device.nodeId)
    while(Date.now()<call.deadlineAt){
      active.throwIfAborted()
      const row=await database.withScope(scope,async c=>(await c.query(`SELECT device_result FROM public.execution_tool_calls
        WHERE job_id=$1 AND attempt=$2 AND id=$3 AND state='dispatched'`,[ref.jobId,ref.attempt,call.id])).rows[0])
      if(!row)throw conflict()
      if(row.device_result)return parseRemoteToolResult(row.device_result)
      await delay(200,undefined,{signal:active})
    }
    throw conflict()
  }}
}
