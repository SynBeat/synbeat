import type { RunGrantV1,SignedRunGrant } from '@synbeat/types'
import {PostgresExecutionCatalogStore} from '@synbeat/core/postgres'
import { decodeRunGrantCapability,signRunGrant,verifySignedRunGrant } from '@synbeat/security'
import { PostgresExecutionStore,ExecutionStoreError,PostgresExecutionGrantStore,PostgresModelUsageStore,assertUsableModel,safeFailureMessage,type DeviceCredential,type PostgresDatabase,type PostgresModelService,type ExecutionLease,type TenantScope,
  type ModelProviderRecord,type ExecutionAuthorizationContext } from '@synbeat/core/postgres'

export class ExecutionAuthorizationError extends Error {
  constructor(readonly statusCode:401|403=403) {super('执行授权已失效或模型不在本次授权范围内。');this.name='ExecutionAuthorizationError'}
}
export interface ModelDestination {provider:ModelProviderRecord;grant:SignedRunGrant;context:ExecutionAuthorizationContext}
/** Reuses the existing signed RunGrant protocol; the immutable record lives in PostgreSQL. */
export class PostgresExecutionAuthorizationService {
  constructor(private readonly database:PostgresDatabase,private readonly models:PostgresModelService,private readonly env:NodeJS.ProcessEnv=process.env) {}
  /** Device identity and attempt lease are required; this grants model access only. */
  async issueDeviceModel(scope:TenantScope,credential:DeviceCredential,lease:ExecutionLease){
    await new PostgresExecutionCatalogStore(this.database,scope,credential).prepareDevice(lease)
    const store=new PostgresExecutionGrantStore(this.database,scope,credential),context=await store.inspect(lease),binding=context.binding
    if(context.environment?.kind!=='device'||!context.device||!binding)throw new ExecutionStoreError(409,'设备任务或模型授权已变化。')
    const provider=await this.models.forScope({organizationId:context.organizationId,userId:context.agentOwnerUserId}).get(binding.providerId)
    assertUsableModel(provider,binding.model)
    const saved=await store.prepared(lease)
    const result=(grant:SignedRunGrant)=>({grant,providerId:provider.id,providerKind:provider.kind,model:binding.model})
    if(saved){
      if(saved.providerVersion!==provider.version)throw new ExecutionStoreError(409,'模型配置已变化。')
      return result(saved.grant)
    }
    const claimedAt=await new PostgresExecutionStore(this.database,scope,credential).withAuthorizedAttempt(lease,async(c,current)=>(await c.query('SELECT claimed_at FROM public.execution_attempts WHERE job_id=$1 AND attempt=$2',[current.jobId,current.attempt])).rows[0].claimed_at as Date)
    const issued=claimedAt.getTime(),expires=issued+1800000
    const payload:RunGrantV1={version:1,organizationId:context.organizationId,workspaceId:context.workspaceId,agentId:context.agent.id,systemSessionId:context.systemSessionId,
      runId:context.jobId,attempt:context.attempt,harness:context.agent.harnessKind,deviceModel:context.device,
      permissionMode:'read-only',workspace:{access:'read',mountPath:'/workspace'},skills:[],network:{mode:'model-only',allowedDomains:[]},
      secrets:[{alias:'model-provider:'+provider.id,allowedHosts:[new URL(provider.baseUrl).hostname]}],limits:{cpu:1,memoryMb:1024,diskMb:512,pids:256,timeoutSeconds:1800},
      policyDecisionId:'sql-device-model:'+context.environment.consentId,issuedAt:new Date(issued).toISOString(),expiresAt:new Date(expires).toISOString()}
    // Concurrent preparation signs identical JSON, and never extends the attempt deadline.
    if(issued<Date.now()-60000)throw new ExecutionStoreError(409,'设备准备超时，请重新发起任务。')
    return result(await this.issue(scope,lease,payload))
  }
  async issue(scope:TenantScope,lease:ExecutionLease,payload:RunGrantV1):Promise<SignedRunGrant> {
    // Persisted capabilities and their wire encoding must sign identical JSON.
    payload=JSON.parse(JSON.stringify(payload)) as RunGrantV1
    const store=new PostgresExecutionGrantStore(this.database,scope),context=await store.inspect(lease),binding=context.binding
    if(!binding) throw new ExecutionAuthorizationError()
    const provider=await this.models.forScope({organizationId:context.organizationId,userId:context.agentOwnerUserId}).get(binding.providerId)
    assertUsableModel(provider,binding.model)
    return this.issuePrepared(this.database,scope,lease,payload,context,provider)
  }
  /** Internal admission snapshot; store.issue still checks current authority and versions. */
  async issuePrepared(database:PostgresDatabase,scope:TenantScope,lease:ExecutionLease,payload:RunGrantV1,context:ExecutionAuthorizationContext,provider:ModelProviderRecord):Promise<SignedRunGrant> {
    payload=JSON.parse(JSON.stringify(payload)) as RunGrantV1
    if(!context.binding)throw new ExecutionAuthorizationError()
    assertUsableModel(provider,context.binding.model)
    const store=new PostgresExecutionGrantStore(database,scope)
    const issued=Date.parse(payload.issuedAt),expires=Date.parse(payload.expiresAt),now=Date.now(),host=new URL(provider.baseUrl).hostname
    if(!Number.isFinite(issued)||!Number.isFinite(expires)||issued>now||issued<now-60_000||expires<=now||expires-issued>30*60_000
      ||payload.toolExecution||payload.version!==1||payload.secrets.length!==1||payload.secrets[0].alias!=='model-provider:'+provider.id
      ||payload.secrets[0].allowedHosts.length!==1||payload.secrets[0].allowedHosts[0]!==host
      ||!Number.isInteger(payload.limits.timeoutSeconds)||payload.limits.timeoutSeconds<1||payload.limits.timeoutSeconds>1800
      ||expires-issued>payload.limits.timeoutSeconds*1000) throw new ExecutionAuthorizationError()
    const grant=signRunGrant(payload,this.env)
    return store.issue(lease,context,provider,grant)
  }
  /** Renew an active short-lived grant without expanding its scope or past policy_deadline_at. */
  async renewPrepared(database:PostgresDatabase,scope:TenantScope,lease:ExecutionLease,payload:RunGrantV1,context:ExecutionAuthorizationContext,provider:ModelProviderRecord):Promise<SignedRunGrant> {
    payload=JSON.parse(JSON.stringify(payload)) as RunGrantV1
    if(!context.binding)throw new ExecutionAuthorizationError()
    assertUsableModel(provider,context.binding.model)
    const store=new PostgresExecutionGrantStore(database,scope)
    const issued=Date.parse(payload.issuedAt),expires=Date.parse(payload.expiresAt),now=Date.now(),host=new URL(provider.baseUrl).hostname
    if(!Number.isFinite(issued)||!Number.isFinite(expires)||issued>now||issued<now-60_000||expires<=now||expires-issued>30*60_000
      ||payload.toolExecution||payload.version!==1||payload.secrets.length!==1||payload.secrets[0].alias!=='model-provider:'+provider.id
      ||payload.secrets[0].allowedHosts.length!==1||payload.secrets[0].allowedHosts[0]!==host
      ||!Number.isInteger(payload.limits.timeoutSeconds)||payload.limits.timeoutSeconds<1||payload.limits.timeoutSeconds>1800
      ||expires-issued>payload.limits.timeoutSeconds*1000) throw new ExecutionAuthorizationError()
    const grant=signRunGrant(payload,this.env)
    return store.renew(lease,context,provider,grant)
  }
  private decode(capability:string) {
    try {
      if(typeof capability!=='string'||capability.length>64*1024) throw new Error()
      const grant=decodeRunGrantCapability(capability)
      if(!verifySignedRunGrant(grant,this.env)||!grant.payload.runId||!grant.payload.organizationId
        ||!Number.isInteger(grant.payload.attempt)||grant.payload.attempt<1||grant.payload.attempt>10||grant.payload.toolExecution) throw new Error()
      return grant
    } catch {throw new ExecutionAuthorizationError(401)}
  }
  async checkActive(capability:string) {
    const grant=this.decode(capability),p=grant.payload
    const scope=await this.database.executionGrantScope({organizationId:p.organizationId,jobId:p.runId,attempt:p.attempt,digest:grant.payloadDigest})
    if(!scope) throw new ExecutionAuthorizationError()
    const store=new PostgresExecutionGrantStore(this.database,scope)
    try {return {grant,store,...await store.active(p.runId,p.attempt,grant.payloadDigest)}}
    catch {throw new ExecutionAuthorizationError()}
  }
  /** The destination policy runs before any credential is decrypted. Recheck after credential resolution. */
  async resolve(capability:string,providerId:string,model:string,authorizeDestination:(destination:ModelDestination)=>void) {
    return this.resolveCredential(capability,providerId,model,authorizeDestination,true)
  }
  private async resolveCredential(capability:string,providerId:string,model:string,authorizeDestination:(destination:ModelDestination)=>void,recheck:boolean) {
    const active=await this.checkActive(capability),{record,context,grant}=active
    if(record.providerId!==providerId||record.model!==model) throw new ExecutionAuthorizationError()
    const ownerScope={organizationId:context.organizationId,userId:context.agentOwnerUserId}
    const provider=await this.models.forScope(ownerScope).get(providerId)
    if(provider.version!==record.providerVersion||provider.organizationId!==record.providerOrganizationId) throw new ExecutionAuthorizationError()
    assertUsableModel(provider,model)
    authorizeDestination({provider,grant,context})
    const credential=await this.models.resolveForUse(ownerScope,providerId,model)
    if(credential.version!==record.providerVersion||credential.fundingOrganizationId!==record.providerOrganizationId) throw new ExecutionAuthorizationError()
    if(recheck) await active.store.active(context.jobId,context.attempt,grant.payloadDigest)
    // Credential is internal only; requester identity is distinct from credential owner/funder.
    return {credential,context,grant,provider}
  }
  /** Keep credential-role transactions outside the actor transaction. After
   * decryption, recheck authority, enforce policy and reserve usage atomically.
   * Only plain values leave the transaction; receipt closure uses the root DB. */
  async prepareRequest(capability:string,providerId:string,model:string,authorizeDestination:(destination:ModelDestination)=>void,
    checkRequest:(resolved:Awaited<ReturnType<PostgresExecutionAuthorizationService['resolve']>>,officialOutputTokens:number|null)=>void) {
    let resolved:Awaited<ReturnType<PostgresExecutionAuthorizationService['resolve']>>
    try{resolved=await this.resolveCredential(capability,providerId,model,authorizeDestination,false)}
    catch(error){throw error instanceof ExecutionAuthorizationError?error:new ExecutionAuthorizationError()}
    const {context}=resolved,scope={organizationId:context.organizationId,userId:context.userId}
    const receipt=await this.database.transaction(scope,async database=>{
      const service=new PostgresExecutionAuthorizationService(database,this.models,this.env)
      await service.checkActive(capability)
      checkRequest(resolved,await service.officialOutputLimit(resolved))
      const {receipt}=await service.beginUsage(resolved)
      await service.checkActive(capability)
      return receipt
    })
    return {resolved,usage:{receipt,store:new PostgresModelUsageStore(this.database,scope)}}
  }
  async beginUsage(authorized:{context:ExecutionAuthorizationContext;grant:SignedRunGrant;provider:ModelProviderRecord}) {
    const {context,grant,provider}=authorized
    const store=new PostgresModelUsageStore(this.database,{organizationId:context.organizationId,userId:context.userId})
    const receipt=await store.begin({jobId:context.jobId,attempt:context.attempt,grantDigest:grant.payloadDigest},provider.userId===null?'shared':'personal')
    return {store,receipt}
  }
  async officialOutputLimit(authorized:{context:ExecutionAuthorizationContext;provider:ModelProviderRecord;credential:{model:string}}) {
    const {context,provider,credential}=authorized
    return new PostgresModelUsageStore(this.database,{organizationId:context.organizationId,userId:context.userId}).officialOutputLimit(provider.organizationId,provider.id,credential.model)
  }
  /** Best-effort diagnostic ledger for model requests, tied to the exact execution attempt. */
  async recordModelRequest(
    ref:{capability:string}|{scope:TenantScope;jobId:string;attempt:number},
    outcome:{httpStatus:number;errorCode?:string|null;errorMessage?:string|null}
  ):Promise<void> {
    try {
      const status=Number.isInteger(outcome.httpStatus)&&outcome.httpStatus>=100&&outcome.httpStatus<=599?outcome.httpStatus:500
      const code=outcome.errorCode&&/^[a-z][a-z0-9_]{0,79}$/.test(outcome.errorCode)?outcome.errorCode:null
      const message=safeFailureMessage(outcome.errorMessage)?.slice(0,600)??null
      let scope:TenantScope,jobId:string,attempt:number
      if('capability' in ref){
        const grant=this.decode(ref.capability),p=grant.payload
        const resolvedScope=await this.database.executionGrantScope({organizationId:p.organizationId,jobId:p.runId,attempt:p.attempt,digest:grant.payloadDigest})
        if(!resolvedScope) return
        scope=resolvedScope;jobId=p.runId;attempt=p.attempt
      } else {
        scope=ref.scope;jobId=ref.jobId;attempt=ref.attempt
      }
      await this.database.withScope(scope,async c=>{
        await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337969))',[scope.organizationId+':'+jobId+':'+attempt])
        await c.query(`INSERT INTO public.execution_model_requests(organization_id,user_id,job_id,attempt,seq,http_status,error_code,error_message)
          SELECT $1,$2,$3,$4,next_seq,$5,$6,$7
          FROM (SELECT coalesce(max(seq),0)+1 AS next_seq FROM public.execution_model_requests
            WHERE organization_id=$1 AND user_id=$2 AND job_id=$3 AND attempt=$4) s
          WHERE s.next_seq<=10000 AND EXISTS(SELECT 1 FROM public.execution_jobs WHERE organization_id=$1 AND user_id=$2 AND id=$3)`,
          [scope.organizationId,scope.userId,jobId,attempt,status,code,message])
      })
    } catch { /* Recording a request outcome must never block or fail model execution. */ }
  }
}
