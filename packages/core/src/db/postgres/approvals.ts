import type {PoolClient} from 'pg'
import {PostgresDatabase,TenantAccessError,type TenantScope} from './client.js'
import {ExecutionStoreError,PostgresExecutionStore,type ExecutionAuthorizationContext,type ExecutionLease} from './executions.js'
import {DeviceStoreError,type DeviceCredential} from './devices.js'
import {CatalogStoreError} from './catalog.js'
import {assertExecutionCatalogSkills} from './executionCatalog.js'

export class ApprovalStoreError extends Error {
  constructor(readonly statusCode:403|404|409|422,message:string) {super(message);this.name='ApprovalStoreError'}
}
export type ExecutionApprovalRef=ExecutionLease|{jobId:string;attempt:number;grantDigest:string}|{jobId:string;attempt:number;toolGrantDigest:string}
export type ApprovalStatus='pending'|'approved'|'rejected'|'cancelled'|'timed_out'
export type ApprovalTarget={agentId:string;sessionId:string}|{roomId:string}
/** Prepared by the trusted approval adapter using the shared action-digest protocol. */
export interface NewExecutionApproval {
  id:string;sessionId:string;actionDigest:string;toolName:string;toolInput:Record<string,unknown>;
  severity:'low'|'medium'|'high';summary:string;timeoutMs:number
}
type Row=Record<string,any>
const missing=()=>new ApprovalStoreError(404,'审批请求不存在或无权访问。')
const conflict=()=>new ApprovalStoreError(409,'审批请求已结束或失效，本次操作未生效。')
const invalid=()=>new ApprovalStoreError(422,'审批参数无效。')
function text(v:unknown,max:number,empty=false):string {
  if(typeof v!=='string'||v.includes('\0')||Buffer.byteLength(v)>max||(!empty&&!v.trim())) throw invalid();return v
}
const publicView=(r:Row)=>({id:r.id as string,job_id:r.job_id as string,attempt:r.attempt as number,agent_id:r.agent_id as string,agent_name:r.agent_name as string,
  session_id:r.session_id as string,action_digest:r.action_digest as string,tool_name:r.tool_name as string,tool_input:r.tool_input as Record<string,unknown>,
  severity:r.severity as 'low'|'medium'|'high',summary:r.summary as string,created_at:r.created_at.getTime() as number,timeout_ms:r.timeout_ms as number})
export type ExecutionApprovalView=ReturnType<typeof publicView>
function inactive(error:unknown) {
  return error instanceof TenantAccessError||error instanceof ExecutionStoreError&&[404,409].includes(error.statusCode)
    ||error instanceof DeviceStoreError&&[403,404,409].includes(error.statusCode)
    ||error instanceof ApprovalStoreError&&[404,409].includes(error.statusCode)
    ||error instanceof CatalogStoreError&&[404,409].includes(error.statusCode)
}
/** Durable human decisions. Only explicitly scoped MCP connections can be reused
 * within one attempt; tool calls still require their own decisions. */
