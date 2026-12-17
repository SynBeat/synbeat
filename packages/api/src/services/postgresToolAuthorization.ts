import {decodeRunGrantCapability,signRunGrant,verifySignedRunGrant} from '@synbeat/security'
import {PostgresToolExecutionStore,type PostgresDatabase,type TenantScope,type ExecutionLease,type DeviceCredential,type ExecutionAuthorizationContext} from '@synbeat/core/postgres'
import type {RunGrantV1} from '@synbeat/types'

export class ToolAuthorizationError extends Error {
  constructor(readonly statusCode:401|403=403) {super('工具执行授权已失效或与本次任务不符。');this.name='ToolAuthorizationError'}
}
/** Signing and lookup remain internal. A tools-only capability cannot obtain
 * model credentials, and a model capability cannot invoke this transport. */
export class PostgresToolAuthorizationService {
  constructor(private readonly database:PostgresDatabase,private readonly env:NodeJS.ProcessEnv=process.env) {}
  async issue(scope:TenantScope,lease:ExecutionLease,payload:RunGrantV1,credential?:DeviceCredential) {
    // Sign the exact JSON representation persisted and transported. Optional
    // undefined properties must not become signed nulls that disappear on IO.
    payload=JSON.parse(JSON.stringify(payload)) as RunGrantV1
    const store=new PostgresToolExecutionStore(this.database,scope,credential),context=await store.inspect(lease)
    return this.issuePrepared(this.database,scope,lease,payload,context,credential)
  }
  /** Internal admission snapshot; persistence rechecks the current attempt. */
  async issuePrepared(database:PostgresDatabase,scope:TenantScope,lease:ExecutionLease,payload:RunGrantV1,context:ExecutionAuthorizationContext,credential?:DeviceCredential) {
    payload=JSON.parse(JSON.stringify(payload)) as RunGrantV1
    const store=new PostgresToolExecutionStore(database,scope,credential)
    const issued=Date.parse(payload.issuedAt),expires=Date.parse(payload.expiresAt),now=Date.now()
    if(!payload.toolExecution||payload.harness!=='tools-only'||!Number.isFinite(issued)||!Number.isFinite(expires)
      ||issued>now||issued<now-60000||expires<=now||expires-issued>payload.limits.timeoutSeconds*1000
      ||payload.secrets.length) throw new ToolAuthorizationError()
    // The shared signer validates exact tools-only scope, mounts, network,
    // permission modes and maximum lifetime before signing.
    const grant=signRunGrant(payload,this.env)
    return store.issue(lease,context,grant)
  }
  /** Renew an active tools-only short-lived grant without expanding its scope. */
  async renewPrepared(database:PostgresDatabase,scope:TenantScope,lease:ExecutionLease,payload:RunGrantV1,context:ExecutionAuthorizationContext,credential?:DeviceCredential) {
    payload=JSON.parse(JSON.stringify(payload)) as RunGrantV1
    const store=new PostgresToolExecutionStore(database,scope,credential)
    const issued=Date.parse(payload.issuedAt),expires=Date.parse(payload.expiresAt),now=Date.now()
    if(!payload.toolExecution||payload.harness!=='tools-only'||!Number.isFinite(issued)||!Number.isFinite(expires)
      ||issued>now||issued<now-60000||expires<=now||expires-issued>payload.limits.timeoutSeconds*1000
      ||payload.secrets.length) throw new ToolAuthorizationError()
    const grant=signRunGrant(payload,this.env)
    return store.renew(lease,context,grant)
  }
  async checkActive(capability:string) {
    let grant
    try {
      if(typeof capability!=='string'||capability.length>65536) throw new Error()
      grant=decodeRunGrantCapability(capability)
      if(!verifySignedRunGrant(grant,this.env)||grant.payload.harness!=='tools-only'||!grant.payload.toolExecution
        ||!Number.isInteger(grant.payload.attempt)||grant.payload.attempt<1||grant.payload.attempt>10) throw new Error()
    } catch {throw new ToolAuthorizationError(401)}
    const p=grant.payload,scope=await this.database.toolGrantScope({organizationId:p.organizationId,jobId:p.runId,attempt:p.attempt,digest:grant.payloadDigest})
    if(!scope) throw new ToolAuthorizationError()
    const store=new PostgresToolExecutionStore(this.database,scope)
    try {return {store,...await store.active({jobId:p.runId,attempt:p.attempt,toolGrantDigest:grant.payloadDigest})}}
    catch {throw new ToolAuthorizationError()}
  }
}
