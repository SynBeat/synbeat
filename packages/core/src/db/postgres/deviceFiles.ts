import {randomUUID} from 'node:crypto'
import type {PoolClient} from 'pg'
import {validDeviceFilePath,type DeviceFileOperation,type DeviceFileRequest} from '@synbeat/types'
import {PostgresDatabase,type TenantScope} from './client.js'
import {DeviceStoreError,PostgresDeviceStore,type AuthenticatedDevice,type DeviceCredential} from './devices.js'

type Row=Record<string,any>
export interface DeviceFileAdmission {requestId:string;grantId:string;operation:DeviceFileOperation;path:string;inputDigest?:string}
export interface DeviceFileControl {
  id:string;state:'queued'|'claimed'|'completed'|'cancelled'|'unknown';expiresAt:number;requiresReview:boolean;
  inputDigest:string|null;resultDigest:string|null
}
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v)
const digest=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v)
const writing=(operation:string)=>operation==='upload'||operation==='edit'
const active=(state:string)=>state==='queued'||state==='claimed'
const missing=()=>new DeviceStoreError(404,'文件请求或目录授权不存在。')
const conflict=()=>new DeviceStoreError(409,'文件请求、设备或目录授权已变化，请核对结果后再操作。')
const invalid=()=>new DeviceStoreError(422,'文件请求参数无效。')
const view=(row:Row):DeviceFileControl=>({id:row.id,state:row.state,expiresAt:row.expires_at.getTime(),requiresReview:row.state==='unknown',inputDigest:row.input_digest,resultDigest:row.result_digest})