export class PostgresApprovalStore {
  private readonly scope:TenantScope
  private readonly deviceCredential?:DeviceCredential
  constructor(private readonly database:PostgresDatabase,scope:TenantScope,deviceCredential?:DeviceCredential) {
    this.scope=Object.freeze({...scope});this.deviceCredential=deviceCredential?Object.freeze({...deviceCredential}):undefined
  }
  private execution(scope=this.scope) {return new PostgresExecutionStore(this.database,scope,this.deviceCredential)}
  private async catalog(c:PoolClient,context:ExecutionAuthorizationContext) {
    // Worker leases deliberately remain usable for cleanup/publication after a
    // capability is withdrawn. They must not keep a human approval alive.
    const grants=(await c.query(`SELECT payload FROM public.execution_grants WHERE job_id=$1 AND attempt=$2
      UNION ALL SELECT payload FROM public.execution_tool_grants WHERE job_id=$1 AND attempt=$2`,[context.jobId,context.attempt])).rows
    for(const {payload} of grants)await assertExecutionCatalogSkills(c,context,payload.skills,payload.mcps)
  }
  private async row(c:PoolClient,id:string,context:ExecutionAuthorizationContext) {
    const r=(await c.query('SELECT * FROM public.execution_approvals WHERE id=$1 AND job_id=$2 AND attempt=$3 FOR UPDATE',
      [id,context.jobId,context.attempt])).rows[0]
    if(!r) throw missing()
    if(r.agent_version!==context.agent.version) throw conflict()
    const timing=(await c.query(`SELECT a.expires_at>clock_timestamp() AS live,j.lease_expires_at>clock_timestamp() AND j.state='running' AND j.attempt=a.attempt AS job_live
      FROM public.execution_approvals a JOIN public.execution_jobs j ON j.id=a.job_id WHERE a.id=$1`,[id])).rows[0]
    if(!timing.job_live) throw conflict()
    r.live=timing.live
    return r
  }
  async create(ref:ExecutionApprovalRef,input:NewExecutionApproval,reuseNetworkOrigin?:string):Promise<ExecutionApprovalView> {
    text(input.id,200);text(input.sessionId,500);text(input.toolName,200);text(input.summary,4096,true)
    if(!/^[a-f0-9]{64}$/.test(input.actionDigest)||!['low','medium','high'].includes(input.severity)
      ||!Number.isInteger(input.timeoutMs)||input.timeoutMs<1||input.timeoutMs>1800000
      ||!input.toolInput||typeof input.toolInput!=='object'||Array.isArray(input.toolInput)) throw invalid()
    let json:string
    try {json=JSON.stringify(input.toolInput);if(Buffer.byteLength(json)>65536||/\\u0000/i.test(json)) throw invalid()} catch {throw invalid()}
    const value={...input,toolInput:JSON.parse(json)};ref={...ref}
    if(value.toolName==='network_connection'&&reuseNetworkOrigin===undefined
      &&(value.toolInput.connection_scope!==undefined||value.toolInput.origin!==undefined))throw invalid()
    return this.execution().withAuthorizedAttempt(ref,async(c,context)=> {
      await this.catalog(c,context)
      if(context.systemSessionId!==value.sessionId) throw conflict()
      if(!(await c.query("SELECT 1 FROM public.execution_jobs WHERE id=$1 AND state='running'",[context.jobId])).rowCount) throw conflict()
      if(reuseNetworkOrigin!==undefined){
        const table='toolGrantDigest' in ref?'execution_tool_grants':'execution_grants'
        const grant=(await c.query(`SELECT payload FROM public.${table} WHERE job_id=$1 AND attempt=$2 AND status='issued'
          AND expires_at>clock_timestamp()`,[context.jobId,context.attempt])).rows[0]?.payload
        if(value.toolName!=='network_connection'||value.toolInput.connection_scope!=='run'||value.toolInput.origin!==reuseNetworkOrigin
          ||!grant?.mcps?.some((m:{url:string})=>new URL(m.url).origin===reuseNetworkOrigin))throw invalid()
        // withAuthorizedAttempt holds the job lock: concurrent requests and
        // different gateway workers share one durable pending/approved decision.
        const reusable=(await c.query(`SELECT * FROM public.execution_approvals WHERE job_id=$1 AND attempt=$2 AND agent_version=$3
          AND tool_name='network_connection' AND tool_input->>'connection_scope'='run' AND tool_input->>'origin'=$4
          AND (status='approved' OR (status='pending' AND expires_at>clock_timestamp()))
          AND (decision_reason IS DISTINCT FROM 'owner_full_access_policy' OR $5::boolean) ORDER BY created_at,id LIMIT 1`,
          [context.jobId,context.attempt,context.agent.version,reuseNetworkOrigin,context.environment?.effectivePermissionMode==='full'])).rows[0]
        if(reusable)return publicView(reusable)
      }
      const existing=(await c.query(`SELECT *,action_digest=$2 AND tool_name=$3 AND tool_input=$4::jsonb AND severity=$5
        AND summary=$6 AND timeout_ms=$7 AND job_id=$8 AND attempt=$9 AND agent_version=$10 AS same FROM public.execution_approvals WHERE id=$1`,
      [value.id,value.actionDigest,value.toolName,json,value.severity,value.summary,value.timeoutMs,context.jobId,context.attempt,context.agent.version])).rows[0]
      if(existing) {if(!existing.same) throw conflict();return publicView(existing)}
      const count=(await c.query(`SELECT count(*)::int AS total,count(*) FILTER (WHERE status='pending' AND expires_at>clock_timestamp())::int AS pending
        FROM public.execution_approvals WHERE job_id=$1 AND attempt=$2`,[context.jobId,context.attempt])).rows[0]
      if(count.pending>=32||count.total>=1024) throw new ApprovalStoreError(409,'本次执行的审批数量已达上限。')
      const r=(await c.query(`WITH stamp AS (SELECT clock_timestamp() AS at)
        INSERT INTO public.execution_approvals(id,organization_id,user_id,job_id,attempt,workspace_id,agent_id,agent_name,agent_version,room_id,session_id,
          action_digest,tool_name,tool_input,severity,summary,timeout_ms,created_at,expires_at)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17::integer,at,at+($17::integer*interval '1 millisecond') FROM stamp RETURNING *`,
      [value.id,context.organizationId,context.userId,context.jobId,context.attempt,context.workspaceId,context.agent.id,context.agent.name,context.agent.version,
        context.roomId,value.sessionId,value.actionDigest,value.toolName,json,value.severity,value.summary,value.timeoutMs])).rows[0]
      return publicView(r)
    })
  }
  /** Every observation reauthorizes the attempt, including observations after a human approved. */
  async observe(ref:ExecutionApprovalRef,id:string,expire=false):Promise<ApprovalStatus> {
    text(id,200)
    try {return await this.execution().withAuthorizedAttempt(ref,async(c,context)=> {
      await this.catalog(c,context)
      if(!(await c.query("SELECT 1 FROM public.execution_jobs WHERE id=$1 AND state='running'",[context.jobId])).rowCount) throw conflict()
      const r=await this.row(c,id,context)
      if(r.status==='approved'&&r.decision_reason==='owner_full_access_policy'&&context.environment?.effectivePermissionMode!=='full'){
        await c.query("UPDATE public.execution_approvals SET status='cancelled',decision_reason='permission_policy_changed' WHERE id=$1",[id])
        return 'cancelled'
      }
      if(r.status==='approved'&&r.tool_name==='network_connection'&&r.tool_input.connection_scope==='run')return 'approved'
      if(r.status==='pending'&&(!r.live||expire)) {
        await c.query("UPDATE public.execution_approvals SET status='timed_out',decided_at=clock_timestamp() WHERE id=$1",[id]);return 'timed_out'
      }
      if(r.status==='pending'&&context.environment?.kind==='cloud-sandbox'&&context.environment.effectivePermissionMode==='full'
        &&['network_connection','mcp'].includes(r.tool_name)){
        await c.query(`UPDATE public.execution_approvals SET status='approved',decided_at=clock_timestamp(),
          decided_by=$2,decision_reason='owner_full_access_policy' WHERE id=$1`,[id,context.agentOwnerUserId])
        return 'approved'
      }
      return !r.live?'timed_out':r.status as ApprovalStatus
    })} catch(error) {
      if(!inactive(error))throw error
      // The original receipt authorizes cleanup even after revocation. Invalid
      // receipts still cannot touch this attempt or any successor attempt.
      if(!(error instanceof ApprovalStoreError)){
        try{await this.cancel(ref,undefined,'execution_authority_changed')}
        catch(cleanup){if(!inactive(cleanup))throw cleanup}
      }
      return 'cancelled'
    }
  }
  async pendingForAttempt(ref:ExecutionApprovalRef):Promise<ExecutionApprovalView[]> {
    try {return await this.execution().withAuthorizedAttempt(ref,async(c,context)=>{
      await this.catalog(c,context)
      return (await c.query(`SELECT * FROM public.execution_approvals WHERE job_id=$1 AND attempt=$2 AND status='pending'
        AND expires_at>clock_timestamp() AND agent_version=$3 AND EXISTS (SELECT 1 FROM public.execution_jobs j WHERE j.id=$1 AND j.state='running'
          AND j.lease_expires_at>clock_timestamp()) ORDER BY created_at,id`,[context.jobId,context.attempt,context.agent.version])).rows.map(publicView)
    })} catch(error) {if(inactive(error)) return [];throw error}
  }
  private async lookup(id:string,target?:ApprovalTarget) {
    text(id,200)
    return this.database.withScope(this.scope,async c=> {
      const r=(await c.query('SELECT id,job_id,attempt,user_id,agent_id,session_id,room_id FROM public.execution_approvals WHERE id=$1',[id])).rows[0]
      if(!r||target&&('roomId' in target?r.room_id!==target.roomId:r.room_id!==null||r.session_id!==target.sessionId||r.agent_id!==target.agentId)) throw missing()
      return r
    })
  }
  private authorized<T>(r:Row,work:(c:PoolClient,context:ExecutionAuthorizationContext)=>Promise<T>) {
    return this.execution({organizationId:this.scope.organizationId,userId:r.user_id}).withAuthorizedApproval(
      {jobId:r.job_id,attempt:r.attempt,approvalId:r.id,decider:this.scope.userId},async(c,context)=>{await this.catalog(c,context);return work(c,context)})
  }
  async decide(id:string,decision:'approved'|'rejected',reason?:string,target?:ApprovalTarget,expectedDigest?:string):Promise<void> {
    if(!['approved','rejected'].includes(decision)) throw invalid()
    if(reason!==undefined) text(reason,2048,true)
    const r=await this.lookup(id,target)
    try {await this.authorized(r,async(c,context)=> {
      const current=await this.row(c,id,context)
      if(expectedDigest!==undefined&&current.action_digest!==expectedDigest) throw conflict()
      if(current.status!=='pending'||!current.live) throw conflict()
      const result=await c.query(`UPDATE public.execution_approvals SET status=$2,decided_at=clock_timestamp(),decided_by=$3,decision_reason=$4
        WHERE id=$1 AND status='pending' AND expires_at>clock_timestamp() AND EXISTS (SELECT 1 FROM public.execution_jobs j
          WHERE j.id=job_id AND j.state='running' AND j.lease_expires_at>clock_timestamp()) RETURNING id`,[id,decision,this.scope.userId,reason??null])
      if(result.rowCount!==1) throw conflict()
    })} catch(error) {if(inactive(error)) throw conflict();throw error}
  }
  async pending(target:ApprovalTarget,options:{limit?:number;after?:string}={}) {
    const limit=options.limit??100
    if(!Number.isInteger(limit)||limit<1||limit>200) throw invalid()
    if(options.after) text(options.after,200)
    if('roomId' in target) text(target.roomId,200);else {text(target.agentId,200);text(target.sessionId,200)}
    const candidates=await this.database.withScope(this.scope,async c=> {
      const room='roomId' in target
      const parent=room?await c.query(`SELECT 1 FROM public.team_rooms r JOIN public.workspaces w ON w.id=r.workspace_id
        WHERE r.id=$1 AND w.status='active' AND public.synbeat_workspace_access(w.id,'write')`,[target.roomId])
        :await c.query('SELECT 1 FROM public.sessions WHERE id=$1 AND agent_id=$2',[target.sessionId,target.agentId])
      if(!parent.rowCount) throw missing()
      const where=room?'room_id=$1':'room_id IS NULL AND session_id=$1 AND agent_id=$2'
      const params:unknown[]=room?[target.roomId]:[target.sessionId,target.agentId]
      let cursor=''
      if(options.after) {params.push(options.after);cursor=`AND (created_at,id)>(SELECT created_at,id FROM public.execution_approvals WHERE id=$${params.length} AND ${where})`}
      params.push(limit+1)
      return (await c.query(`SELECT id,user_id,job_id,attempt FROM public.execution_approvals WHERE ${where} AND status='pending'
        AND expires_at>clock_timestamp() ${cursor} ORDER BY created_at,id LIMIT $${params.length}`,params)).rows
    })
    const items:ExecutionApprovalView[]=[]
    // Group each attempt into one locked authorization check, rather than polling
    // the same job once per pending tool. Never hold a transaction while waiting for a human.
    const groups=new Map<string,Row[]>()
    for(const r of candidates.slice(0,limit)) {const key=JSON.stringify([r.job_id,r.attempt]);groups.set(key,[...(groups.get(key)??[]),r])}
    for(const group of groups.values()) {
      try {items.push(...await this.authorized(group[0],async(c,context)=> {
        return (await c.query(`SELECT * FROM public.execution_approvals WHERE id=ANY($1::text[]) AND status='pending' AND expires_at>clock_timestamp()
          AND agent_version=$2 AND EXISTS (SELECT 1 FROM public.execution_jobs j WHERE j.id=job_id AND j.state='running'
            AND j.lease_expires_at>clock_timestamp()) ORDER BY created_at,id`,[group.map(r=>r.id),context.agent.version])).rows.map(publicView)
      }))} catch(error) {if(!inactive(error)) throw error}
    }
    items.sort((a,b)=>a.created_at-b.created_at||a.id.localeCompare(b.id))
    return {items,next_cursor:candidates.length>limit?candidates[limit-1].id as string:null}
  }
  /** Closing a stopped operation needs the original lease receipt, not a fresh
   * running-state authorization. It cannot cancel a successor attempt. */
  async cancel(ref:ExecutionApprovalRef,id?:string,reason?:string):Promise<void> {
    text(ref.jobId,200)
    if(!Number.isInteger(ref.attempt)||ref.attempt<1||ref.attempt>10)throw invalid()
    if('grantDigest' in ref||'toolGrantDigest' in ref){
      const grantDigest='grantDigest' in ref?ref.grantDigest:ref.toolGrantDigest
      const table='grantDigest' in ref?'execution_grants':'execution_tool_grants'
      if(!/^[a-f0-9]{64}$/.test(grantDigest))throw invalid()
      if(id)text(id,200);if(reason!==undefined)text(reason,2048,true)
      return this.database.withScope(this.scope,async c=>{
        // Cancellation may outlive authority, but must prove the exact original
        // capability and can never affect a successor execution attempt.
        const job=(await c.query('SELECT attempt FROM public.execution_jobs WHERE id=$1 FOR SHARE',[ref.jobId])).rows[0]
        if(!job||job.attempt!==ref.attempt||!(await c.query(`SELECT 1 FROM public.${table} WHERE job_id=$1 AND attempt=$2 AND (payload_digest=$3 OR previous_payload_digest=$3)`,[ref.jobId,ref.attempt,grantDigest])).rowCount)throw conflict()
        await c.query("UPDATE public.execution_approvals SET status='cancelled',decided_at=clock_timestamp(),decision_reason=$4 WHERE job_id=$1 AND attempt=$2 AND ($3::text IS NULL OR id=$3) AND status='pending'",[ref.jobId,ref.attempt,id??null,reason??null])
      })
    }
    if(!/^[a-f0-9]{64}$/.test(ref.token))throw invalid()
    if(id) text(id,200);if(reason!==undefined) text(reason,2048,true)
    if(!await this.database.cancelExecutionApprovals(this.scope.organizationId,ref.jobId,ref.attempt,ref.token,id??null,reason??null)) throw conflict()
  }
}
