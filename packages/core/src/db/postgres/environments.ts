import {createHash,randomBytes,randomUUID} from 'node:crypto'
import {PostgresDatabase,type TenantScope} from './client.js'
import {PostgresExecutionStore,type ExecutionAuthorizationContext} from './executions.js'
import type {PoolClient} from 'pg'

export interface EnvironmentReceipt {id:string;token:string}
export type EnvironmentAction='starting'|'observed'|'created'|'running'|'heartbeat'|'awaiting_approval'|'approval_finished'|'stopping'|'orphaned'|'destroyed'|'creation_rejected'
export interface EnvironmentRecovery extends EnvironmentReceipt {
  backend_ref:string|null;launch_attempted:boolean;creation_confirmed:boolean;previous_state:string;provider_kind:string
}
export interface EnvironmentReservation extends EnvironmentReceipt {
  jobId:string;attempt:number;providerKind:string;providerKey:string;expiresAt:string
}
export class EnvironmentStoreError extends Error {
  constructor(readonly statusCode:404|409|422,message:string) {super(message);this.name='EnvironmentStoreError'}
}
const invalid=()=>new EnvironmentStoreError(422,'执行环境参数无效。')
const conflict=()=>new EnvironmentStoreError(409,'执行环境或工作目录仍被占用，或授权已变化。')
const text=(v:unknown,max:number)=>{if(typeof v!=='string'||!v.trim()||v.includes('\0')||Buffer.byteLength(v)>max) throw invalid();return v}
export interface EnvironmentAuthorization {jobId:string;attempt:number;grantDigest:string;purpose?:'runtime'|'tools'}
/** One immutable execution binding is recorded BEFORE invoking a provider.
 * Host paths and provider handles are internal; no HTTP table access is exposed. */