/** Durable control only: transport owns validated payloads, never a process-local callback. */
export class PostgresDeviceFileStore {
  private readonly scope:TenantScope
  private readonly devices:PostgresDeviceStore
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope});this.devices=new PostgresDeviceStore(database,this.scope)}
  private transaction<T>(work:(c:PoolClient)=>Promise<T>){return this.database.withScope(this.scope,async c=>{
    await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
    return work(c)
  })}
  private async grant(c:PoolClient,id:string){
    const reference=(await c.query('SELECT node_id FROM public.device_workspace_grants WHERE id=$1',[id])).rows[0]
    if(!reference)return undefined
    // Same lock order as device revocation, reconnect and workspace consent updates.
    await c.query('SELECT id FROM public.execution_devices WHERE id=$1 FOR UPDATE',[reference.node_id])
    return (await c.query(`SELECT g.*,u.public_id,
      g.enabled AND g.file_access AND g.node_epoch=n.epoch AND n.revoked_at IS NULL
      AND n.heartbeat_at>clock_timestamp()-interval '45 seconds' AND n.capabilities->>'deviceFiles'='1'
      AND n.membership_version=m.access_version AND n.user_token_version=u.token_version AS usable
      FROM public.device_workspace_grants g JOIN public.execution_devices n ON n.id=g.node_id
      JOIN public.memberships m ON m.organization_id=g.organization_id AND m.user_id=g.user_id
      JOIN public.users u ON u.id=g.user_id WHERE g.id=$1 FOR SHARE OF g`,[id])).rows[0]
  }
  private async row(c:PoolClient,id:string){
    if(!uuid(id))throw invalid()
    const row=(await c.query('SELECT * FROM public.device_file_requests WHERE id=$1',[id])).rows[0]
    if(!row)throw missing();return row
  }
  private async invalidate(c:PoolClient,row:Row){
    if(!active(row.state))return row
    return (await c.query(`UPDATE public.device_file_requests SET state=$2,ended_at=clock_timestamp() WHERE id=$1 RETURNING *`,
      [row.id,row.state==='claimed'&&writing(row.operation)?'unknown':'cancelled'])).rows[0]
  }
  private async checked(c:PoolClient,original:Row){
    const grant=await this.grant(c,original.workspace_grant_id)
    let row=(await c.query('SELECT *,expires_at>clock_timestamp() AS unexpired FROM public.device_file_requests WHERE id=$1 FOR UPDATE',[original.id])).rows[0]
    if(!row)throw missing()
    const usable=Boolean(grant?.usable&&grant.node_id===row.node_id&&grant.node_epoch===row.node_epoch&&grant.version===row.grant_version
      &&grant.grant_id===row.grant_token&&(!writing(row.operation)||!grant.read_only)&&row.unexpired)
    if(!usable)row=await this.invalidate(c,row)
    return {row,usable}
  }
  enqueue(input:DeviceFileAdmission,requiresPayload=false){
    input=structuredClone(input)
    if(!uuid(input.requestId)||!uuid(input.grantId)||!['directory','read','download','upload','edit'].includes(input.operation)
      ||!validDeviceFilePath(input.path)||input.operation!=='directory'&&!input.path
      ||(writing(input.operation)?!digest(input.inputDigest):input.inputDigest!==undefined))throw invalid()
    return this.transaction(async c=>{
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337968))',[this.scope.organizationId+':'+this.scope.userId])
      const previous=(await c.query('SELECT * FROM public.device_file_requests WHERE request_id=$1',[input.requestId])).rows[0]
      if(previous){
        if(previous.requires_payload!==requiresPayload||previous.workspace_grant_id!==input.grantId||previous.operation!==input.operation||previous.path!==input.path||previous.input_digest!==(input.inputDigest??null))throw conflict()
        return view((await this.checked(c,previous)).row)
      }
      const grant=await this.grant(c,input.grantId)
      if(!grant)throw missing()
      if(!grant.usable||writing(input.operation)&&grant.read_only)throw new DeviceStoreError(403,'目录未授权此文件操作，或电脑已离线。')
      const pending=(await c.query("SELECT count(*)::integer AS n FROM public.device_file_requests WHERE state IN ('queued','claimed') AND expires_at>clock_timestamp() ")).rows[0].n
      if(pending>=8)throw new DeviceStoreError(409,'文件请求较多，请稍后重试。')
      const row=(await c.query(`INSERT INTO public.device_file_requests(id,organization_id,user_id,request_id,node_id,node_epoch,workspace_grant_id,
        grant_version,grant_token,agent_id,workspace_ref,public_user_id,operation,path,input_digest,expires_at,requires_payload)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,clock_timestamp()+($16*interval '1 second'),$17) RETURNING *`,
        [randomUUID(),this.scope.organizationId,this.scope.userId,input.requestId,grant.node_id,grant.node_epoch,grant.id,grant.version,grant.grant_id,
          grant.agent_id,grant.workspace_ref,grant.public_id,input.operation,input.path,input.inputDigest??null,writing(input.operation)||input.operation==='download'?90:30,requiresPayload])).rows[0]
      return view(row)
    })
  }
  /** The node a request was queued for. Its caller wakes that node once the queue has committed. */
  nodeOf(id:string){
    if(!uuid(id))return Promise.resolve(undefined)
    return this.database.withScope(this.scope,async c=>(await c.query('SELECT node_id FROM public.device_file_requests WHERE id=$1',[id])).rows[0]?.node_id as string|undefined)
  }
  inspect(id:string){return this.transaction(async c=>{
    const checked=await this.checked(c,await this.row(c,id))
    return {...view(checked.row),accessible:checked.usable}
  })}
  cancel(id:string){return this.transaction(async c=>{
    const {row}=await this.checked(c,await this.row(c,id))
    return view(await this.invalidate(c,row))
  })}
  recoverExpired(limit=100){
    if(!Number.isInteger(limit)||limit<1||limit>200)throw invalid()
    return this.transaction(async c=>{
      const result=await c.query(`WITH expired AS (SELECT id FROM public.device_file_requests
        WHERE state IN ('queued','claimed') AND expires_at<=clock_timestamp() ORDER BY expires_at,id LIMIT $1 FOR UPDATE SKIP LOCKED)
        UPDATE public.device_file_requests r SET state=CASE WHEN r.state='claimed' AND r.operation IN ('upload','edit') THEN 'unknown' ELSE 'cancelled' END,
          ended_at=clock_timestamp() FROM expired e WHERE r.id=e.id`,[limit])
      return result.rowCount??0
    })
  }
  claim(credential:DeviceCredential,limit=2):Promise<DeviceFileRequest[]>{
    if(!Number.isInteger(limit)||limit<1||limit>4)throw invalid()
    return this.devices.withDevice(credential,(c,node)=>this.claimAuthenticated(c,node,limit))
  }
  /** The same claim for a device already authenticated on `c`, in this transaction. */
  async claimAuthenticated(c:PoolClient,node:AuthenticatedDevice,limit=2):Promise<DeviceFileRequest[]>{
    const inflight=(await c.query("SELECT count(*)::integer AS n FROM public.device_file_requests WHERE node_id=$1 AND node_epoch=$2 AND state='claimed' AND expires_at>clock_timestamp()",[node.id,node.epoch])).rows[0].n
    const capacity=Math.min(limit,Math.max(0,2-inflight))
    if(!capacity)return []
    const rows=(await c.query(`SELECT r.* FROM public.device_file_requests r WHERE node_id=$1 AND node_epoch=$2 AND state='queued'
      AND (NOT requires_payload OR input_digest IS NULL OR EXISTS(SELECT 1 FROM public.device_file_payloads p WHERE p.request_id=r.id AND p.side='input' AND p.ready))
      ORDER BY created_at,id LIMIT 8`,[node.id,node.epoch])).rows
    const result:DeviceFileRequest[]=[]
    for(const original of rows){
      const {row,usable}=await this.checked(c,original)
      if(!usable||row.state!=='queued'||result.length>=capacity)continue
      await c.query("UPDATE public.device_file_requests SET state='claimed',claimed_at=clock_timestamp() WHERE id=$1",[row.id])
      result.push({version:1,id:row.id,organizationId:row.organization_id,userId:row.public_user_id,nodeId:row.node_id,nodeEpoch:row.node_epoch,
        agentId:row.agent_id,grantId:row.workspace_grant_id,workspaceId:row.workspace_ref,operation:row.operation,path:row.path,expiresAt:row.expires_at.getTime()})
    }
    return result
  }
  async input(credential:DeviceCredential,id:string){
    const result=await this.devices.withDevice(credential,async(c,node)=>{
      const original=await this.row(c,id)
      if(original.node_id!==node.id||original.node_epoch!==node.epoch)throw missing()
      const {row,usable}=await this.checked(c,original)
      return usable&&row.state==='claimed'&&row.input_digest?row.input_digest as string:null
    })
    if(result===null)throw conflict();return result
  }
  async describe(credential:DeviceCredential,id:string){
    return this.payloadAccess(id,'result',credential,async(_c,row)=>({operation:row.operation as DeviceFileOperation,path:row.path as string}))
  }
  async report(credential:DeviceCredential,id:string,resultDigest:string){
    if(!digest(resultDigest))throw invalid()
    const result=await this.devices.withDevice(credential,async(c,node)=>{
      const original=await this.row(c,id)
      if(original.node_id!==node.id||original.node_epoch!==node.epoch)throw missing()
      const {row,usable}=await this.checked(c,original)
      if(!usable)return null
      if(row.state==='completed'){if(row.result_digest!==resultDigest)throw conflict();return view(row)}
      if(row.state!=='claimed')return null
      return view((await c.query("UPDATE public.device_file_requests SET state='completed',result_digest=$2,ended_at=clock_timestamp() WHERE id=$1 RETURNING *",[id,resultDigest])).rows[0])
    })
    if(result===null)throw conflict();return result
  }
  /** Payload IO happens outside transactions; callers must recheck after IO. */
  private payloadAccess<T>(id:string,side:'input'|'result',credential:DeviceCredential|undefined,work:(c:PoolClient,row:Row)=>Promise<T>){
    if(!['input','result'].includes(side))throw invalid()
    const check=async(c:PoolClient,node?:{id:string;epoch:string})=>{
      const original=await this.row(c,id)
      if(node&&(original.node_id!==node.id||original.node_epoch!==node.epoch))throw missing()
      const {row,usable}=await this.checked(c,original)
      if(!usable||!['queued','claimed','completed'].includes(row.state))return null
      return {value:await work(c,row)}
    }
    const operation=credential?this.devices.withDevice(credential,check):this.transaction(c=>check(c))
    return operation.then(result=>{if(!result)throw conflict();return result.value})
  }
  reservePayload(id:string,side:'input'|'result',sha256:string,size:number,credential?:DeviceCredential){
    if(!digest(sha256)||!Number.isInteger(size)||size<1||size>28*1024*1024||side==='result'&&!credential)throw invalid()
    return this.payloadAccess(id,side,credential,async(c,row)=>{
      if(side==='input'&&(row.input_digest!==sha256||row.state!=='queued')||side==='result'&&!['claimed','completed'].includes(row.state))throw conflict()
      const ref=`device-transfer/${id}/${side}/${sha256.slice(0,24)}.bin`
      await c.query(`INSERT INTO public.device_file_payloads(request_id,side,organization_id,user_id,sha256,size,ref,expires_at,sweep_after)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8::timestamptz+interval '5 minutes') ON CONFLICT(request_id,side) DO NOTHING`,
        [id,side,this.scope.organizationId,this.scope.userId,sha256,size,ref,row.expires_at])
      const stored=(await c.query('SELECT ref,sha256,size,ready FROM public.device_file_payloads WHERE request_id=$1 AND side=$2',[id,side])).rows[0]
      if(stored.sha256!==sha256||stored.size!==size)throw conflict()
      return {ref:stored.ref as string,ready:stored.ready as boolean}
    })
  }
  confirmPayload(id:string,side:'input'|'result',sha256:string,credential?:DeviceCredential){
    if(!digest(sha256)||side==='result'&&!credential)throw invalid()
    return this.payloadAccess(id,side,credential,async(c)=>{
      const result=await c.query('UPDATE public.device_file_payloads SET ready=true WHERE request_id=$1 AND side=$2 AND sha256=$3',[id,side,sha256])
      if(!result.rowCount)throw conflict()
      return {ok:true as const}
    })
  }
  readPayload(id:string,side:'input'|'result',credential?:DeviceCredential){
    if(side==='input'&&!credential)throw invalid()
    return this.payloadAccess(id,side,credential,async(c,row)=>{
      if(side==='input'&&row.state!=='claimed'||side==='result'&&row.state!=='completed')throw conflict()
      const payload=(await c.query('SELECT ref,sha256,size FROM public.device_file_payloads WHERE request_id=$1 AND side=$2 AND ready',[id,side])).rows[0]
      if(!payload||payload.sha256!==(side==='input'?row.input_digest:row.result_digest))throw conflict()
      return {ref:payload.ref as string,sha256:payload.sha256 as string,size:payload.size as number}
    })
  }
}
