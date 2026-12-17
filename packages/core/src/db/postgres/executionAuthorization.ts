import { isValidRunGrantRenewal, type SignedRunGrant } from '@synbeat/types'
import { PostgresDatabase,type TenantScope } from './client.js'
import { PostgresExecutionStore,ExecutionStoreError,configuredEnvironmentAllows,type ExecutionLease,type ExecutionAuthorizationContext } from './executions.js'
import { type PostgresModelService,type ModelProviderRecord,ModelStoreError } from './models.js'
import {assertExecutionCatalogSkills} from './executionCatalog.js'
import {assertOfficialModelAllowed} from './officialModels.js'
import type {DeviceCredential} from './devices.js'

const conflict=()=>new ExecutionStoreError(409,'执行授权或模型配置已变化。')
const unavailable=()=>new ModelStoreError(404,'智能体模型绑定不存在或不可用。')
const validId=(id:string)=>typeof id==='string'&&id.length>0&&id.length<=200&&!id.includes('\0')
export class PostgresAgentModelStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope,private readonly models:PostgresModelService) {this.scope=Object.freeze({...scope})}
  async get(agentId:string) {
    if(!validId(agentId)) throw unavailable()
    return this.database.withScope(this.scope,async c=> {
      if(!(await c.query('SELECT 1 FROM public.agents WHERE id=$1',[agentId])).rowCount) throw unavailable()
      const row=(await c.query('SELECT binding_id,version,provider_id,provider_organization_id,model FROM public.agent_model_bindings WHERE agent_id=$1',[agentId])).rows[0]
      return row??null
    })
  }
  async bind(agentId:string,expectedVersion:number,providerId:string,model:string) {
    if(!validId(agentId)||!validId(providerId)||!Number.isSafeInteger(expectedVersion)||expectedVersion<0||expectedVersion>=2147483647
      ||typeof model!=='string'||!model.trim()||Buffer.byteLength(model)>256||/[\u0000-\u001f\u007f]/.test(model)) throw new ModelStoreError(422,'模型绑定参数无效。')
    const provider=await this.models.forScope(this.scope).get(providerId)
    assertUsableModel(provider,model)
    return this.database.withScope(this.scope,async c=> {
      // The same Agent lock protects execution authorization against selection changes.
      if(!(await c.query('SELECT id FROM public.agents WHERE id=$1 FOR UPDATE',[agentId])).rowCount) throw unavailable()
      // Serialize initial beta-pool adoption with bindings without reversing Agent/job lock order.
      await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1937337958))',[provider.organizationId])
      await assertOfficialModelAllowed(c,provider.organizationId,providerId,model)
      const current=(await c.query('SELECT * FROM public.agent_model_bindings WHERE agent_id=$1',[agentId])).rows[0]
      if((current?.version??0)!==expectedVersion) throw conflict()
      const row=(await c.query(`INSERT INTO public.agent_model_bindings(organization_id,user_id,agent_id,provider_id,provider_organization_id,model)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(agent_id) DO UPDATE SET provider_id=EXCLUDED.provider_id,provider_organization_id=EXCLUDED.provider_organization_id,
          model=EXCLUDED.model,version=agent_model_bindings.version+1,updated_at=clock_timestamp()
        RETURNING binding_id,version,provider_id,provider_organization_id,model`,[this.scope.organizationId,this.scope.userId,agentId,providerId,provider.organizationId,model])).rows[0]
      await c.query('UPDATE public.agents SET llm_model=$2,version=version+1,updated_at=clock_timestamp() WHERE id=$1',[agentId,model])
      return row
    })
  }
  async remove(agentId:string,expectedVersion:number) {
    if(!validId(agentId)||!Number.isSafeInteger(expectedVersion)||expectedVersion<1) throw unavailable()
    await this.database.withScope(this.scope,async c=> {
      if(!(await c.query('SELECT id FROM public.agents WHERE id=$1 FOR UPDATE',[agentId])).rowCount) throw unavailable()
      if(!(await c.query('DELETE FROM public.agent_model_bindings WHERE agent_id=$1 AND version=$2',[agentId,expectedVersion])).rowCount) throw conflict()
      await c.query('UPDATE public.agents SET llm_model=NULL,version=version+1,updated_at=clock_timestamp() WHERE id=$1',[agentId])
    })
  }
}
export function assertUsableModel(provider:ModelProviderRecord,model:string) {
  if(!provider.enabled||!provider.baseUrl||!provider.models.includes(model)||(!provider.apiKeySet&&!['ollama','vllm','custom'].includes(provider.kind))) throw unavailable()
}
export interface ExecutionGrantRecord {
  grant:SignedRunGrant;agentOwnerUserId:number;agentVersion:number;bindingId:string;bindingVersion:number;
  providerId:string;providerOrganizationId:string;providerVersion:number;model:string;
}
const record=(r:Record<string,any>):ExecutionGrantRecord=>({grant:{payload:r.payload,payloadDigest:r.payload_digest,signature:r.signature},
  agentOwnerUserId:r.agent_owner_user_id,agentVersion:r.agent_version,bindingId:r.binding_id,bindingVersion:r.binding_version,
  providerId:r.provider_id,providerOrganizationId:r.provider_organization_id,providerVersion:r.provider_version,model:r.model})