export class PostgresEnvironmentStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope) {this.scope=Object.freeze({...scope})}
  private async authorized<T>(ref:EnvironmentAuthorization,work:(c:PoolClient,context:ExecutionAuthorizationContext,payload:Record<string,any>,expires:Date)=>Promise<T>) {
    const purpose=ref.purpose??'runtime';if(!['runtime','tools'].includes(purpose)) throw invalid()
    const tools=purpose==='tools',table=tools?'execution_tool_grants':'execution_grants'
    const authorization=tools?{jobId:ref.jobId,attempt:ref.attempt,toolGrantDigest:ref.grantDigest}:ref
    return new PostgresExecutionStore(this.database,this.scope).withAuthorizedAttempt(authorization,async(c,context)=> {
      const g=(await c.query(`SELECT payload,expires_at FROM public.${table} WHERE job_id=$1 AND attempt=$2 AND status='issued'
        AND ((payload_digest=$3 AND expires_at>clock_timestamp()) OR (previous_payload_digest=$3 AND previous_expires_at>clock_timestamp()))
        AND agent_version=$4 AND agent_owner_user_id=$5
        ${tools?'':'AND binding_id=$6 AND binding_version=$7'}`,
      [ref.jobId,ref.attempt,ref.grantDigest,context.agent.version,context.agentOwnerUserId,...(tools?[]:[context.binding?.id??null,context.binding?.version??null])])).rows[0]
      if(!g||Boolean(g.payload.toolExecution)!==tools) throw conflict()
      return work(c,context,g.payload,g.expires_at)
    })
  }
  async reserve(ref:EnvironmentAuthorization,input:{providerKind:string;providerKey:string;workerId:string;image:string;boundaryHash:string}):Promise<EnvironmentReservation> {
    ref={...ref};input={...input}
    text(input.providerKind,80);text(input.providerKey,200);text(input.workerId,200);text(input.image,512)
    if(!/@sha256:[a-f0-9]{64}$/.test(input.image)||!/^[a-f0-9]{64}$/.test(input.boundaryHash)) throw invalid()
    return this.authorized(ref,async(c,context,payload,expires)=> {
      const purpose=ref.purpose??'runtime'
      if((await c.query('SELECT 1 FROM public.execution_environment_bindings WHERE job_id=$1 AND attempt=$2 AND purpose=$3',[ref.jobId,ref.attempt,purpose])).rowCount) throw conflict()
      // Room shared mounts cooperate; private/canonical mounts and each
      // Agent's working directory remain exclusive for writers.
      const resources=payload.teamWorkspace
        ?[{key:'workspace:'+context.workspaceId,access:'shared-'+payload.teamWorkspace.access},{key:'working:'+context.workspaceId+':'+context.systemSessionId,access:'write'}]
        :[{key:'workspace:'+context.workspaceId,access:payload.workspace.access as string}]
      if(resources.some(r=>!['read','write','shared-read','shared-write'].includes(r.access))) throw invalid()
      for(const resource of resources.sort((a,b)=>a.key.localeCompare(b.key))) {
        await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337959))',[context.organizationId+':'+resource.key])
        if((await c.query('SELECT public.synbeat_workspace_fence_busy($1,$2) AS busy',[resource.key,resource.access])).rows[0].busy) throw conflict()
      }
      const id=randomUUID(),token=randomBytes(32).toString('hex'),hash=createHash('sha256').update(token).digest('hex')
      await c.query(`INSERT INTO public.execution_environments(id,organization_id,user_id,job_id,attempt,workspace_id,agent_id,session_id,room_id,purpose,
        provider_kind,provider_key,worker_id,owner_token_hash,creation_token_hash,expires_at,policy_digest,boundary_hash,image_digest)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$18,$10,$11,$12,$13,$13,$14,$15,$16,$17)`,
      [id,context.organizationId,context.userId,ref.jobId,ref.attempt,context.workspaceId,context.agent.id,context.systemSessionId,context.roomId,
        input.providerKind,input.providerKey,input.workerId,hash,expires,ref.grantDigest,input.boundaryHash,input.image,purpose])
      await c.query(`INSERT INTO public.execution_environment_bindings(organization_id,user_id,job_id,attempt,purpose,environment_id,policy_digest)
        VALUES ($1,$2,$3,$4,$7,$5,$6)`,[context.organizationId,context.userId,ref.jobId,ref.attempt,id,ref.grantDigest,purpose])
      for(const resource of resources) await c.query(`INSERT INTO public.execution_workspace_fences(organization_id,workspace_id,environment_id,resource_key,access)
        VALUES ($1,$2,$3,$4,$5)`,[context.organizationId,context.workspaceId,id,resource.key,resource.access])
      return {id,token,jobId:ref.jobId,attempt:ref.attempt,providerKind:input.providerKind,providerKey:input.providerKey,expiresAt:expires.toISOString()}
    })
  }
  async activate(ref:EnvironmentAuthorization,receipt:EnvironmentReceipt,action:'starting'|'running'|'heartbeat'|'awaiting_approval'|'approval_finished'):Promise<void> {
    ref={...ref};receipt={...receipt}
    const table=(ref.purpose??'runtime')==='tools'?'execution_tool_grants':'execution_grants'
    await this.authorized(ref,async c=> {
      const found=await c.query(`SELECT 1 FROM public.execution_environments e WHERE e.id=$1 AND e.job_id=$2 AND e.attempt=$3
        AND (e.policy_digest=$4 OR EXISTS(SELECT 1 FROM public.${table} g WHERE g.job_id=e.job_id AND g.attempt=e.attempt
          AND g.payload_digest=e.policy_digest AND g.previous_payload_digest=$4 AND g.previous_expires_at>clock_timestamp()))`,
        [receipt.id,ref.jobId,ref.attempt,ref.grantDigest])
      if(!found.rowCount||!(await c.query('SELECT public.synbeat_environment_transition($1,$2,$3,NULL,NULL) AS done',[receipt.id,receipt.token,action])).rows[0].done) throw conflict()
    })
  }
  async idle(ref:EnvironmentAuthorization,receipt:EnvironmentReceipt,expiresAt:string):Promise<string> {
    ref={...ref};receipt={...receipt}
    if(!Number.isFinite(Date.parse(expiresAt))) throw invalid()
    const table=(ref.purpose??'runtime')==='tools'?'execution_tool_grants':'execution_grants'
    return this.authorized(ref,async c=> {
      const found=await c.query(`SELECT 1 FROM public.execution_environments e WHERE e.id=$1 AND e.job_id=$2 AND e.attempt=$3
        AND (e.policy_digest=$4 OR EXISTS(SELECT 1 FROM public.${table} g WHERE g.job_id=e.job_id AND g.attempt=e.attempt
          AND g.payload_digest=e.policy_digest AND g.previous_payload_digest=$4 AND g.previous_expires_at>clock_timestamp()))`,
        [receipt.id,ref.jobId,ref.attempt,ref.grantDigest])
      if(!found.rowCount||!(await c.query('SELECT public.synbeat_idle_environment($1,$2,$3) AS done',[receipt.id,receipt.token,expiresAt])).rows[0].done) throw conflict()
      return (await c.query('SELECT expires_at FROM public.execution_environments WHERE id=$1',[receipt.id])).rows[0].expires_at.toISOString()
    })
  }
  async keepIdle(ref:EnvironmentAuthorization,receipt:EnvironmentReceipt):Promise<void> {
    ref={...ref};receipt={...receipt}
    const tools=ref.purpose==='tools',table=tools?'execution_tool_grants':'execution_grants'
    await new PostgresExecutionStore(this.database,this.scope).withAuthorizedTarget(ref.jobId,async(c,context)=> {
      const found=await c.query(`SELECT 1 FROM public.execution_environments e JOIN public.${table} g ON g.job_id=e.job_id AND g.attempt=e.attempt
        WHERE e.id=$1 AND e.job_id=$2 AND e.attempt=$3 AND e.policy_digest=$4 AND g.payload_digest=$4 AND g.status='revoked'
          AND g.agent_version=$5 AND g.agent_owner_user_id=$6 ${tools?'':'AND g.binding_id=$7 AND g.binding_version=$8'}`,
      [receipt.id,ref.jobId,ref.attempt,ref.grantDigest,context.agent.version,context.agentOwnerUserId,...(tools?[]:[context.binding?.id??null,context.binding?.version??null])])
      if(!found.rowCount||!(await c.query('SELECT public.synbeat_keep_idle_environment($1,$2) AS done',[receipt.id,receipt.token])).rows[0].done) throw conflict()
    })
  }
  async reuse(ref:EnvironmentAuthorization,receipt:EnvironmentReceipt,boundaryHash:string):Promise<{token:string;expiresAt:string;backendRef:string}> {
    ref={...ref};receipt={...receipt}
    if(!/^[a-f0-9]{64}$/.test(boundaryHash)) throw invalid()
    try {return await this.authorized(ref,async c=> {
      const result=(await c.query('SELECT * FROM public.synbeat_reuse_environment($1,$2,$3,$4,$5,$6)',
        [receipt.id,receipt.token,ref.jobId,ref.attempt,ref.grantDigest,boundaryHash])).rows[0]
      if(!result) throw new EnvironmentStoreError(409,'Sandbox environment is no longer reusable.')
      return {token:result.token,expiresAt:result.expires_at.toISOString(),backendRef:result.backend_ref}
    })} catch(error) {
      if((error as {code?:string;message?:string}).code==='P0001'&&(error as Error).message==='environment_workspace_busy') throw conflict()
      throw error
    }
  }
  /** Cleanup proof is supplied by a trusted provider adapter, never by clients or an Agent. */
  async transition(receipt:EnvironmentReceipt,action:'observed'|'created'|'stopping'|'orphaned'|'destroyed'|'creation_rejected',options:{backendRef?:string;reason?:string}={}):Promise<void> {
    if(!await this.database.transitionEnvironment(receipt.id,receipt.token,action,options.backendRef??null,options.reason??null)) throw conflict()
  }
}
