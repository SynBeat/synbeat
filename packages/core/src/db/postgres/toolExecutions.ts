import {createHash,randomBytes} from 'node:crypto'
import type {PoolClient} from 'pg'
import {isValidRunGrantRenewal,parseRemoteToolCall,parseRemoteToolResult,remoteToolCallJson,type RemoteToolCall,type RemoteToolResult,type SignedRunGrant} from '@synbeat/types'
import {PostgresDatabase,type TenantScope} from './client.js'
import {PostgresExecutionStore,configuredEnvironmentAllows,type ExecutionAuthorizationContext,type ExecutionLease} from './executions.js'
import type {DeviceCredential} from './devices.js'
import {assertExecutionCatalogSkills} from './executionCatalog.js'

export class ToolExecutionStoreError extends Error {
  constructor(readonly statusCode:409|422,message:string) {super(message);this.name='ToolExecutionStoreError'}
}
const conflict=()=>new ToolExecutionStoreError(409,'工具调用或授权已变化；不会重复派发。')
const invalid=()=>new ToolExecutionStoreError(422,'工具执行参数无效。')
const hash=(value:string)=>createHash('sha256').update(value).digest('hex')
export interface ToolExecutionRef {jobId:string;attempt:number;toolGrantDigest:string}
export interface ToolCallReceipt {jobId:string;attempt:number;id:string;token:string;digest:string}
export type ToolCallReservation={kind:'cached';result:RemoteToolResult}|{kind:'reserved';receipt:ToolCallReceipt;call:RemoteToolCall}
const signed=(row:Record<string,any>):SignedRunGrant=>({payload:row.payload,payloadDigest:row.payload_digest,signature:row.signature})
/** Internal service port. Agent input never supplies the tenant scope, worker
 * lease, signing authority or completion receipt. */