export function matchesExecutionGrant(context:ExecutionAuthorizationContext,r:ExecutionGrantRecord) {
  return context.agentOwnerUserId===r.agentOwnerUserId&&context.agent.version===r.agentVersion&&context.binding?.id===r.bindingId
    &&context.binding.version===r.bindingVersion&&context.binding.providerId===r.providerId&&context.binding.providerOrganizationId===r.providerOrganizationId&&context.binding.model===r.model
}
/** Only trusted signing/gateway services use this store. No user-facing issuance or raw grant listing. */
export class PostgresExecutionGrantStore {
  private readonly executions:PostgresExecutionStore
  constructor(database:PostgresDatabase,scope:TenantScope,deviceCredential?:DeviceCredential) {this.executions=new PostgresExecutionStore(database,scope,deviceCredential)}
  async inspect(lease:ExecutionLease):Promise<ExecutionAuthorizationContext> {return this.executions.withAuthorizedAttempt(lease,async(_c,context)=>context)}
  async prepared(lease:ExecutionLease):Promise<ExecutionGrantRecord|null>{
    return this.executions.withAuthorizedAttempt(lease,async(c,context)=>{
      const row=(await c.query('SELECT *,status=\'issued\' AND expires_at>clock_timestamp() AS live FROM public.execution_grants WHERE job_id=$1 AND attempt=$2',[context.jobId,context.attempt])).rows[0]
      if(!row)return null
      const saved=record(row)
      if(!row.live||!matchesExecutionGrant(context,saved)||!configuredEnvironmentAllows(context,saved.grant.payload))throw conflict()
      return saved
    })
  }
  async issue(lease:ExecutionLease,context:ExecutionAuthorizationContext,provider:ModelProviderRecord,grant:SignedRunGrant):Promise<SignedRunGrant> {
    grant=structuredClone(grant);context=structuredClone(context);provider=structuredClone(provider)
    const binding=context.binding,p=grant.payload
    if(p.mcps?.length&&(!p.network.egress||p.network.mode!=='restricted'||!p.approvalPolicy||p.executionTarget))throw conflict()
    if(!binding||provider.id!==binding.providerId||provider.organizationId!==binding.providerOrganizationId
      ||p.organizationId!==context.organizationId||p.runId!==context.jobId||p.attempt!==context.attempt||p.agentId!==context.agent.id
      ||p.workspaceId!==context.workspaceId||p.systemSessionId!==context.systemSessionId||p.harness!==context.agent.harnessKind||!configuredEnvironmentAllows(context,p)) throw conflict()
    const expected:ExecutionGrantRecord={grant,agentOwnerUserId:context.agentOwnerUserId,agentVersion:context.agent.version,bindingId:binding.id,bindingVersion:binding.version,
      providerId:provider.id,providerOrganizationId:provider.organizationId,providerVersion:provider.version,model:binding.model}
    return this.executions.withAuthorizedAttempt(lease,async(c,current)=> {
      if(!matchesExecutionGrant(current,expected)) throw conflict()
      await assertExecutionCatalogSkills(c,current,p.skills,p.mcps)
      const previous=(await c.query('SELECT * FROM public.execution_grants WHERE job_id=$1 AND attempt=$2',[current.jobId,current.attempt])).rows[0]
      if(previous) {
        const active=(await c.query("SELECT status='issued' AND expires_at>clock_timestamp() AS live FROM public.execution_grants WHERE job_id=$1 AND attempt=$2",[current.jobId,current.attempt])).rows[0].live
        if(!active||previous.payload_digest!==grant.payloadDigest||previous.provider_version!==provider.version||!matchesExecutionGrant(current,record(previous))) throw conflict()
        return record(previous).grant
      }
      await c.query(`INSERT INTO public.execution_grants(organization_id,user_id,job_id,attempt,payload,payload_digest,signature,agent_owner_user_id,agent_version,
        binding_id,binding_version,provider_id,provider_organization_id,provider_version,model,issued_at,expires_at)
        VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [current.organizationId,current.userId,current.jobId,current.attempt,JSON.stringify(p),grant.payloadDigest,grant.signature,current.agentOwnerUserId,current.agent.version,
        binding.id,binding.version,provider.id,provider.organizationId,provider.version,binding.model,p.issuedAt,p.expiresAt])
      return grant
    })
  }
  /** Advance an active short-lived grant without changing any authorization boundary. */
  async renew(lease:ExecutionLease,context:ExecutionAuthorizationContext,provider:ModelProviderRecord,grant:SignedRunGrant):Promise<SignedRunGrant> {
    grant=structuredClone(grant);context=structuredClone(context);provider=structuredClone(provider)
    const binding=context.binding,p=grant.payload
    if(p.mcps?.length&&(!p.network.egress||p.network.mode!=='restricted'||!p.approvalPolicy||p.executionTarget))throw conflict()
    if(!binding||provider.id!==binding.providerId||provider.organizationId!==binding.providerOrganizationId
      ||p.organizationId!==context.organizationId||p.runId!==context.jobId||p.attempt!==context.attempt||p.agentId!==context.agent.id
      ||p.workspaceId!==context.workspaceId||p.systemSessionId!==context.systemSessionId||p.harness!==context.agent.harnessKind||!configuredEnvironmentAllows(context,p)) throw conflict()
    const expected:ExecutionGrantRecord={grant,agentOwnerUserId:context.agentOwnerUserId,agentVersion:context.agent.version,bindingId:binding.id,bindingVersion:binding.version,
      providerId:provider.id,providerOrganizationId:provider.organizationId,providerVersion:provider.version,model:binding.model}
    return this.executions.withAuthorizedAttempt(lease,async(c,current)=> {
      if(!matchesExecutionGrant(current,expected)) throw conflict()
      await assertExecutionCatalogSkills(c,current,p.skills,p.mcps)
      const job=(await c.query<{state:string;policy_deadline_at:Date|null}>('SELECT state,policy_deadline_at FROM public.execution_jobs WHERE id=$1',[current.jobId])).rows[0]
      if(!job||job.state!=='running'||job.policy_deadline_at&&Date.parse(p.expiresAt)>job.policy_deadline_at.getTime()) throw conflict()
      const previous=(await c.query("SELECT *,status='issued' AND expires_at>clock_timestamp() AS live FROM public.execution_grants WHERE job_id=$1 AND attempt=$2 FOR UPDATE",[current.jobId,current.attempt])).rows[0]
      if(!previous||!previous.live||previous.provider_version!==provider.version||!matchesExecutionGrant(current,record(previous))) throw conflict()
      if(!isValidRunGrantRenewal(previous.payload,p)) throw conflict()
      const updated=await c.query(`UPDATE public.execution_grants
        SET previous_payload_digest=payload_digest,previous_expires_at=expires_at,
            payload=$3::jsonb,payload_digest=$4,signature=$5,issued_at=$6,expires_at=$7
        WHERE job_id=$1 AND attempt=$2 AND status='issued' AND payload_digest=$8 AND expires_at>clock_timestamp()`,
      [current.jobId,current.attempt,JSON.stringify(p),grant.payloadDigest,grant.signature,p.issuedAt,p.expiresAt,previous.payload_digest])
      if(updated.rowCount!==1) throw conflict()
      await c.query("SELECT public.synbeat_renew_execution_environment($1,$2,'runtime',$3,$4,$5)",[current.jobId,current.attempt,previous.payload_digest,grant.payloadDigest,p.expiresAt])
      return grant
    })
  }
  async active(jobId:string,attempt:number,grantDigest:string):Promise<{context:ExecutionAuthorizationContext;record:ExecutionGrantRecord}> {
    return this.executions.withAuthorizedAttempt({jobId,attempt,grantDigest},async(c,context)=> {
      const r=record((await c.query('SELECT * FROM public.execution_grants WHERE job_id=$1 AND attempt=$2',[jobId,attempt])).rows[0])
      if(!matchesExecutionGrant(context,r)) throw conflict()
      return {context,record:r}
    })
  }
  async revoke(lease:ExecutionLease) {
    await this.executions.withAuthorizedAttempt(lease,async(c,context)=> {
      await c.query("UPDATE public.execution_grants SET status='revoked' WHERE job_id=$1 AND attempt=$2",[context.jobId,context.attempt])
    })
  }
}