export class PostgresToolExecutionStore {
  private readonly scope:TenantScope
  private readonly jobs:PostgresExecutionStore
  constructor(private readonly database:PostgresDatabase,scope:TenantScope,deviceCredential?:DeviceCredential) {this.scope=Object.freeze({...scope});this.jobs=new PostgresExecutionStore(database,this.scope,deviceCredential)}
  async inspect(lease:ExecutionLease) {return this.jobs.withAuthorizedAttempt(lease,async(_c,context)=>context)}
  async prepared(lease:ExecutionLease):Promise<SignedRunGrant|null>{
    return this.jobs.withAuthorizedAttempt(lease,async(c,context)=>{
      const row=(await c.query("SELECT * FROM public.execution_tool_grants WHERE job_id=$1 AND attempt=$2 AND status='issued' AND expires_at>clock_timestamp()",[context.jobId,context.attempt])).rows[0]
      return row?signed(row):null
    })
  }
  async issue(lease:ExecutionLease,expected:ExecutionAuthorizationContext,grant:SignedRunGrant):Promise<SignedRunGrant> {
    expected=structuredClone(expected);grant=structuredClone(grant)
    const p=grant.payload,s=p.toolExecution?.scope
    if(!s||p.harness!=='tools-only'||p.organizationId!==expected.organizationId||p.runId!==expected.jobId||p.attempt!==expected.attempt
      ||p.agentId!==expected.agent.id||p.systemSessionId!==expected.systemSessionId||p.workspaceId!==expected.workspaceId
      ||s.runId!==p.runId||s.agentId!==p.agentId||s.sessionId!==p.systemSessionId||s.organizationId!==p.organizationId
      ||s.workspaceRef!==(p.toolExecution?.deviceWorkspace?expected.device?.workspaceRef:p.workspaceId)
      ||(expected.roomId?p.toolExecution?.room?.roomId!==expected.roomId||p.toolExecution?.room?.jobId!==expected.jobId:!!p.toolExecution?.room)
      ||!configuredEnvironmentAllows(expected,p)) throw conflict()
    return this.jobs.withAuthorizedAttempt(lease,async(c,context)=> {
      if(context.agent.version!==expected.agent.version||context.agentOwnerUserId!==expected.agentOwnerUserId) throw conflict()
      await assertExecutionCatalogSkills(c,context,p.skills,p.mcps)
      const actor=(await c.query('SELECT public_id FROM public.users WHERE id=$1',[context.userId])).rows[0]
      if(actor?.public_id!==s.userId) throw conflict()
      const previous=(await c.query('SELECT * FROM public.execution_tool_grants WHERE job_id=$1 AND attempt=$2',[context.jobId,context.attempt])).rows[0]
      if(previous) {
        if(previous.status!=='issued'||previous.payload_digest!==grant.payloadDigest||previous.agent_version!==context.agent.version
          ||!(await c.query('SELECT expires_at>clock_timestamp() AS live FROM public.execution_tool_grants WHERE job_id=$1 AND attempt=$2',[context.jobId,context.attempt])).rows[0].live) throw conflict()
        return signed(previous)
      }
      await c.query(`INSERT INTO public.execution_tool_grants(organization_id,user_id,job_id,attempt,payload,payload_digest,signature,agent_owner_user_id,agent_version,issued_at,expires_at)
        VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11)`,[context.organizationId,context.userId,context.jobId,context.attempt,
        JSON.stringify(p),grant.payloadDigest,grant.signature,context.agentOwnerUserId,context.agent.version,p.issuedAt,p.expiresAt])
      return grant
    })
  }
  /** Advance an active tools-only short-lived grant and its bound sandbox environment without widening scope. */
  async renew(lease:ExecutionLease,expected:ExecutionAuthorizationContext,grant:SignedRunGrant):Promise<SignedRunGrant> {
    expected=structuredClone(expected);grant=structuredClone(grant)
    const p=grant.payload,s=p.toolExecution?.scope
    if(!s||p.harness!=='tools-only'||p.organizationId!==expected.organizationId||p.runId!==expected.jobId||p.attempt!==expected.attempt
      ||p.agentId!==expected.agent.id||p.systemSessionId!==expected.systemSessionId||p.workspaceId!==expected.workspaceId
      ||s.runId!==p.runId||s.agentId!==p.agentId||s.sessionId!==p.systemSessionId||s.organizationId!==p.organizationId
      ||s.workspaceRef!==(p.toolExecution?.deviceWorkspace?expected.device?.workspaceRef:p.workspaceId)
      ||(expected.roomId?p.toolExecution?.room?.roomId!==expected.roomId||p.toolExecution?.room?.jobId!==expected.jobId:!!p.toolExecution?.room)
      ||!configuredEnvironmentAllows(expected,p)) throw conflict()
    return this.jobs.withAuthorizedAttempt(lease,async(c,context)=> {
      if(context.agent.version!==expected.agent.version||context.agentOwnerUserId!==expected.agentOwnerUserId) throw conflict()
      await assertExecutionCatalogSkills(c,context,p.skills,p.mcps)
      const job=(await c.query<{state:string;policy_deadline_at:Date|null}>('SELECT state,policy_deadline_at FROM public.execution_jobs WHERE id=$1',[context.jobId])).rows[0]
      if(!job||job.state!=='running'||job.policy_deadline_at&&Date.parse(p.expiresAt)>job.policy_deadline_at.getTime()) throw conflict()
      const actor=(await c.query('SELECT public_id FROM public.users WHERE id=$1',[context.userId])).rows[0]
      if(actor?.public_id!==s.userId) throw conflict()
      const previous=(await c.query("SELECT *,status='issued' AND expires_at>clock_timestamp() AS live FROM public.execution_tool_grants WHERE job_id=$1 AND attempt=$2 FOR UPDATE",[context.jobId,context.attempt])).rows[0]
      if(!previous||!previous.live||previous.agent_version!==context.agent.version||previous.agent_owner_user_id!==context.agentOwnerUserId) throw conflict()
      if(!isValidRunGrantRenewal(previous.payload,p)) throw conflict()
      const updated=await c.query(`UPDATE public.execution_tool_grants
        SET previous_payload_digest=payload_digest,previous_expires_at=expires_at,
            payload=$3::jsonb,payload_digest=$4,signature=$5,issued_at=$6,expires_at=$7
        WHERE job_id=$1 AND attempt=$2 AND status='issued' AND payload_digest=$8 AND expires_at>clock_timestamp()`,
      [context.jobId,context.attempt,JSON.stringify(p),grant.payloadDigest,grant.signature,p.issuedAt,p.expiresAt,previous.payload_digest])
      if(updated.rowCount!==1) throw conflict()
      await c.query("SELECT public.synbeat_renew_execution_environment($1,$2,'tools',$3,$4,$5)",[context.jobId,context.attempt,previous.payload_digest,grant.payloadDigest,p.expiresAt])
      return grant
    })
  }
  private async authorized<T>(ref:ToolExecutionRef,work:(c:PoolClient,context:ExecutionAuthorizationContext,grant:SignedRunGrant,previousExpiresAt:number|null)=>Promise<T>):Promise<T> {
    return this.jobs.withAuthorizedAttempt({...ref},async(c,context)=> {
      const row=(await c.query(`SELECT * FROM public.execution_tool_grants WHERE job_id=$1 AND attempt=$2 AND status='issued'
        AND ((payload_digest=$3 AND expires_at>clock_timestamp()) OR (previous_payload_digest=$3 AND previous_expires_at>clock_timestamp()))
        AND agent_version=$4 AND agent_owner_user_id=$5`,
      [ref.jobId,ref.attempt,ref.toolGrantDigest,context.agent.version,context.agentOwnerUserId])).rows[0]
      if(!row) throw conflict()
      const prevExp=row.previous_expires_at?new Date(row.previous_expires_at).getTime():null
      return work(c,context,signed(row),prevExp)
    })
  }
  async active(ref:ToolExecutionRef):Promise<{context:ExecutionAuthorizationContext;grant:SignedRunGrant}> {
    return this.authorized({...ref},async(_c,context,grant)=>({context,grant}))
  }
  async activeMcpServer(ref:ToolExecutionRef){
    return this.authorized(ref,async(c,_context,grant)=>{
      if(!grant.payload.toolExecution?.mcpOnly)throw conflict()
      const row=(await c.query("SELECT call FROM public.execution_tool_calls WHERE job_id=$1 AND attempt=$2 AND grant_digest=$3 AND state='dispatched' AND deadline_at>clock_timestamp()",[ref.jobId,ref.attempt,ref.toolGrantDigest])).rows[0]
      const operation=row?.call?.operation,server=grant.payload.mcps?.find(s=>s.id===operation?.serverId)
      if(operation?.operation!=='mcp'||!server)throw conflict()
      return server
    })
  }
  async reserve(ref:ToolExecutionRef,value:RemoteToolCall):Promise<ToolCallReservation> {
    ref={...ref};let call:RemoteToolCall,json:string
    try {call=parseRemoteToolCall(value);json=remoteToolCallJson(call)} catch {throw invalid()}
    const digest=hash(json)
    return this.authorized(ref,async(c,_context,grant,previousExpiresAt)=> {
      const scope=parseRemoteToolCall({...call,scope:grant.payload.toolExecution!.scope}).scope
      const validDeadline=call.deadlineAt===Date.parse(grant.payload.expiresAt)||(previousExpiresAt!==null&&call.deadlineAt===previousExpiresAt)
      if(JSON.stringify(scope)!==JSON.stringify(call.scope)||!validDeadline) throw conflict()
      const prior=(await c.query('SELECT call_digest,result FROM public.execution_tool_calls WHERE job_id=$1 AND attempt=$2 AND id=$3',[ref.jobId,ref.attempt,call.id])).rows[0]
      if(prior) {
        if(prior.call_digest!==digest||!prior.result) throw conflict()
        return {kind:'cached',result:parseRemoteToolResult(prior.result)}
      }
      const count=(await c.query('SELECT count(*)::int AS n,bool_or(state<>\'done\') AS pending FROM public.execution_tool_calls WHERE job_id=$1 AND attempt=$2',[ref.jobId,ref.attempt])).rows[0]
      if(count.pending||count.n>=4096) throw conflict()
      const token=randomBytes(32).toString('hex'),receipt={jobId:ref.jobId,attempt:ref.attempt,id:call.id,token,digest}
      await c.query(`INSERT INTO public.execution_tool_calls(organization_id,user_id,job_id,attempt,id,grant_digest,call_digest,call,receipt_hash,modifies,deadline_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11)`,[this.scope.organizationId,this.scope.userId,ref.jobId,ref.attempt,
        call.id,ref.toolGrantDigest,digest,json,hash(token),call.operation.operation!=='read',new Date(call.deadlineAt)])
      if(grant.payload.toolExecution?.mcpOnly&&call.operation.operation!=='mcp'||grant.payload.workspace.access==='read'&&call.operation.operation!=='read'||call.operation.operation==='command'&&call.operation.scope!=='workspace'
        ||call.operation.operation==='mcp'&&call.operation.action!=='servers'&&!grant.payload.mcps?.some(m=>call.operation.operation==='mcp'&&m.id===call.operation.serverId)
        ||call.operation.operation==='read'&&call.operation.purpose==='project_memory'&&!grant.payload.toolExecution?.projectMemory) {
        const denied:RemoteToolResult={version:1,id:call.id,digest,status:'denied',error:'本次授权不允许此工具操作，尚未开始执行。'}
        const answer=(await c.query('SELECT public.synbeat_finish_tool_call($1,$2,$3,$4,$5::jsonb,NULL) AS result',[ref.jobId,ref.attempt,call.id,token,JSON.stringify(denied)])).rows[0].result
        if(!answer) throw conflict();return {kind:'cached',result:parseRemoteToolResult(answer)}
      }
      return {kind:'reserved',receipt,call}
    })
  }
  async dispatch(ref:ToolExecutionRef,receipt:ToolCallReceipt):Promise<void> {
    ref={...ref};receipt={...receipt}
    if(ref.jobId!==receipt.jobId||ref.attempt!==receipt.attempt) throw conflict()
    await this.authorized(ref,async c=> {
      await c.query('SELECT 1 FROM public.execution_tool_calls WHERE job_id=$1 AND attempt=$2 AND id=$3 FOR UPDATE',[ref.jobId,ref.attempt,receipt.id])
      const changed=await c.query(`UPDATE public.execution_tool_calls SET state='dispatched',dispatched_at=clock_timestamp()
        WHERE job_id=$1 AND attempt=$2 AND id=$3 AND call_digest=$4 AND receipt_hash=$5 AND grant_digest=$6 AND state='queued' AND deadline_at>clock_timestamp()
          AND EXISTS(SELECT 1 FROM public.execution_jobs WHERE id=$1 AND attempt=$2 AND state='running' AND lease_expires_at>clock_timestamp())
          AND EXISTS(SELECT 1 FROM public.execution_tool_grants WHERE job_id=$1 AND attempt=$2 AND status='issued' AND expires_at>clock_timestamp())`,
      [ref.jobId,ref.attempt,receipt.id,receipt.digest,hash(receipt.token),ref.toolGrantDigest])
      if(changed.rowCount!==1) throw conflict()
    })
  }
  async finish(receipt:ToolCallReceipt,value:RemoteToolResult):Promise<RemoteToolResult> {
    receipt={...receipt};let result:RemoteToolResult
    try {result=parseRemoteToolResult(value)} catch {throw invalid()}
    if(result.id!==receipt.id||result.digest!==receipt.digest) throw conflict()
    const answer=await this.database.finishToolCall(receipt.jobId,receipt.attempt,receipt.id,receipt.token,result,null)
    if(!answer) throw conflict();return parseRemoteToolResult(answer)
  }
  async interrupt(receipt:ToolCallReceipt,reason='工具调用已中断，不会自动重放；请检查可能已经发生的修改。'):Promise<RemoteToolResult> {
    receipt={...receipt}
    if(typeof reason!=='string'||!reason.trim()||reason.includes('\0')||Buffer.byteLength(reason)>8192) throw invalid()
    const answer=await this.database.finishToolCall(receipt.jobId,receipt.attempt,receipt.id,receipt.token,null,reason)
    if(!answer) throw conflict();return parseRemoteToolResult(answer)
  }
  async revoke(lease:ExecutionLease):Promise<void> {
    if(!await this.database.revokeExecutionTools(this.scope.organizationId,lease.jobId,lease.attempt,lease.token)) throw conflict()
  }
}
