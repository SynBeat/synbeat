import {followupPreference as retryPreference} from './followupPreference.js'
import {roomScheduleRetries} from './roomScheduleRetry.js'
import {isHubExecutionHarness} from '@synbeat/types'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { assertPostgresRuntimeRole, PostgresDatabase, type TenantScope } from './client.js'
import { postgresBusinessTables } from './tables.js'
import { persistCompletedTurn,prepareCompletedTurn,type CompletedTurnInput } from './conversations.js'
import type {EnvironmentRecovery,EnvironmentReceipt,EnvironmentAction} from './environments.js'
import type {RunGrantV1,RelayDispatchInput,RelayDispatchResult} from '@synbeat/types'
import {executionSnapshot} from './executionSnapshot.js'
import {assertExecutionCatalogSkills} from './executionCatalog.js'
import {followupPreference} from './followupPreference.js'
import {normalizedWorkflowFiles,type WorkflowFileReceipt} from './workflowFiles.js'
import {workflowJobInputs} from './workflowInputs.js'
import {DeviceStoreError,PostgresDeviceStore,type DeviceCredential} from './devices.js'
import {CatalogStoreError} from './catalog.js'

async function executionPolicy(c:PoolClient,workspace:string,agent:string,claim=false){
  return (await c.query<{reason:string|null;seconds:number|null}>(
    'SELECT * FROM public.synbeat_check_execution_policy($1,$2,$3)',[workspace,agent,claim])).rows[0]
}

export class ExecutionStoreError extends Error {
  constructor(readonly statusCode:404|409|422,message:string) {super(message);this.name='ExecutionStoreError'}
}
export const executionFailureMessage=(code:string|null,message?:string|null):string=>{
  const detail=typeof message==='string'?message.replace(/\s+/g,' ').trim().slice(0,400):''
  if(detail)return detail
  if(code==='mcp_network_required')return '使用 MCP 需要在执行环境开启联网。'
  if(code==='execution_policy_denied')return '组织或工作空间运行策略拒绝了此任务。'
  if(code==='invalid_context_summary')return '未能生成有效的上下文摘要。'
  if(code==='mention_superseded')return '已合并至后续的 @ 提醒统一处理。'
  return code?'执行未完成（'+code+'）。':''
}
/** A run may fail before any model reply. This text is shown to the requester and
 * stored beside the failure code; it must never carry prompts or credentials. */
export const safeFailureMessage=(value:unknown):string|undefined=>{
  const raw=typeof value==='string'?value:value instanceof Error?value.message:''
  const text=raw.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|Bearer\s+\S+|\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{16,}|AKIA[A-Z0-9]{16})\b|(?:api[_ -]?key|password|passwd|secret|token)\s*[:=]\s*\S+/gi,'[已隐藏]')
    .replace(/[\u0000-\u001f\u007f]/g,'').replace(/\s+/g,' ').trim()
  return text?text.slice(0,400):undefined
}
export interface ModelRequestActivity {attempts:number;ok:number;retrying?:boolean;lastStatus?:number;lastError?:string}
export type ExecutionTarget={sessionId:string}|{roomId:string;agentId:string;delegationId?:string}
export type ExecutionState='queued'|'leased'|'running'|'retry_wait'|'cancel_requested'|'completed'|'failed'|'cancelled'|'interrupted'
export interface EnqueueExecution {requestId:string;target:ExecutionTarget;prompt:string;maxAttempts?:number;privateCloud?:{agentId:string;consentId:string};roomCloud?:{consentId:string};privateDevice?:{agentId:string;consentId:string;mode?:'cloud_loop'|'device_loop'};purpose?:'compact';retryOf?:string}
export interface ExecutionLease {jobId:string;attempt:number;token:string}
export type ExecutionAuthorizationRef=ExecutionLease|{jobId:string;attempt:number;grantDigest:string}|{jobId:string;attempt:number;toolGrantDigest:string}
export interface ExecutionAuthorizationContext {
  organizationId:string;userId:number;agentOwnerUserId:number;jobId:string;attempt:number;workspaceId:string;systemSessionId:string;roomId:string|null;
  agent:{id:string;version:number;name:string;harnessKind:string;harnessConfig:Record<string,unknown>;workspaceId:string};
  binding:{id:string;version:number;providerId:string;providerOrganizationId:string;model:string}|null;
  environment:{kind:'cloud-sandbox'|'device';version:number;consentId:string;readOnly:boolean;projectMemory:boolean;permissionMode:'request'|'auto'|'full';networkEnabled:boolean;effectivePermissionMode?:'request'|'auto'|'full'}|null;
  device?:{nodeId:string;epoch:string;grantId:string;grantVersion:number;grantToken:string;workspaceRef:string;mode:'cloud_loop'|'device_loop'};
  workInputDigest?:string;
  workInputNodeId?:string;
  workInputDelegationId?:string;
  workingCopy?:boolean;
}
export interface ExecutionOutput {
  state:'completed'|'failed'|'cancelled';messages:CompletedTurnInput['messages'];roomText?:string;replyToMessageId?:string;failureCode?:string
  /** Safe, user-facing explanation published with a failed or cancelled run. */
  failureMessage?:string;modelRequests?:ModelRequestActivity
  /** Server-created immutable receipts. Never accepted from a worker/client HTTP body. */
  files?:WorkflowFileReceipt[]
}
/** Persisted consent constrains even internal grant issuers. Identity, model
 * destination and signature checks are performed by their respective stores. */
export function configuredEnvironmentAllows(context:ExecutionAuthorizationContext,payload:RunGrantV1) {
  if(context.workInputDigest?payload.workInputs?.sha256!==context.workInputDigest||payload.workInputs.mountPath!=='/inputs'||payload.workInputs.workflowNodeId!==context.workInputNodeId||payload.workInputs.delegationId!==context.workInputDelegationId:Boolean(payload.workInputs))return false
  const e=context.environment
  if(e?.kind==='device'){
    const d=context.device,p=payload.deviceModel
    if(d?.mode==='cloud_loop'){
      const t=payload.toolExecution,access=e.readOnly?'read':'write'
      if(p||context.roomId||payload.executionTarget||payload.teamWorkspace||payload.workInputs||payload.relay
        ||payload.workDelegationId||payload.taskId||payload.skills.length||payload.mcps?.length||payload.network.egress||payload.network.allowedDomains.length
        ||payload.workspace.access!==access||payload.workspace.mountPath!=='/workspace'||payload.permissionMode!==(e.readOnly?'read-only':'workspace-write'))return false
      return t?Boolean(t.deviceWorkspace&&!t.mcpOnly&&!t.room&&t.scope.nodeId===d.nodeId&&t.scope.nodeEpoch===d.epoch&&t.scope.workspaceRef===d.workspaceRef
        &&t.scope.consentId==='workspace-grant:'+d.grantId+':cloud'&&Boolean(t.projectMemory)===e.projectMemory&&payload.network.mode==='offline'
        &&payload.harness==='tools-only'&&!payload.approvalPolicy&&!payload.secrets.length)
        :payload.network.mode==='model-only'&&payload.approvalPolicy?.mode===e.permissionMode
    }
    if(payload.toolExecution?.mcpOnly){
      const t=payload.toolExecution,s=t.scope
      return Boolean(d&&d.mode==='device_loop'&&!e.readOnly&&s.nodeId===d.nodeId&&s.nodeEpoch===d.epoch&&s.consentId===e.consentId
        &&!payload.deviceModel&&!payload.executionTarget&&!payload.teamWorkspace&&!payload.workInputs&&!payload.relay&&!payload.workDelegationId&&!payload.taskId
        &&payload.harness==='tools-only'&&!t.room&&!t.projectMemory&&payload.mcps?.length
        &&payload.permissionMode==='workspace-write'&&payload.workspace.access==='write'&&payload.workspace.mountPath==='/workspace'
        &&payload.network.mode==='restricted'&&payload.network.egress&&payload.approvalPolicy?.mode==='request'&&!payload.secrets.length)
    }
    return Boolean(d&&p&&Object.keys(d).every(k=>d[k as keyof typeof d]===p[k as keyof typeof p])
      &&!payload.toolExecution&&!payload.executionTarget&&!payload.approvalPolicy&&!payload.teamWorkspace&&!payload.workInputs&&!payload.relay
      &&!payload.workDelegationId&&!payload.taskId&&!payload.skills.length&&!payload.mcps?.length
      &&payload.permissionMode==='read-only'&&payload.workspace.access==='read'&&payload.workspace.mountPath==='/workspace'
      &&payload.network.mode==='model-only'&&!payload.network.egress&&!payload.network.allowedDomains.length)
  }
  if(payload.deviceModel||payload.toolExecution?.mcpOnly||payload.toolExecution?.deviceWorkspace)return false
  if(!e) return true
  if((context.roomId?payload.teamWorkspace?.access!==(e.readOnly||context.workingCopy?'read':'write')||payload.teamWorkspace.mountPath!=='/team':Boolean(payload.teamWorkspace))
    ||payload.workspace.access!==(e.readOnly?'read':'write')||payload.permissionMode!==(e.readOnly?'read-only':'workspace-write')) return false
  if(payload.toolExecution) return payload.toolExecution.scope.consentId===(context.roomId?context.jobId:e.consentId)
    &&Boolean(payload.toolExecution.projectMemory)===e.projectMemory&&Boolean(payload.network.egress)===e.networkEnabled
    &&(e.networkEnabled?payload.approvalPolicy?.mode===e.permissionMode:payload.approvalPolicy===undefined)
  return payload.approvalPolicy?.mode===e.permissionMode
    &&(e.networkEnabled||(!payload.network.egress&&payload.network.mode!=='restricted'&&payload.network.allowedDomains.length===0))
}
export interface ExecutionView {
  id:string;session_id:string|null;room_id:string|null;agent_id:string;workspace_id:string;state:ExecutionState;
  attempt:number;max_attempts:number;version:number;failure_code:string|null;failure_message?:string|null;created_at:string;updated_at:string;ended_at:string|null
  published_run_id?:string;published_room_message_id?:string
  lease_expires_at?:string;policy_deadline_at?:string;purpose?:'compact'
}
type Row=Record<string,any>
type Authorization={agentId:string;agentOwner:number;workspaceId:string;key:string;epoch:number;snapshot:Record<string,string|number>}
const missing=()=>new ExecutionStoreError(404,'执行任务或授权目标不存在。')
const conflict=()=>new ExecutionStoreError(409,'任务状态或执行租约已变化。')
const invalid=()=>new ExecutionStoreError(422,'执行任务参数无效。')
const digest=(v:string)=>createHash('sha256').update(v).digest('hex')
const terminal=(s:string)=>['completed','failed','cancelled','interrupted'].includes(s)
const view=(r:Row):ExecutionView=>({id:r.id,session_id:r.session_id,room_id:r.room_id,agent_id:r.agent_id,workspace_id:r.workspace_id,
  state:r.state,attempt:r.attempt,max_attempts:r.max_attempts,version:r.version,failure_code:r.failure_code,
  ...(r.failure_message?{failure_message:r.failure_message}:{}),
  created_at:r.created_at.toISOString(),updated_at:r.updated_at.toISOString(),ended_at:r.ended_at?.toISOString()??null,
  ...(r.lease_expires_at?{lease_expires_at:r.lease_expires_at.toISOString()}:{}),
  ...(r.policy_deadline_at?{policy_deadline_at:r.policy_deadline_at.toISOString()}:{}),...(r.purpose==='compact'?{purpose:'compact' as const}:{}),
  ...(r.published_run_id?{published_run_id:r.published_run_id}:{}),...(r.published_room_message_id?{published_room_message_id:r.published_room_message_id}:{})})
function text(v:unknown,max:number):string {if(typeof v!=='string'||!v.trim()||v.includes('\0')||Buffer.byteLength(v)>max) throw invalid();return v}
function integer(v:number,min:number,max:number) {if(!Number.isInteger(v)||v<min||v>max) throw invalid();return v}
function targetOf(r:Row):ExecutionTarget {return r.session_id?{sessionId:r.session_id}:{roomId:r.room_id,agentId:r.agent_id,...(r.work_delegation_id?{delegationId:r.work_delegation_id}:{})}}
function target(input:ExecutionTarget):ExecutionTarget {
  if(!input||typeof input!=='object') throw invalid()
  if('sessionId' in input && Object.keys(input).length===1) return {sessionId:text(input.sessionId,200)}
  if('roomId' in input && 'agentId' in input && Object.keys(input).every(k=>['roomId','agentId','delegationId'].includes(k))) return {roomId:text(input.roomId,200),agentId:text(input.agentId,200),...(input.delegationId?{delegationId:text(input.delegationId,200)}:{})}
  throw invalid()
}
function lease(input:ExecutionLease) {text(input.jobId,200);integer(input.attempt,1,10);if(!/^[a-f0-9]{64}$/.test(input.token)) throw invalid()}

/** Internal dispatch port. The scope comes from authentication or a trusted dispatcher,
 * never from a worker HTTP body. No runtime submission or model credential access. */
export class PostgresExecutionStore {
  private readonly scope:TenantScope
  private readonly deviceCredential?:DeviceCredential
  constructor(private readonly database:PostgresDatabase,scope:TenantScope,deviceCredential?:DeviceCredential) {
    this.scope=Object.freeze({...scope});this.deviceCredential=deviceCredential?Object.freeze({...deviceCredential}):undefined
  }
  private async execute<T>(work:(c:PoolClient)=>Promise<T>):Promise<T> {
    try {return await this.database.withScope(this.scope,async c=>{
      if(this.deviceCredential){
        await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
        await new PostgresDeviceStore(this.database,this.scope).authenticate(c,this.deviceCredential)
      }
      return work(c)
    })}
    catch(error) {if(['23503','23505'].includes((error as {code?:string}).code??'')) throw conflict();throw error}
  }
  private async row(c:PoolClient,id:string,lock=false) {
    const r=(await c.query(`SELECT * FROM public.execution_jobs WHERE id=$1 AND organization_id=$2 AND user_id=$3${lock?' FOR UPDATE':''}`,
      [id,this.scope.organizationId,this.scope.userId])).rows[0]
    if(!r||this.deviceCredential&&(r.authorization_snapshot.deviceNodeId!==this.deviceCredential.nodeId||r.authorization_snapshot.deviceEpoch!==this.deviceCredential.epoch)) throw missing();return r
  }
  private async authorize(c:PoolClient,t:ExecutionTarget,publishing=false,jobId?:string,ignoreWorkspaceBusy=false,deviceAdmission:boolean|'schedule'=false):Promise<Authorization|null> {
    const org=this.scope.organizationId,actor=this.scope.userId
    let parent:Row|undefined,owner=actor
    if('sessionId' in t) parent=(await c.query('SELECT * FROM public.sessions WHERE id=$1',[t.sessionId])).rows[0]
    else {
      parent=(await c.query(`SELECT r.*,a.owner_user_id FROM public.team_rooms r JOIN public.team_room_agents a
        ON a.organization_id=r.organization_id AND a.room_id=r.id WHERE r.id=$1 AND a.agent_id=$2 AND a.status='active'`,[t.roomId,t.agentId])).rows[0]
      owner=parent?.owner_user_id
    }
    if(!parent) return null
    // Match collaboration lock order. Locks are retained until the job transition commits.
    const delegation='sessionId' in t?(await c.query('SELECT workspace_id,source_user_id FROM public.work_assistant_delegations WHERE session_id=$1',[t.sessionId])).rows[0]:'delegationId' in t?(await c.query('SELECT workspace_id,source_user_id FROM public.work_assistant_delegations WHERE id=$1 AND target_team_id=$2',[t.delegationId,t.roomId])).rows[0]:null
    if('delegationId' in t&&!delegation)return null
    await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[actor,owner,...(delegation?[delegation.source_user_id]:[])]])
    let device:Row|undefined,deviceSettings:Row|undefined
    if('sessionId' in t){
      deviceSettings=(await c.query('SELECT * FROM public.session_execution_settings WHERE session_id=$1',[t.sessionId])).rows[0]
      const deviceJob=jobId&&(await c.query("SELECT 1 FROM public.execution_jobs WHERE id=$1 AND authorization_snapshot ? 'deviceNodeId'",[jobId])).rowCount
      if(deviceSettings?.device_grant_id){
        if(!deviceAdmission&&!deviceJob)return null
        const initial=(await c.query('SELECT node_id FROM public.device_workspace_grants WHERE id=$1',[deviceSettings.device_grant_id])).rows[0]
        if(!initial)return null
        const node=(await c.query(`SELECT n.*,n.cloud_tool_heartbeat_at>clock_timestamp()-interval '15 seconds' AS cloud_tools_online FROM public.execution_devices n JOIN public.memberships m ON m.organization_id=n.organization_id AND m.user_id=n.user_id
          JOIN public.users u ON u.id=n.user_id WHERE n.id=$1 AND n.revoked_at IS NULL AND n.membership_version=m.access_version AND n.user_token_version=u.token_version FOR UPDATE OF n`,[initial.node_id])).rows[0]
        device=(await c.query("SELECT * FROM public.device_workspace_grants WHERE id=$1 AND agent_id=$2 AND enabled AND workspace_ref NOT LIKE 'native-project:%' FOR SHARE",[deviceSettings.device_grant_id,parent.agent_id])).rows[0]
        if(!node||!device||device.node_epoch!==node.epoch||deviceSettings.device_node_epoch!==node.epoch||device.version!==deviceSettings.device_grant_version||device.grant_id!==deviceSettings.device_grant_token
          ||deviceSettings.device_mode==='cloud_loop'&&(node.capabilities.remoteToolExecution!==1||!node.cloud_tools_online))return null
      }else if(deviceAdmission===true||deviceJob)return null
    }
    // Runtime-source changes take the same source lock. A revoked native source
    // remains selected until the owner explicitly switches it; never bill a fallback.
    const sourceAgent='sessionId' in t?parent.agent_id:t.agentId
    await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1937337964))',[org+':'+sourceAgent])
    if((await c.query('SELECT public.synbeat_agent_uses_native($1) AS native',[sourceAgent])).rows[0].native)return null
    if(delegation){
      await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1937337955))',[org+':'+delegation.workspace_id])
      if(!(await c.query('sessionId' in t?'SELECT public.synbeat_delegation_session_active($1) AS active':'SELECT public.synbeat_team_delegation_active($1,$2) AS active','sessionId' in t?[t.sessionId]:[t.delegationId,t.roomId])).rows[0].active)return null
    }
    const memberships=(await c.query(`SELECT m.user_id,m.access_version FROM public.memberships m JOIN public.users u ON u.id=m.user_id
      WHERE m.organization_id=$1 AND m.user_id=ANY($2::integer[]) AND m.status='active' AND u.status='active'`,[org,[actor,owner]])).rows
    const actorMembership=memberships.find(m=>m.user_id===actor),ownerMembership=memberships.find(m=>m.user_id===owner)
    if(!actorMembership||!ownerMembership) return null
    if(jobId){
      const cancelledWorkflow=(await c.query(`SELECT 1 FROM public.workflow_nodes n JOIN public.workflow_runs w ON w.id=n.workflow_id
        WHERE w.state='cancelled' AND (n.job_id=$1 OR n.job_id=(SELECT root_job_id FROM public.room_relay_calls WHERE child_job_id=$1))`,[jobId])).rowCount
      if(cancelledWorkflow)return null
      const followup=(await c.query(`SELECT s.*,j.state FROM public.execution_schedule_runs r JOIN public.execution_schedules s ON s.id=r.schedule_id
        JOIN public.execution_jobs j ON j.id=$1 WHERE s.kind='followup' AND
        (r.job_id=$1 OR r.job_id=(SELECT root_job_id FROM public.room_relay_calls WHERE child_job_id=$1))`,[jobId])).rows[0]
      if(followup&&!['running','cancel_requested','completed','failed','cancelled','interrupted'].includes(followup.state)){
        const p=await followupPreference(c,followup.agent_id,followup.agent_owner_user_id,actor)
        const now=(await c.query('SELECT clock_timestamp() AS now')).rows[0].now as Date
        if(followup.cancelled_at||followup.ends_at<=now||!p?.enabled||p.version!==followup.followups_version)return null
      }
    }
    if('sessionId' in t) {
      const agent=(await c.query('SELECT id FROM public.agents WHERE id=$1 FOR SHARE',[parent.agent_id])).rows[0]
      const session=(await c.query(`SELECT * FROM public.sessions WHERE id=$1 FOR ${publishing?'UPDATE':'SHARE'}`,[t.sessionId])).rows[0]
      if(!agent||!session||session.closed_at||session.agent_id!==agent.id) return null
      const workspace=(await c.query("SELECT id FROM public.workspaces WHERE id=$1 AND visibility='personal' AND status='active' FOR SHARE",[session.workspace_id])).rows[0]
      if(!workspace) return null
      const settings=(await c.query('SELECT * FROM public.session_execution_settings WHERE session_id=$1',[session.id])).rows[0]
      if(settings&&(!settings.enabled||settings.workspace_id!==workspace.id)) return null
      if(Boolean(settings?.device_grant_id)!==Boolean(device)||device&&settings?.version!==deviceSettings?.version)return null
      if(device){
        const key='device:'+device.node_id+':'+device.workspace_ref
        if(jobId){
          const attempt=(await c.query("SELECT a.claimed_at+interval '30 minutes'>clock_timestamp() AS live FROM public.execution_jobs j JOIN public.execution_attempts a ON a.job_id=j.id AND a.attempt=j.attempt WHERE j.id=$1",[jobId])).rows[0]
          if(attempt&&!attempt.live)return null
        }
        if(!jobId&&deviceAdmission!=='schedule'&&(await c.query('SELECT public.synbeat_execution_busy($1) AS busy,public.synbeat_agent_source_busy($2) AS agent_busy',[key,agent.id])).rows.some(r=>r.busy||r.agent_busy))return null
        return {agentId:agent.id,agentOwner:actor,workspaceId:workspace.id,key,epoch:actorMembership.access_version,
          snapshot:{environmentVersion:settings.authority_version,environmentConsent:settings.consent_id,deviceNodeId:device.node_id,deviceEpoch:device.node_epoch,
            deviceGrantId:device.id,deviceGrantVersion:device.version,deviceGrantToken:device.grant_id,deviceWorkspaceRef:device.workspace_ref,deviceMode:settings.device_mode}}
      }
      // A new conversation on the same project cannot bypass an unresolved
      // write from another job. The originating attempt can still finish/stop.
      if((await c.query(`SELECT 1 FROM public.execution_jobs j JOIN public.execution_tool_calls t ON t.job_id=j.id
        WHERE j.workspace_id=$1 AND j.session_id IS NOT NULL AND j.id IS DISTINCT FROM $2 AND t.modifies
          AND (t.result->>'status'='uncertain' OR (t.state='dispatched'
            AND (j.state<>'running' OR j.lease_expires_at IS NULL OR j.lease_expires_at<=clock_timestamp())))
          AND NOT EXISTS(SELECT 1 FROM public.execution_review_acknowledgements a WHERE a.job_id=t.job_id AND a.attempt=t.attempt) LIMIT 1`,[workspace.id,jobId??null])).rowCount) return null
      return {agentId:agent.id,agentOwner:actor,workspaceId:workspace.id,key:'private:'+session.id,epoch:actorMembership.access_version,
        snapshot:settings?{environmentVersion:settings.authority_version,environmentConsent:settings.consent_id}: {}}
    }
    await c.query(`SELECT ${publishing?'pg_advisory_xact_lock':'pg_advisory_xact_lock_shared'}(hashtextextended($1,1937337955))`,[org+':'+parent.workspace_id])
    const workspace=(await c.query(`SELECT w.id,m.role,m.version FROM public.workspaces w JOIN public.workspace_members m
      ON m.organization_id=w.organization_id AND m.workspace_id=w.id AND m.user_id=$2
      WHERE w.id=$1 AND w.status='active' AND w.visibility='members' AND m.status='active' AND m.role<>'viewer'`,[parent.workspace_id,actor])).rows[0]
    if(!workspace) return null
    await c.query("SELECT set_config('synbeat.workspace_id',$1,true),set_config('synbeat.workspace_role',$2,true)",[workspace.id,workspace.role])
    const binding=(await c.query(`SELECT a.*,m.version AS owner_version FROM public.team_room_agents a JOIN public.team_rooms r
      ON r.organization_id=a.organization_id AND r.id=a.room_id JOIN public.workspace_members m
      ON m.organization_id=a.organization_id AND m.workspace_id=a.workspace_id AND m.user_id=a.owner_user_id
      WHERE r.id=$1 AND a.agent_id=$2 AND a.owner_user_id=$3 AND a.status='active' AND m.status='active'
        AND m.role<>'viewer' AND m.membership_version=$4`,[t.roomId,t.agentId,owner,ownerMembership.access_version])).rows[0]
    if(!binding) return null
    const settings=(await c.query('SELECT * FROM public.room_execution_settings WHERE room_id=$1 AND agent_id=$2',[t.roomId,t.agentId])).rows[0]
    if(settings){
      if(!settings.enabled||settings.member_grant_id!==binding.grant_id||settings.owner_epoch!==ownerMembership.access_version) return null
      await c.query("SELECT set_config('synbeat.user_id',$1,true)",[String(owner)])
      const model=(await c.query('SELECT binding_id,version FROM public.agent_model_bindings WHERE agent_id=$1',[t.agentId])).rows[0]
      await c.query("SELECT set_config('synbeat.user_id',$1,true)",[String(actor)])
      if(model?.binding_id!==settings.model_binding_id||model?.version!==settings.model_binding_version) return null
      if(!ignoreWorkspaceBusy&&(await c.query('SELECT public.synbeat_room_workspace_unsettled($1,$2) AS busy',[workspace.id,jobId??null])).rows[0].busy) return null
    }
    return {agentId:t.agentId,agentOwner:owner,workspaceId:workspace.id,key:'room:'+t.roomId+':'+t.agentId,epoch:actorMembership.access_version,
      snapshot:{actorGrant:workspace.version,ownerGrant:binding.owner_version,ownerEpoch:ownerMembership.access_version,bindingId:binding.grant_id,
        ...(settings?{environmentVersion:settings.authority_version,environmentConsent:settings.consent_id}:{})}}
  }
  private matches(r:Row,a:Authorization|null) {return !!a&&r.membership_version===a.epoch&&r.agent_id===a.agentId&&r.agent_owner_user_id===a.agentOwner&&r.workspace_id===a.workspaceId
    &&JSON.stringify(Object.entries(r.authorization_snapshot).sort())===JSON.stringify(Object.entries(a.snapshot).sort())}
  private async transition(c:PoolClient,r:Row,state:ExecutionState,code:string|null=null,attemptState?:string,publication?:{hash:string;runId?:string;roomMessageId?:string;suppressed?:boolean;files?:WorkflowFileReceipt[];failureMessage?:string},failureMessage?:string|null) {
    if(r.attempt>0) await c.query(`UPDATE public.execution_attempts SET state=$3,ended_at=clock_timestamp(),failure_code=$4
      WHERE job_id=$1 AND attempt=$2 AND ended_at IS NULL`,[r.id,r.attempt,attemptState??(state==='retry_wait'?'failed':state),code])
    return (await c.query(`UPDATE public.execution_jobs SET state=$2,failure_code=$3,lease_owner=NULL,lease_token_hash=NULL,lease_expires_at=NULL,
      ended_at=CASE WHEN $4 THEN clock_timestamp() ELSE NULL END,available_at=clock_timestamp()+($5*interval '1 second'),version=version+1,updated_at=clock_timestamp()
      ,result_hash=$6,published_run_id=$7,published_room_message_id=$8,publication_suppressed=$9,delivery_files=$10::jsonb,failure_message=$11 WHERE id=$1 RETURNING *`,
    [r.id,state,code,terminal(state),Math.min(60,2**Math.max(0,r.attempt-1)),publication?.hash??null,publication?.runId??null,publication?.roomMessageId??null,publication?.suppressed??false,JSON.stringify(publication?.files??[]),publication?.failureMessage??failureMessage??null])).rows[0]
  }
  async enqueue(input:EnqueueExecution):Promise<ExecutionView> {
    return this.execute(c=>this.enqueueInTransaction(c,input))
  }
  /** The authenticated chat transaction already holds the actor admission and
   * room locks and created this exact request message. Never supplied by HTTP. */
  enqueueRoomChat(c:PoolClient,input:{roomId:string;agentId:string;message:string;messageId:string;consentId:string;delegationId?:string;handoff?:boolean}) {
    const prefix=input.handoff?'handoff:':'chat:'
    return this.enqueueInTransaction(c,{target:{roomId:input.roomId,agentId:input.agentId,...(input.delegationId?{delegationId:input.delegationId}:{})},requestId:prefix+digest(JSON.stringify([input.messageId,input.agentId])),
      prompt:input.message,roomCloud:{consentId:input.consentId}},input.messageId,input.handoff?'relay':'mention')
  }
  /** A human @-mention that arrives while the same Agent is already running does not
   * start a second turn. It steers the running attempt when the sender is the
   * requester who dispatched it and the attempt is actively running; otherwise it is
   * queued behind the running job and supersedes earlier queued mentions so only the
   * latest one fires. A scheduled patrol may stay quiet, so it is never steered. */
  async roomChatDisposition(c:PoolClient,input:{roomId:string;agentId:string;requesterUserId:number}) {
    const row=(await c.query(`SELECT j.id,j.user_id,j.state,j.lease_expires_at>clock_timestamp() AS live
      FROM public.execution_jobs j
      WHERE j.organization_id=$1 AND j.room_id=$2 AND j.agent_id=$3 AND j.purpose='conversation'
        AND j.state IN ('leased','running','cancel_requested')
        AND NOT EXISTS(SELECT 1 FROM public.execution_schedule_runs s WHERE s.job_id=j.id) ORDER BY j.created_at DESC LIMIT 1`,
      [this.scope.organizationId,input.roomId,input.agentId])).rows[0] as {id:string;user_id:number;state:string;live:boolean}|undefined
    if(!row||row.state!=='running'||!row.live) return {kind:'queue'} as const
    return row.user_id===input.requesterUserId?{kind:'steer',jobId:row.id} as const:{kind:'queue'} as const
  }
  /** Only the job's own requester reaches here; runs inside the room-message transaction.
   * Returns false (caller falls back to queueing) if the steer payload exceeds the
   * 8192-byte steering column cap, the attempt stopped/expired before the row lock,
   * or the per-job steering limit (32) has been reached. */
  async steerRoomChat(c:PoolClient,input:{jobId:string;requestId:string;message:string}):Promise<boolean> {
    if(!input.message.trim()||input.message.includes('\0')||Buffer.byteLength(input.message)>8192) return false
    const r=(await c.query(`SELECT id,attempt,state,lease_expires_at>clock_timestamp() AS live
      FROM public.execution_jobs WHERE id=$1 AND organization_id=$2 AND user_id=$3 FOR UPDATE`,
      [input.jobId,this.scope.organizationId,this.scope.userId])).rows[0] as {id:string;attempt:number;state:string;live:boolean}|undefined
    if(!r||r.state!=='running'||!r.live) return false
    const next=(await c.query('SELECT count(*)::int+1 AS ordinal FROM public.execution_steering WHERE job_id=$1',[r.id])).rows[0].ordinal as number
    if(next>32) return false
    await c.query(`INSERT INTO public.execution_steering(organization_id,user_id,job_id,attempt,request_id,ordinal,message)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,[this.scope.organizationId,this.scope.userId,r.id,r.attempt,input.requestId,next,input.message])
    await c.query('UPDATE public.execution_jobs SET version=version+1 WHERE id=$1',[r.id])
    return true
  }
  enqueueDelegation(c:PoolClient,input:{roomId:string;agentId:string;delegationId:string;message:string;consentId:string}){
    return this.enqueueInTransaction(c,{target:{roomId:input.roomId,agentId:input.agentId,delegationId:input.delegationId},requestId:'delegation:'+input.delegationId,prompt:input.message,roomCloud:{consentId:input.consentId}},undefined,'chat')
  }
  private async enqueueInTransaction(c:PoolClient,input:EnqueueExecution,sourceMessageId?:string,origin:'direct'|'chat'|'relay'|'schedule'|'mention'='direct',requestMessage?:{text:string;workflowNodeId:string}):Promise<ExecutionView> {
    const t=target(input.target),requestId=text(input.requestId,200),prompt=text(input.prompt,65536),maxAttempts=integer(input.maxAttempts??(input.privateDevice?1:3),1,10)
    if([input.privateCloud,input.roomCloud,input.privateDevice].filter(Boolean).length>1||input.privateDevice&&maxAttempts!==1)throw invalid()
    const cloud=input.privateCloud?{agentId:text(input.privateCloud.agentId,200),consentId:text(input.privateCloud.consentId,200),kind:'private-cloud' as const}
      :input.privateDevice?{agentId:text(input.privateDevice.agentId,200),consentId:text(input.privateDevice.consentId,200),
        // device_loop is retired: a device only hosts tools, so a private device target is always cloud_loop.
        kind:input.privateDevice.mode==='cloud_loop'?'private-cloud' as const:'private-device' as const}
      :input.roomCloud&&'roomId' in t?{agentId:t.agentId,consentId:text(input.roomCloud.consentId,200),kind:'room-cloud' as const}:undefined
    if(input.roomCloud&&!('roomId' in t)||(input.privateCloud||input.privateDevice)&&!('sessionId' in t)||cloud&&!/^[a-f0-9-]{36}$/i.test(cloud.consentId)) throw invalid()
    const admission=cloud?.kind==='private-cloud'?{agentId:cloud.agentId,consentId:cloud.consentId,
      ...(input.privateDevice?{mode:'cloud_loop'}:{})}:cloud
    if(input.purpose&&(!('sessionId' in t)||!cloud||cloud.kind==='room-cloud'))throw invalid()
    const fingerprint=admission?[t,prompt,maxAttempts,admission]:[t,prompt,maxAttempts]
    const hash=digest(JSON.stringify(input.purpose||input.retryOf?[...fingerprint,{purpose:input.purpose,retryOf:input.retryOf}]:fingerprint))
      // One request namespace per actor; parent state may have changed after an earlier successful enqueue.
      if(origin==='direct')await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337956))',[this.scope.organizationId+':'+this.scope.userId+':'+requestId])
      if((await c.query('SELECT 1 FROM public.native_runtime_tasks WHERE request_id=$1',[requestId])).rowCount)throw conflict()
      const previous=(await c.query('SELECT * FROM public.execution_jobs WHERE organization_id=$1 AND user_id=$2 AND request_id=$3',[this.scope.organizationId,this.scope.userId,requestId])).rows[0]
      if(previous) {if(previous.payload_hash!==hash) throw conflict();return view(previous)}
      if(cloud) await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337960))',[this.scope.organizationId+':'+this.scope.userId])
      const a=await this.authorize(c,t,Boolean(cloud),undefined,false,Boolean(input.privateDevice));if(!a) throw missing()
      if('sessionId' in t && (await c.query('SELECT 1 FROM public.native_runtime_tasks WHERE session_id=$1 LIMIT 1',[t.sessionId])).rowCount)
        throw new ExecutionStoreError(409,'此会话使用本机工具。请切回原工具，或新建会话。')
      const policy=await executionPolicy(c,a.workspaceId,a.agentId)
      if(policy.reason)throw new ExecutionStoreError(409,'组织或工作空间的运行策略不允许该智能体执行。')
      if(cloud) {
        if(a.agentId!==cloud.agentId||a.snapshot.environmentConsent!==cloud.consentId
          ||input.privateDevice&&a.snapshot.deviceMode!==(input.privateDevice.mode??'cloud_loop')) throw conflict()
        const running=(await c.query(`SELECT concurrency_key FROM public.execution_jobs WHERE organization_id=$1 AND user_id=$2
          AND state IN ('queued','retry_wait','leased','running','cancel_requested') LIMIT 33`,[this.scope.organizationId,this.scope.userId])).rows
        if(running.length>=32||(origin!=='relay'&&origin!=='mention')&&running.some(r=>r.concurrency_key===a.key)) throw new ExecutionStoreError(409,'此会话已有待处理任务，或当前账号的任务队列已满。')
      }
      let occurrence: Awaited<ReturnType<typeof roomScheduleRetries>>[number] | undefined
      if(input.retryOf&&'roomId' in t){
        // authorize() holds the exclusive room lock shared by task controls;
        // the function resolves only public tasks controlled by this requester or a manager.
        const original=(await c.query('SELECT public.synbeat_room_retry_source($1,$2) AS source',[t.roomId,text(input.retryOf,200)])).rows[0]?.source
        if(!original)throw missing()
        if(!original.retryable && cloud?.kind==='room-cloud'){
          occurrence=(await roomScheduleRetries(c,t.roomId,this.scope.userId,[input.retryOf],true))[0]
          if(occurrence){
            const prior=(await c.query('SELECT * FROM public.execution_jobs WHERE id=$1',[input.retryOf])).rows[0]
            const task=(await c.query('SELECT public.synbeat_room_tasks($1,$2,1) AS task',[t.roomId,input.retryOf])).rows[0]?.task
            if(!task || task.requires_review || prior.membership_version!==a.epoch ||
              JSON.stringify(Object.entries(prior.authorization_snapshot).sort())!==JSON.stringify(Object.entries(a.snapshot).sort()))throw conflict()
            if(occurrence.kind==='followup'){
              const pref=await retryPreference(c,t.agentId,occurrence.agent_owner_user_id,this.scope.userId)
              if(!pref?.enabled || pref.version!==occurrence.followups_version)throw conflict()
            }
          }
        }
        if((!original.retryable&&!occurrence)||original.agent_id!==t.agentId||original.prompt!==prompt||(original.work_delegation_id??undefined)!==t.delegationId)
          throw new ExecutionStoreError(409,'此任务已重试，或应从原工作入口继续。')
        sourceMessageId=original.request_message_id

      }
      const r=(await c.query(`INSERT INTO public.execution_jobs(id,organization_id,user_id,membership_version,request_id,payload_hash,
        session_id,room_id,agent_id,agent_owner_user_id,workspace_id,authorization_snapshot,concurrency_key,prompt,max_attempts,purpose,retry_of,work_delegation_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,$17,$18) RETURNING *`,
      [randomUUID(),this.scope.organizationId,this.scope.userId,a.epoch,requestId,hash,'sessionId' in t?t.sessionId:null,'roomId' in t?t.roomId:null,
        a.agentId,a.agentOwner,a.workspaceId,JSON.stringify(a.snapshot),a.key,prompt,maxAttempts,input.purpose??'conversation',input.retryOf??null,'delegationId' in t?t.delegationId:null])).rows[0]
      if(cloud) {
        if(occurrence)await c.query(`INSERT INTO public.execution_schedule_runs
          (id,organization_id,user_id,schedule_id,scheduled_at,job_id,status,notification)
          VALUES($1,$2,$3,$4,clock_timestamp(),$5,'queued',$6)`,
          [randomUUID(),this.scope.organizationId,this.scope.userId,occurrence.schedule_id,r.id,occurrence.notification])
        if(origin==='mention')await c.query('SELECT public.synbeat_supersede_queued_mentions($1,$2)',[r.concurrency_key,r.id])
        const context=await this.context(c,r)
        if(!context.environment||!context.binding||!isHubExecutionHarness(context.agent.harnessKind)) throw new ExecutionStoreError(409,'请先选择可用的云端环境和模型。')
        let messageId:string|null=sourceMessageId??null
        if(r.room_id&&!messageId){
          messageId=randomUUID()
          const sequence=(await c.query('UPDATE public.team_rooms SET last_sequence=last_sequence+1 WHERE id=$1 RETURNING last_sequence',[r.room_id])).rows[0].last_sequence
          await c.query(`INSERT INTO public.team_room_messages(id,organization_id,room_id,sequence,sender_user_id,request_id,payload_hash,body,work_delegation_id,workflow_node_id)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[messageId,this.scope.organizationId,r.room_id,sequence,this.scope.userId,'task:'+r.id,hash,requestMessage?text(requestMessage.text,65536):prompt,r.work_delegation_id,requestMessage?.workflowNodeId??null])
        }
        await c.query('INSERT INTO public.execution_dispatch(organization_id,user_id,job_id,kind,consent_id,request_message_id) VALUES ($1,$2,$3,$4,$5,$6)',[this.scope.organizationId,this.scope.userId,r.id,cloud.kind,cloud.consentId,messageId])
        if(!input.purpose)await c.query('UPDATE public.sessions SET title=$2,version=version+1 WHERE id=$1 AND title IS NULL',
          [r.session_id,Array.from(prompt.trim().replace(/\s+/g,' ')).slice(0,80).join('')])
      }
      return view(r)
  }
  /** Only the live SQL capability selects the sender, room and accountable human.
   * Model-supplied turn context is never used as an authorization scope. */
  async sendToAgent(ref:ExecutionAuthorizationRef,input:RelayDispatchInput):Promise<RelayDispatchResult> {
    const callId=text(input.toolCallId,256),to=text(input.toAgentRef,200).trim(),content=text(input.content,8000).trim()
    if(content.length>2000||!['request','result','fyi'].includes(input.intent)||input.teamAction||input.followupAction||input.scheduleAction)throw invalid()
    const hash=digest(JSON.stringify([to,input.intent,content]))
    let recipient:Row|undefined
    return this.authorizedAttempt(ref,async(c,context)=>{
      if(!context.roomId||!context.environment||context.environment.readOnly)throw new ExecutionStoreError(409,'当前任务没有群内交接权限。')
      const source=await this.row(c,context.jobId)
      if(source.state!=='running')throw conflict()
      const dispatch=(await c.query("SELECT request_message_id FROM public.execution_dispatch WHERE job_id=$1 AND kind='room-cloud'",[source.id])).rows[0]
      if(!dispatch)throw conflict()
      const previous=(await c.query('SELECT * FROM public.room_relay_calls WHERE source_job_id=$1 AND source_attempt=$2 AND tool_call_id=$3',[source.id,context.attempt,callId])).rows[0]
      if(previous){if(previous.payload_hash!==hash)throw conflict();return {ok:true,messageId:previous.message_id,jobQueued:!!previous.child_job_id}}
      const selected=(await c.query("SELECT * FROM public.team_room_agents WHERE room_id=$1 AND agent_id=$2 AND status='active'",[context.roomId,recipient?.agent_id])).rows[0]
      if(!selected||selected.owner_user_id!==recipient?.owner_user_id)throw missing()
      if(selected.agent_id===context.agent.id)throw new ExecutionStoreError(422,'不能把任务交接给自己。')
      const parent=(await c.query('SELECT root_job_id,hop FROM public.room_relay_calls WHERE child_job_id=$1',[source.id])).rows[0]
      const root=parent?.root_job_id??source.id,hop=(parent?.hop??0)+1
      const quiet=Boolean((await c.query("SELECT 1 FROM public.execution_schedule_runs WHERE job_id=$1 AND notification='changes'",[root])).rowCount)
      const count=(await c.query('SELECT count(*)::integer AS n FROM public.room_relay_calls WHERE root_job_id=$1',[root])).rows[0].n
      if(hop>8||count>=32)throw new ExecutionStoreError(409,'本次协作已达到交接上限，请直接向用户汇报。')
      // Even FYI must target a current authorized member; it never wakes a job.
      const a=await this.authorize(c,{roomId:context.roomId,agentId:selected.agent_id},true)
      if(!a)throw missing()
      if(!a.snapshot.environmentConsent)throw new ExecutionStoreError(409,'目标智能体尚未获得主人在本群的执行授权。')
      const messageId=randomUUID(),sequence=(await c.query('UPDATE public.team_rooms SET last_sequence=last_sequence+1 WHERE id=$1 RETURNING last_sequence',[context.roomId])).rows[0].last_sequence
      await c.query(`INSERT INTO public.team_room_messages(id,organization_id,room_id,sequence,sender_user_id,request_id,payload_hash,body,reply_to_message_id,
          sender_type,sender_agent_id,execution_job_id,execution_attempt,relay_target_agent_id,relay_intent,relay_hop,background_quiet,work_delegation_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'agent',$10,$11,$12,$13,$14,$15,$16,$17)`,
      [messageId,this.scope.organizationId,context.roomId,sequence,this.scope.userId,'relay:'+source.id+':'+context.attempt+':'+digest(callId),hash,content,
        dispatch.request_message_id,context.agent.id,source.id,context.attempt,selected.agent_id,input.intent,hop,quiet,source.work_delegation_id])
      const child=input.intent==='fyi'?null:await this.enqueueInTransaction(c,{requestId:'relay:'+messageId,target:{roomId:context.roomId,agentId:selected.agent_id,...(source.work_delegation_id?{delegationId:source.work_delegation_id}:{})},
        prompt:content,roomCloud:{consentId:String(a.snapshot.environmentConsent)}},messageId,'relay')
      // Recipient admission may wait for its configuration. Do not commit a
      // handoff after the originating lease/capability expires during that wait.
      if(!(await c.query('SELECT lease_expires_at>clock_timestamp() AS live FROM public.execution_jobs WHERE id=$1',[source.id])).rows[0].live)throw conflict()
      const grantTable='grantDigest' in ref?'execution_grants':'toolGrantDigest' in ref?'execution_tool_grants':null
      const grantDigest='grantDigest' in ref?ref.grantDigest:'toolGrantDigest' in ref?ref.toolGrantDigest:null
      if(grantTable&&!(await c.query(`SELECT 1 FROM public.${grantTable} WHERE job_id=$1 AND attempt=$2 AND status='issued'
        AND ((payload_digest=$3 AND expires_at>clock_timestamp()) OR (previous_payload_digest=$3 AND previous_expires_at>clock_timestamp()))`,[source.id,context.attempt,grantDigest])).rowCount)throw conflict()
      await c.query(`INSERT INTO public.room_relay_calls(organization_id,user_id,room_id,source_job_id,source_attempt,tool_call_id,payload_hash,message_id,child_job_id,root_job_id,hop)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[this.scope.organizationId,this.scope.userId,context.roomId,source.id,context.attempt,callId,hash,messageId,child?.id??null,root,hop])
      return {ok:true,messageId,jobQueued:!!child}
    },async(c,first)=>{
      if(!first.room_id)throw new ExecutionStoreError(409,'私聊不能调用群内交接。')
      // Admission -> sorted identities -> exclusive workspace -> source job.
      // Do not upgrade a shared workspace lock after locking the source job.
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337960))',[this.scope.organizationId+':'+this.scope.userId])
      const previous=(await c.query('SELECT 1 FROM public.room_relay_calls WHERE source_job_id=$1 AND source_attempt=$2 AND tool_call_id=$3',[first.id,ref.attempt,callId])).rowCount
      if(!previous){
        const roster=(await c.query("SELECT * FROM public.team_room_agents WHERE room_id=$1 AND status='active'",[first.room_id])).rows
        const exact=roster.filter(r=>r.agent_id===to),matches=exact.length?exact:roster.filter(r=>r.display_name===to)
        if(matches.length!==1)throw new ExecutionStoreError(422,'请使用本群唯一的智能体名称或成员 ID。')
        recipient=matches[0]!
      }
      const source=first.work_delegation_id?(await c.query('SELECT source_user_id,workspace_id FROM public.work_assistant_delegations WHERE id=$1',[first.work_delegation_id])).rows[0]:null
      await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[...new Set([this.scope.userId,first.agent_owner_user_id,...(recipient?[recipient.owner_user_id]:[]),...(source?[source.source_user_id]:[])])]])
      if(source)await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1937337955))',[this.scope.organizationId+':'+source.workspace_id])
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337955))',[this.scope.organizationId+':'+first.workspace_id])
    })
  }
  async get(id:string):Promise<ExecutionView> {text(id,200);return this.execute(async c=>view(await this.row(c,id)))}
  /** Command delivery is pinned to a running attempt and never resumes after a lost receipt. */
  async saveSubagents(lease:ExecutionLease,items:readonly object[]){
    const serialized=JSON.stringify(items)
    if(items.length>64||Buffer.byteLength(serialized)>512*1024)throw invalid()
    await this.withAuthorizedAttempt(lease,async(c,context)=>{
      if(context.roomId)throw invalid()
      await c.query(`UPDATE public.execution_jobs SET subagent_activity=$2,version=version+1 WHERE id=$1 AND purpose='conversation'`, [lease.jobId,serialized])
    })
  }
  async takeSteering(input:ExecutionLease){
    lease(input);input={...input}
    // Device HTTP callers retain the existing invalid-lease error contract.
    if(this.deviceCredential)return this.takeAuthorizedSteering(input)
    // This is only a hint. An empty queue needs no row locks or full context;
    // a positive result still passes the authoritative authorization below.
    const pending=await this.execute(async c=>(await c.query(`SELECT 1 FROM public.execution_steering q
      JOIN public.execution_jobs j ON j.id=q.job_id WHERE j.id=$1 AND j.attempt=$2 AND q.attempt=$2
      AND j.organization_id=$3 AND j.user_id=$4 AND j.lease_token_hash=$5
      AND j.state='running' AND q.state='queued' LIMIT 1`,
      [input.jobId,input.attempt,this.scope.organizationId,this.scope.userId,digest(input.token)])).rowCount)
    if(!pending)return null
    return this.takeAuthorizedSteering(input)
  }
  private takeAuthorizedSteering(lease:ExecutionLease){
    return this.withAuthorizedAttempt(lease,async(c,context)=>{
      return (await c.query<{request_id:string;message:string}>(`WITH first AS (
        SELECT request_id FROM public.execution_steering WHERE job_id=$1 AND attempt=$2 AND state='queued'
          AND EXISTS(SELECT 1 FROM public.execution_jobs WHERE id=$1 AND state='running') ORDER BY ordinal LIMIT 1 FOR UPDATE
      ) UPDATE public.execution_steering q SET state='dispatching' FROM first
        WHERE q.job_id=$1 AND q.request_id=first.request_id RETURNING q.request_id,q.message`,[context.jobId,context.attempt])).rows[0]??null
    })
  }
  finishSteering(lease:ExecutionLease,requestId:string,position:number,delivered:boolean){
    return this.withAuthorizedAttempt(lease,async(c,context)=>{
      const updated=await c.query(`UPDATE public.execution_steering SET state=$4,output_position=$5
        WHERE job_id=$1 AND attempt=$2 AND request_id=$3 AND state='dispatching'`,[context.jobId,context.attempt,requestId,
        delivered?'delivered':'failed',delivered?Math.min(2000,position):null])
      if(updated.rowCount) await c.query('UPDATE public.execution_jobs SET version=version+1 WHERE id=$1',[context.jobId])
    })
  }
  /** Trusted scheduler ports. Callbacks are database-only and retain the same
   * admission -> identity -> conversation -> schedule -> job lock order. */
  async withScheduleTarget<T>(t:ExecutionTarget,work:(c:PoolClient,a:Authorization|null)=>Promise<T>):Promise<T> {
    t=target(t)
    return this.execute(async c=>{
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337960))',[this.scope.organizationId+':'+this.scope.userId])
      return work(c,await this.authorize(c,t,true,undefined,false,'schedule'))
    })
  }
  async withScheduleAttempt<T>(ref:ExecutionAuthorizationRef,work:(c:PoolClient,context:ExecutionAuthorizationContext)=>Promise<T>):Promise<T> {
    return this.authorizedAttempt(ref,work,async(c,first)=>{
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337960))',[this.scope.organizationId+':'+this.scope.userId])
      await this.authorize(c,targetOf(first),true,first.id)
    })
  }
  enqueueScheduled(c:PoolClient,input:EnqueueExecution,sourceMessage?:string,requestMessage?:{text:string;workflowNodeId:string}) {return this.enqueueInTransaction(c,input,sourceMessage,'schedule',requestMessage)}
  /** Trusted DAG planning port; checks consent independently of temporary file contention.
   * The caller already holds admission, all participant identities and the workspace lock.
   * Actual enqueue and every execution capability still perform the full busy check. */
  workflowAuthorization(c:PoolClient,t:ExecutionTarget){return this.authorize(c,t,true,undefined,true)}
  /** Trusted workflow port. A timeout requests a stop; a running worker must still acknowledge it. */
  async expireWorkflowJob(c:PoolClient,id:string):Promise<Row|null>{
    return this.expireWorkflowRow(c,await this.row(c,id,true))
  }
  private async expireWorkflowRow(c:PoolClient,r:Row):Promise<Row|null>{
    if((r.session_id||r.work_delegation_id)&&!terminal(r.state)&&!(await c.query(r.work_delegation_id?'SELECT public.synbeat_team_delegation_active($1,$2) AS active':'SELECT public.synbeat_delegation_session_active($1) AS active',r.work_delegation_id?[r.work_delegation_id,r.room_id]:[r.session_id])).rows[0].active){
      if(['queued','retry_wait','leased'].includes(r.state))return this.transition(c,r,'cancelled','delegation_inactive')
      if(r.state==='cancel_requested')return r
      return (await c.query("UPDATE public.execution_jobs SET state='cancel_requested',failure_code='delegation_inactive',version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *",[r.id])).rows[0]
    }
    if(!r.room_id||terminal(r.state)||!(await c.query('SELECT public.synbeat_workflow_job_deadline($1)<=clock_timestamp() AS expired',[r.id])).rows[0].expired)return null
    if(['queued','retry_wait','leased'].includes(r.state))return this.transition(c,r,'cancelled','workflow_timeout')
    if(r.state==='cancel_requested')return r
    return (await c.query("UPDATE public.execution_jobs SET state='cancel_requested',failure_code='workflow_timeout',version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *",[r.id])).rows[0]
  }
  async withdrawScheduled(c:PoolClient,scheduleId:string) {
    const rows=(await c.query(`SELECT j.* FROM public.execution_jobs j JOIN public.execution_schedule_runs s ON s.job_id=j.id
      WHERE s.schedule_id=$1 AND j.state IN ('queued','retry_wait','leased') ORDER BY j.id FOR UPDATE OF j`,[scheduleId])).rows
    for(const row of rows)await this.transition(c,row,'cancelled','schedule_disabled')
  }
  /** Trusted service port, never exposed as HTTP. Callback must not perform external work.
   * The attempt lock and current parent authorization cover grant creation/validation. */
  async withAuthorizedAttempt<T>(ref:ExecutionAuthorizationRef,work:(c:PoolClient,context:ExecutionAuthorizationContext)=>Promise<T>):Promise<T> {
    return this.authorizedAttempt({...ref},work)
  }
  /** Internal idle-environment check. Authorizes the original target after its
   * job completed, without reviving that job's revoked execution capability. */
  async withAuthorizedTarget<T>(jobId:string,work:(c:PoolClient,context:ExecutionAuthorizationContext)=>Promise<T>):Promise<T> {
    text(jobId,200)
    return this.execute(async c=> {
      const first=await this.row(c,jobId),authorization=await this.authorize(c,targetOf(first),false,first.id)
      const r=await this.row(c,jobId,true)
      if(!this.matches(r,authorization)) throw conflict()
      return work(c,await this.context(c,r))
    })
  }
  private async context(c:PoolClient,r:Row):Promise<ExecutionAuthorizationContext> {
    // Only this trusted port assumes the verified Agent owner's scope.
    await c.query("SELECT set_config('synbeat.user_id',$1,true)",[String(r.agent_owner_user_id)])
    const agent=(await c.query('SELECT * FROM public.agents WHERE id=$1 FOR SHARE',[r.agent_id])).rows[0]
    const settings=r.session_id?(await c.query('SELECT * FROM public.session_execution_settings WHERE session_id=$1',[r.session_id])).rows[0]
      :(await c.query('SELECT *,false AS project_memory FROM public.room_execution_settings WHERE room_id=$1 AND agent_id=$2',[r.room_id,r.agent_id])).rows[0]
    const binding=settings?.provider_id?{binding_id:settings.model_binding_id,version:settings.authority_version,provider_id:settings.provider_id,
      provider_organization_id:settings.provider_organization_id,model:settings.model}:(await c.query('SELECT * FROM public.agent_model_bindings WHERE agent_id=$1',[r.agent_id])).rows[0]
    await c.query("SELECT set_config('synbeat.user_id',$1,true)",[String(this.scope.userId)])
    if(!agent) throw conflict()
    const inputs=r.session_id||r.work_delegation_id?(await c.query("SELECT input_digest FROM public.work_assistant_delegations WHERE (session_id=$1 OR id=$2) AND jsonb_array_length(coalesce(input_snapshot->'files','[]'::jsonb))>0",[r.session_id,r.work_delegation_id])).rows[0]:null
    const workflow=r.room_id?await workflowJobInputs(c,r.id):undefined
    return {organizationId:r.organization_id,userId:r.user_id,agentOwnerUserId:r.agent_owner_user_id,jobId:r.id,attempt:r.attempt,
      ...(inputs?{workInputDigest:inputs.input_digest as string,...(r.work_delegation_id?{workInputDelegationId:r.work_delegation_id as string}:{})}:{}),
      ...(workflow?.digest?{workInputDigest:workflow.digest,workInputNodeId:workflow.nodeId}:{}),
      ...(workflow?.workingCopy?{workingCopy:true}:{}),
      workspaceId:r.workspace_id,systemSessionId:r.session_id??'room:'+r.room_id+':'+r.agent_id,roomId:r.room_id,
      agent:{id:agent.id,version:agent.version,name:agent.name,harnessKind:agent.harness_kind,harnessConfig:agent.harness_config,workspaceId:agent.workspace_id},
      ...(r.authorization_snapshot.deviceNodeId?{device:{nodeId:r.authorization_snapshot.deviceNodeId,epoch:r.authorization_snapshot.deviceEpoch,
        grantId:r.authorization_snapshot.deviceGrantId,grantVersion:r.authorization_snapshot.deviceGrantVersion,grantToken:r.authorization_snapshot.deviceGrantToken,
        workspaceRef:r.authorization_snapshot.deviceWorkspaceRef,mode:r.authorization_snapshot.deviceMode}}:{}),
      environment:settings?{kind:settings.device_grant_id?'device':'cloud-sandbox',version:settings.authority_version,consentId:settings.consent_id,readOnly:settings.read_only,projectMemory:settings.project_memory,
        permissionMode:r.environment_policy?.permissionMode??settings.permission_mode,networkEnabled:r.environment_policy?.networkEnabled??settings.network_enabled,
        effectivePermissionMode:settings.permission_mode}:null,
      binding:binding?{id:binding.binding_id,version:binding.version,providerId:binding.provider_id,providerOrganizationId:binding.provider_organization_id,model:binding.model}:null}
  }
  /** Internal human-approval port. The caller first resolves an approval through
   * the decider's RLS scope; this transaction rechecks that access under locks. */
  async withAuthorizedApproval<T>(ref:{jobId:string;attempt:number;approvalId:string;decider:number},work:(c:PoolClient,context:ExecutionAuthorizationContext)=>Promise<T>):Promise<T> {
    text(ref.approvalId,200);integer(ref.decider,1,2147483647)
    return this.authorizedAttempt({...ref},work)
  }
  private async authorizedAttempt<T>(reference:ExecutionAuthorizationRef|{jobId:string;attempt:number;approvalId:string;decider:number},work:(c:PoolClient,context:ExecutionAuthorizationContext)=>Promise<T>,before?:(c:PoolClient,first:Row)=>Promise<void>):Promise<T> {
    text(reference.jobId,200);integer(reference.attempt,1,10)
    const worker='token' in reference
    const grantDigest='grantDigest' in reference?reference.grantDigest:'toolGrantDigest' in reference?reference.toolGrantDigest:null
    const grantTable='toolGrantDigest' in reference?'execution_tool_grants':'execution_grants'
    if('token' in reference) lease(reference)
    else if(grantDigest!==null&&!/^[a-f0-9]{64}$/.test(grantDigest)) throw invalid()
    return this.execute(async c=> {
      const first=await this.row(c,reference.jobId)
      await before?.(c,first)
      if('approvalId' in reference){
        const source=(await c.query('SELECT source_user_id FROM public.work_assistant_delegations WHERE session_id=$1 OR id=$2',[first.session_id,first.work_delegation_id])).rows[0]
        await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId,first.agent_owner_user_id,reference.decider,...(source?[source.source_user_id]:[])]])
      }
      const authorization=await this.authorize(c,targetOf(first),false,first.id)
      const r=await this.row(c,reference.jobId,true)
      if(!this.matches(r,authorization)||r.attempt!==reference.attempt||!(worker?['leased','running']:['running']).includes(r.state)) throw conflict()
      if(!(await c.query('SELECT lease_expires_at>clock_timestamp() AND coalesce(public.synbeat_workflow_job_deadline(id)>clock_timestamp(),true) AND public.synbeat_delegation_session_active(session_id) AND (work_delegation_id IS NULL OR public.synbeat_team_delegation_active(work_delegation_id,room_id)) AS live FROM public.execution_jobs WHERE id=$1',[r.id])).rows[0].live) throw conflict()
      if('token' in reference) {if(r.lease_token_hash!==digest(reference.token)) throw conflict()}
      else if(grantDigest!==null&&!(await c.query(`SELECT 1 FROM public.${grantTable} WHERE job_id=$1 AND attempt=$2 AND status='issued'
        AND ((payload_digest=$3 AND issued_at<=clock_timestamp() AND expires_at>clock_timestamp()) OR (previous_payload_digest=$3 AND previous_expires_at>clock_timestamp()))`,[r.id,r.attempt,grantDigest])).rowCount) throw conflict()
      if('approvalId' in reference) {
        // Workspace membership mutations serialize on authorize()'s parent lock.
        // Global account / organization membership revocation is covered by the
        // sorted identity locks taken before the parent and job locks above.
        await c.query("SELECT set_config('synbeat.user_id',$1,true)",[String(reference.decider)])
        const visible=(await c.query(`SELECT 1 FROM public.execution_approvals WHERE id=$1 AND job_id=$2 AND attempt=$3
          AND (room_id IS NULL OR public.synbeat_workspace_access(workspace_id,'write'))`,[reference.approvalId,r.id,r.attempt])).rowCount
        await c.query("SELECT set_config('synbeat.user_id',$1,true)",[String(this.scope.userId)])
        if(!visible) throw missing()
      }
      const context=await this.context(c,r)
      if(context.device){
        const snapshot=(await c.query('SELECT device_catalog FROM public.execution_attempts WHERE job_id=$1 AND attempt=$2',[r.id,r.attempt])).rows[0]?.device_catalog
        if(snapshot)await assertExecutionCatalogSkills(c,context,snapshot.skills,snapshot.mcps)
      }
      if(grantDigest!==null){
        const issued=(await c.query(`SELECT payload FROM public.${grantTable} WHERE job_id=$1 AND attempt=$2`,[r.id,r.attempt])).rows[0]
        await assertExecutionCatalogSkills(c,context,issued?.payload.skills,issued?.payload.mcps)
      }
      // Loading the Agent can itself wait on a configuration lock. Capabilities
      // must still be live after that wait, immediately before using them.
      if(!(await c.query('SELECT lease_expires_at>clock_timestamp() AND coalesce(public.synbeat_workflow_job_deadline(id)>clock_timestamp(),true) AND public.synbeat_delegation_session_active(session_id) AND (work_delegation_id IS NULL OR public.synbeat_team_delegation_active(work_delegation_id,room_id)) AS live FROM public.execution_jobs WHERE id=$1',[r.id])).rows[0].live) throw conflict()
      if(grantDigest!==null&&!(await c.query(`SELECT 1 FROM public.${grantTable} WHERE job_id=$1 AND attempt=$2 AND status='issued'
        AND ((payload_digest=$3 AND issued_at<=clock_timestamp() AND expires_at>clock_timestamp()) OR (previous_payload_digest=$3 AND previous_expires_at>clock_timestamp()))`,[r.id,r.attempt,grantDigest])).rowCount) throw conflict()
      return work(c,context)
    })
  }
  async attempts(id:string) {
    text(id,200);return this.execute(async c=> {await this.row(c,id);return (await c.query(`SELECT attempt,state,claimed_at,started_at,ended_at,failure_code
      FROM public.execution_attempts WHERE job_id=$1 ORDER BY attempt`,[id])).rows})
  }
  async cancel(id:string):Promise<ExecutionView> {
    text(id,200);return this.execute(async c=> {
      const r=await this.row(c,id,true);if(terminal(r.state)||r.state==='cancel_requested') return view(r)
      if(['queued','retry_wait','leased'].includes(r.state)) return view(await this.transition(c,r,'cancelled'))
      return view((await c.query("UPDATE public.execution_jobs SET state='cancel_requested',version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *",[id])).rows[0])
    })
  }
  async claim(worker:string,leaseMs=30_000,kind?:'private-cloud'|'room-cloud'|'cloud',lifecycleProgress=false) {
    return this.claimInternal(worker,leaseMs,kind,undefined,lifecycleProgress)
  }
  /** Authenticated device-only dispatch. A claim is preparation, never permission to start. */
  async claimDevice(credential:DeviceCredential,leaseMs=30_000){
    return this.claimInternal('device:'+credential.nodeId,leaseMs,'private-device',{...credential})
  }
  private async claimInternal(worker:string,leaseMs:number,kind?:'private-cloud'|'room-cloud'|'cloud'|'private-device',credential?:DeviceCredential,lifecycleProgress=false):Promise<{job:ExecutionView;lease:ExecutionLease;prompt:string}|null> {
    text(worker,120);integer(leaseMs,1000,300_000)
    if(kind!==undefined&&!['private-cloud','room-cloud','cloud','private-device'].includes(kind)||kind==='private-device'&&!credential) throw invalid()
    return this.execute(async c=> {
      if(credential){
        await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
        await new PostgresDeviceStore(this.database,this.scope).authenticate(c,credential)
      }
      const candidates=(await c.query(`SELECT * FROM public.execution_jobs WHERE organization_id=$1 AND user_id=$2 AND state IN ('queued','retry_wait')
        AND (($4::text IS NULL AND (NOT (authorization_snapshot ? 'deviceNodeId') OR authorization_snapshot->>'deviceMode'='cloud_loop'))
          OR authorization_snapshot->>'deviceNodeId'=$4 AND authorization_snapshot->>'deviceMode'='device_loop')
        AND available_at<=clock_timestamp() AND NOT public.synbeat_execution_busy(concurrency_key)
        AND ($3::text IS NULL OR EXISTS(SELECT 1 FROM public.execution_dispatch d WHERE d.job_id=execution_jobs.id AND (($3='cloud' AND d.kind IN ('private-cloud','room-cloud')) OR d.kind=$3)))
        ORDER BY available_at,created_at,id LIMIT 32`,[this.scope.organizationId,this.scope.userId,kind??null,credential?.nodeId??null])).rows
      const sources=(await c.query('SELECT source_user_id FROM public.work_assistant_delegations WHERE session_id=ANY($1::text[]) OR id=ANY($2::text[])',[candidates.map(r=>r.session_id).filter(Boolean),candidates.map(r=>r.work_delegation_id).filter(Boolean)])).rows
      // Lock the whole bounded candidate set before taking job/resource locks.
      // Different candidates may have different owners and delegation sources.
      await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[...new Set([this.scope.userId,...candidates.map(r=>r.agent_owner_user_id),...sources.map(r=>r.source_user_id)])]])
      for(const candidate of candidates) {
        // Reserve the private directory before authorizing/starting a lease.
        // Sessions of one Agent normally share this directory. A live sibling
        // is queue contention, not revoked authority or a failed tool call.
        // Use try-locks so a busy workspace cannot block unrelated candidates.
        if(candidate.session_id&&!candidate.authorization_snapshot.deviceNodeId){
          if(!(await c.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,1937337957)) AS locked',
            [this.scope.organizationId+':private-workspace:'+candidate.workspace_id])).rows[0].locked)continue
          if((await c.query('SELECT public.synbeat_private_workspace_busy($1) AS busy',[candidate.workspace_id])).rows[0].busy)continue
        }
        const authorization=await this.authorize(c,targetOf(candidate),false,candidate.id)
        if(!(await c.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,1937337957)) AS locked',[this.scope.organizationId+':'+candidate.concurrency_key])).rows[0].locked) continue
        const r=(await c.query("SELECT * FROM public.execution_jobs WHERE id=$1 AND state IN ('queued','retry_wait') AND available_at<=clock_timestamp() FOR UPDATE SKIP LOCKED",[candidate.id])).rows[0]
        if(!r) continue
        if(!this.matches(r,authorization)) {await this.transition(c,r,'interrupted','authorization_revoked');continue}
        if(await this.expireWorkflowRow(c,r))continue
        if((await c.query('SELECT public.synbeat_execution_busy($1) AS busy',[r.concurrency_key])).rows[0].busy) continue
        const policy=await executionPolicy(c,r.workspace_id,r.agent_id,true)
        if(policy.reason){
          if(!['concurrency_limit','start_rate_limit'].includes(policy.reason))await this.transition(c,r,'interrupted','execution_policy_denied')
          continue
        }
        const currentEnvironment=(await this.context(c,{...r,environment_policy:null})).environment
        const environmentPolicy=currentEnvironment?{permissionMode:currentEnvironment.permissionMode,networkEnabled:currentEnvironment.networkEnabled}:null
        const token=randomBytes(32).toString('hex'),attempt=r.attempt+1
        const claimed=(await c.query(`UPDATE public.execution_jobs SET state='leased',attempt=$2,environment_policy=$7::jsonb,subagent_activity='[]',lease_owner=$3,lease_token_hash=$4,
          lease_expires_at=clock_timestamp()+(least($5::integer,$6::integer*1000)*interval '1 millisecond'),
          policy_deadline_at=clock_timestamp()+($6::integer*interval '1 second'),
          failure_code=NULL,failure_message=NULL,version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,
        [r.id,attempt,worker,digest(token),leaseMs,policy.seconds,JSON.stringify(environmentPolicy)])).rows[0]
        await c.query("INSERT INTO public.execution_attempts(organization_id,user_id,job_id,attempt,state,lease_token_hash) VALUES ($1,$2,$3,$4,'leased',$5)",
          [this.scope.organizationId,this.scope.userId,r.id,attempt,digest(token)])
        if(lifecycleProgress)await this.lifecycleProgress(c,claimed,'preparing')
        return {job:view(claimed),lease:{jobId:r.id,attempt,token},prompt:r.prompt}
      }
      return null
    })
  }
  /** Call after preparation, immediately before runtime.submit; a lease alone is not permission to submit. */
  async start(input:ExecutionLease,lifecycleProgress=false) {return this.operate(input,'start',30_000,null,lifecycleProgress)}
  private async lifecycleProgress(c:PoolClient,r:Row,phase:'preparing'|'running') {
    await c.query(`INSERT INTO public.execution_progress(organization_id,user_id,job_id,attempt,revision,snapshot)
      SELECT $1,$2,$3,$4,$5,$6::jsonb WHERE EXISTS(SELECT 1 FROM public.execution_dispatch WHERE job_id=$3 AND kind IN ('private-cloud','room-cloud'))
      ON CONFLICT(job_id,attempt) DO UPDATE SET revision=EXCLUDED.revision,snapshot=EXCLUDED.snapshot,updated_at=clock_timestamp()
      WHERE execution_progress.revision<EXCLUDED.revision`,
      [this.scope.organizationId,this.scope.userId,r.id,r.attempt,phase==='preparing'?1:2,JSON.stringify(executionSnapshot([],phase))])
  }
  async heartbeat(input:ExecutionLease,leaseMs=30_000) {integer(leaseMs,1000,300_000);return this.operate(input,'heartbeat',leaseMs)}
  async complete(input:ExecutionLease) {return this.operate(input,'completed')}
  /** Acknowledges confirmed runtime termination, not merely an AbortSignal request. */
  async acknowledgeCancelled(input:ExecutionLease) {return this.operate(input,'cancelled')}
  /** Device recovery after confirmed physical stop. Never accepts output, revives a
   * lease or clears the review required for potentially interrupted side effects. */
  async settleDevice(input:ExecutionLease):Promise<ExecutionView> {
    lease(input);input={...input}
    if(!this.deviceCredential)throw new DeviceStoreError(403,'设备身份验证是必需的。')
    return this.execute(async c=>{
      const first=await this.row(c,input.jobId)
      if(!terminal(first.state))await this.authorize(c,targetOf(first),true,first.id)
      const r=await this.row(c,input.jobId,true)
      const a=(await c.query('SELECT * FROM public.execution_attempts WHERE job_id=$1 AND attempt=$2',[r.id,input.attempt])).rows[0]
      if(!a||r.attempt!==input.attempt||a.lease_token_hash!==digest(input.token))throw conflict()
      if(terminal(r.state))return view(r)
      if(a.ended_at||r.lease_token_hash!==digest(input.token))throw conflict()
      // An expired or otherwise unpublishable run must not become a late success.
      const state=r.state==='cancel_requested'?'cancelled':a.started_at?'interrupted':'failed'
      return view(await this.transition(c,r,state,r.failure_code??'device_execution_stopped'))
    })
  }
  async fail(input:ExecutionLease,code:string,message?:string) {if(!/^[a-z][a-z0-9_]{0,79}$/.test(code)) throw invalid();return this.operate(input,'failed',30_000,code,false,safeFailureMessage(message))}
  private async deviceCatalogActive(c:PoolClient,r:Row,a:Row){
    if(!r.authorization_snapshot.deviceNodeId||!a.device_catalog)return true
    try{await assertExecutionCatalogSkills(c,await this.context(c,r),a.device_catalog.skills,a.device_catalog.mcps);return true}
    catch(error){if(error instanceof CatalogStoreError&&error.statusCode===409)return false;throw error}
  }
  /** Output and terminal state commit together. Caller must have confirmed runtime stop/result. */
  async publish(input:ExecutionLease,output:ExecutionOutput):Promise<ExecutionView> {
    lease(input)
    if(!output||!['completed','failed','cancelled'].includes(output.state)||!Array.isArray(output.messages)||output.messages.some(m=>m.role==='user')) throw invalid()
    input={...input};output={...output,messages:output.messages.map(message=>({...message})),files:normalizedWorkflowFiles(output.files)}
    if(output.files!.length&&output.state!=='completed')throw invalid()
    if(output.failureCode!==undefined&&!/^[a-z][a-z0-9_]{0,79}$/.test(output.failureCode)) throw invalid()
    const failureMessage=safeFailureMessage(output.failureMessage)
    if(output.failureMessage!==undefined&&!failureMessage) throw invalid()
    if(output.replyToMessageId!==undefined) text(output.replyToMessageId,200)
    return this.execute(async c=> {
      const first=await this.row(c,input.jobId)
      if(first.room_id&&!output.replyToMessageId)output.replyToMessageId=(await c.query('SELECT request_message_id FROM public.execution_dispatch WHERE job_id=$1',[first.id])).rows[0]?.request_message_id??undefined
      if(first.room_id) text(output.roomText,65536)
      else if(output.roomText!==undefined||output.replyToMessageId!==undefined) throw invalid()
      const scheduled=(await c.query(`SELECT r.job_id,r.notification,s.kind,k.notify,k.message,k.summary FROM public.execution_schedule_runs r
        JOIN public.execution_schedules s ON s.id=r.schedule_id
        LEFT JOIN public.execution_schedule_checks k ON k.job_id=r.job_id AND k.attempt=$2
        WHERE r.job_id=$1 OR r.job_id=(SELECT root_job_id FROM public.room_relay_calls WHERE child_job_id=$1)`,[first.id,input.attempt])).rows[0]
      const quiet=scheduled?.notification==='changes'
      const root=scheduled?.job_id===first.id
      const suppress=quiet&&(!root||output.state!=='completed'||scheduled.notify!==true)
      if(quiet&&root&&output.state==='completed'&&scheduled.notify===true){
        output.messages=[{role:'assistant',content:scheduled.message}]
        if(first.room_id)output.roomText=scheduled.message
      }
      const turn:CompletedTurnInput={requestId:'execution:'+first.id,state:output.state,messages:[{role:'user',content:first.prompt},...output.messages]}
      const prepared=prepareCompletedTurn(turn),hash=digest(JSON.stringify([prepared.payloadHash,output.roomText??null,output.replyToMessageId??null,output.failureCode??null,output.failureMessage??null,
        ...(output.files!.length?[output.files]:[])]))
      // Acquire an exclusive session/space lock BEFORE the job lock. Never upgrade after locking a job.
      const authorization=terminal(first.state)?null:await this.authorize(c,targetOf(first),true,first.id)
      const r=await this.row(c,input.jobId,true),a=(await c.query('SELECT * FROM public.execution_attempts WHERE job_id=$1 AND attempt=$2',[r.id,input.attempt])).rows[0]
      if(!a||r.attempt!==input.attempt||a.lease_token_hash!==digest(input.token)) throw conflict()
      if(r.result_hash) {if(r.result_hash!==hash) throw conflict();return view(r)}
      if(terminal(r.state)||a.ended_at||r.lease_token_hash!==digest(input.token)) throw conflict()
      if(!(await c.query('SELECT lease_expires_at>clock_timestamp() AS live FROM public.execution_jobs WHERE id=$1',[r.id])).rows[0].live) throw conflict()
      if(!this.matches(r,authorization)) return view(await this.transition(c,r,'interrupted','authorization_revoked'))
      if(!await this.deviceCatalogActive(c,r,a))return view(await this.transition(c,r,'interrupted','catalog_authorization_revoked'))
      if(a.device_catalog&&!(await c.query('SELECT lease_expires_at>clock_timestamp() AS live FROM public.execution_jobs WHERE id=$1',[r.id])).rows[0].live)throw conflict()
      const expired=await this.expireWorkflowRow(c,r)
      // Publication proves that this worker has finished. Never publish a late success.
      if(expired)return view(expired.state==='cancel_requested'?await this.transition(c,expired,'cancelled',expired.failure_code):expired)
      if(output.state==='cancelled'?r.state!=='cancel_requested':r.state!=='running'&&!(r.authorization_snapshot.deviceNodeId&&output.state==='failed'&&r.state==='leased')) throw conflict()
      if(quiet&&root&&output.state==='completed'&&scheduled.notify==null)return view(await this.transition(c,r,'failed',scheduled.kind==='followup'?'followup_result_missing':'schedule_result_missing'))
      const publishedFailureCode=output.failureCode??(output.state==='cancelled'?r.failure_code:null)
      const publishedFailureMessage=output.state==='completed'?undefined:failureMessage??(output.state==='cancelled'?r.failure_message??undefined:undefined)
      let runId:string|undefined,roomMessageId:string|undefined
      if(r.session_id&&r.purpose==='compact'){
        if(output.state==='completed'){
          const summary=output.messages.filter(m=>m.role==='assistant').map(m=>m.content).join('\n').trim()
          if(!summary||Buffer.byteLength(summary)>32768)return view(await this.transition(c,r,'failed','invalid_context_summary',undefined,{hash}))
          await c.query(`INSERT INTO public.session_context_checkpoints(organization_id,user_id,agent_id,session_id,through_run,summary)
            SELECT organization_id,user_id,agent_id,id,last_sequence,$2 FROM public.sessions WHERE id=$1
            ON CONFLICT(session_id) DO UPDATE SET through_run=excluded.through_run,summary=excluded.summary,updated_at=clock_timestamp()`,[r.session_id,summary])
          await c.query('UPDATE public.execution_jobs SET compaction_summary=$2 WHERE id=$1',[r.id,summary])
        }
      }else if(r.session_id&&!suppress){
        const steering=(await c.query<{message:string;output_position:number}>(`SELECT message,output_position FROM public.execution_steering
          WHERE job_id=$1 AND attempt=$2 AND state='delivered' ORDER BY output_position,ordinal`,[r.id,r.attempt])).rows
        if(steering.length){
          const pending=new Set<string>(),messages:CompletedTurnInput['messages']=turn.messages.slice(0,1)
          let index=0
          for(const [position,message] of output.messages.entries()){
            while(!pending.size&&index<steering.length&&steering[index]!.output_position<=position)
              messages.push({role:'user',content:steering[index++]!.message})
            messages.push(message)
            if(message.role==='toolCall'&&message.toolCallId)pending.add(message.toolCallId)
            if(message.role==='toolResult'&&message.toolCallId)pending.delete(message.toolCallId)
          }
          for(const command of steering.slice(index))messages.push({role:'user',content:command.message})
          turn.messages=messages
        }
        runId=(await persistCompletedTurn(c,this.scope,r.session_id,turn,steering.length?prepareCompletedTurn(turn):prepared,{jobId:r.id,attempt:r.attempt,startedAt:a.started_at,failureCode:publishedFailureCode,failureMessage:publishedFailureMessage??null})).id
      }
      else if(!r.session_id&&!suppress) {
        if(output.replyToMessageId&&!(await c.query('SELECT 1 FROM public.team_room_messages WHERE organization_id=$1 AND room_id=$2 AND id=$3',
          [this.scope.organizationId,r.room_id,output.replyToMessageId])).rowCount) throw missing()
        const seq=(await c.query('UPDATE public.team_rooms SET last_sequence=last_sequence+1 WHERE id=$1 RETURNING last_sequence',[r.room_id])).rows[0]?.last_sequence
        if(!seq) throw missing();roomMessageId=randomUUID()
        await c.query(`INSERT INTO public.team_room_messages(id,organization_id,room_id,sequence,sender_user_id,request_id,payload_hash,body,reply_to_message_id,
          sender_type,sender_agent_id,execution_job_id,execution_attempt,execution_state,work_delegation_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'agent',$10,$11,$12,$13,$14)`,
        [roomMessageId,this.scope.organizationId,r.room_id,seq,this.scope.userId,'execution:'+r.id,hash,output.roomText,output.replyToMessageId??null,r.agent_id,r.id,r.attempt,output.state,r.work_delegation_id])
      }
      if((await c.query('SELECT 1 FROM public.execution_dispatch WHERE job_id=$1',[r.id])).rowCount) {
        await c.query(`INSERT INTO public.execution_progress(organization_id,user_id,job_id,attempt,revision,snapshot) VALUES($1,$2,$3,$4,1,$5::jsonb)
          ON CONFLICT(job_id,attempt) DO UPDATE SET snapshot=EXCLUDED.snapshot,revision=execution_progress.revision+1,updated_at=clock_timestamp()`,
        [this.scope.organizationId,this.scope.userId,r.id,r.attempt,JSON.stringify(executionSnapshot(output.messages,output.state,true,r.room_id?output.roomText:undefined,{modelRequests:output.modelRequests,failureMessage:publishedFailureMessage}))])
      }
      return view(await this.transition(c,r,output.state,publishedFailureCode,undefined,{hash,runId,roomMessageId,suppressed:suppress,files:output.files,failureMessage:publishedFailureMessage}))
    })
  }
  private async operate(input:ExecutionLease,action:'start'|'heartbeat'|'completed'|'cancelled'|'failed',leaseMs=30_000,code:string|null=null,lifecycleProgress=false,failureMessage?:string) {
    lease(input)
    return this.execute(async c=> {
      const first=await this.row(c,input.jobId)
      // Recheck resource grants before acquiring the job lock, matching enqueue/claim lock order.
      const authorization=terminal(first.state)||first.state==='retry_wait'?null:await this.authorize(c,targetOf(first),false,first.id)
      const r=await this.row(c,input.jobId,true)
      const a=(await c.query('SELECT * FROM public.execution_attempts WHERE job_id=$1 AND attempt=$2',[r.id,input.attempt])).rows[0]
      if(!a||r.attempt!==input.attempt||a.lease_token_hash!==digest(input.token)) throw conflict()
      if(a.ended_at) {
        if(['completed','cancelled','failed'].includes(action)&&a.state===action) return {job:view(r),continueExecution:false}
        throw conflict()
      }
      // Database time is evaluated AFTER waiting for locks. A timed-out lease cannot renew itself.
      const fresh=(await c.query('SELECT lease_expires_at>clock_timestamp() AS live FROM public.execution_jobs WHERE id=$1',[r.id])).rows[0]
      if(r.lease_token_hash!==digest(input.token)||!fresh.live) throw conflict()
      if(!this.matches(r,authorization)) return {job:view(await this.transition(c,r,'interrupted','authorization_revoked')),continueExecution:false}
      if((action==='start'||action==='heartbeat')&&!await this.deviceCatalogActive(c,r,a))return {job:view(await this.transition(c,r,'interrupted','catalog_authorization_revoked')),continueExecution:false}
      if(a.device_catalog&&!(await c.query('SELECT lease_expires_at>clock_timestamp() AS live FROM public.execution_jobs WHERE id=$1',[r.id])).rows[0].live)throw conflict()
      const expired=await this.expireWorkflowRow(c,r)
      if(expired){
        const stopped=['completed','failed','cancelled'].includes(action)
        return {job:view(stopped&&expired.state==='cancel_requested'?await this.transition(c,expired,'cancelled',expired.failure_code):expired),continueExecution:false}
      }
      if(action==='start') {
        if(r.state!=='leased') throw conflict()
        if((await executionPolicy(c,r.workspace_id,r.agent_id)).reason)
          return {job:view(await this.transition(c,r,'interrupted','execution_policy_denied')),continueExecution:false}
        if(r.room_id){
          if(!(await c.query('SELECT lease_expires_at>clock_timestamp() AS live FROM public.execution_jobs WHERE id=$1',[r.id])).rows[0].live)throw conflict()
        }
        await c.query("UPDATE public.execution_attempts SET state='running',started_at=clock_timestamp() WHERE job_id=$1 AND attempt=$2",[r.id,r.attempt])
        const started=(await c.query("UPDATE public.execution_jobs SET state='running',version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *",[r.id])).rows[0]
        if(lifecycleProgress)await this.lifecycleProgress(c,started,'running')
        return {job:view(started),continueExecution:true}
      }
      if(action==='heartbeat') {
        if(r.state==='cancel_requested') return {job:view(r),continueExecution:false}
        const renewed=(await c.query(`UPDATE public.execution_jobs SET lease_expires_at=LEAST(policy_deadline_at,CASE WHEN authorization_snapshot ? 'deviceNodeId' THEN
          LEAST(clock_timestamp()+($2*interval '1 millisecond'),(SELECT a.claimed_at+interval '30 minutes' FROM public.execution_attempts a WHERE a.job_id=execution_jobs.id AND a.attempt=execution_jobs.attempt))
          ELSE clock_timestamp()+($2*interval '1 millisecond') END),
          version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,[r.id,leaseMs])).rows[0]
        return {job:view(renewed),continueExecution:true}
      }
      if(action==='cancelled'&&r.state!=='cancel_requested'||action==='completed'&&r.state!=='running'||action==='failed'&&r.state==='cancel_requested') throw conflict()
      const state=action==='failed'&&r.state==='leased'&&r.attempt<r.max_attempts?'retry_wait':action
      return {job:view(await this.transition(c,r,state,code??(action==='cancelled'?r.failure_code:null),undefined,undefined,failureMessage??(action==='cancelled'?r.failure_message:null))),continueExecution:false}
    })
  }
}

/** Separate maintenance credential: can run a bounded sweeper, cannot read tenant tables. */
export interface PostgresExternalEvent {
  id:string;lease_token:string;organization_id:string;action:string;object_type:string;object_id:string;
  actor_user:string;payload_json:string;attempts:number;
}

export class PostgresExecutionMaintenance {
  private readonly deliveryConsumer=randomUUID()
  private constructor(private readonly pool:Pool) {}
  static async connect(pool:Pool) {
    await assertPostgresRuntimeRole(pool)
    const result=await pool.query(`SELECT EXISTS (SELECT 1 FROM unnest($1::text[]) t WHERE
      has_any_column_privilege(current_user,'public.'||t,'SELECT,INSERT,UPDATE,REFERENCES')
      OR has_table_privilege(current_user,'public.'||t,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) AS table_access,
      (has_function_privilege(current_user,'public.synbeat_recover_execution_leases(integer)','EXECUTE')
        AND has_function_privilege(current_user,'public.synbeat_recover_native_tasks(integer)','EXECUTE')
        AND has_function_privilege(current_user,'public.synbeat_claim_file_cleanup(integer)','EXECUTE')
        AND has_function_privilege(current_user,'public.synbeat_ack_file_cleanup(text,uuid)','EXECUTE')
        AND has_function_privilege(current_user,'public.synbeat_recover_model_usage(integer)','EXECUTE')
        AND has_function_privilege(current_user,'public.synbeat_expire_execution_approvals(integer)','EXECUTE')
        AND has_function_privilege(current_user,'public.synbeat_claim_environment_recovery(text,text,integer)','EXECUTE')
        AND has_function_privilege(current_user,'public.synbeat_environment_transition(text,text,text,text,text)','EXECUTE')
        AND has_function_privilege(current_user,'public.synbeat_recover_tool_calls(integer)','EXECUTE')
        AND has_function_privilege(current_user,'public.synbeat_sweep_device_presence()','EXECUTE')
        AND has_function_privilege(current_user,'public.synbeat_private_dispatch_scopes(integer)','EXECUTE')
        AND has_function_privilege(current_user,'public.synbeat_cloud_dispatch_scopes(integer)','EXECUTE')
        AND has_function_privilege(current_user,'public.synbeat_schedule_scopes(integer)','EXECUTE')
        AND has_function_privilege(current_user,'public.synbeat_schedule_scopes(integer,boolean)','EXECUTE')
        AND has_function_privilege(current_user,'public.synbeat_workflow_scopes(integer)','EXECUTE')
        AND has_function_privilege(current_user,'public.synbeat_claim_external_events(integer,uuid)','EXECUTE')
        AND has_function_privilege(current_user,'public.synbeat_finish_external_event(uuid,uuid,boolean)','EXECUTE')) AS permitted`,[postgresBusinessTables])
    if(result.rows[0].table_access||!result.rows[0].permitted) throw new Error('Execution maintenance requires a dedicated function-only role.')
    return new PostgresExecutionMaintenance(pool)
  }
  async recoverExpired(limit=100):Promise<number> {integer(limit,1,200);return (await this.pool.query('SELECT public.synbeat_recover_execution_leases($1)+public.synbeat_recover_native_tasks($1) AS changed',[limit])).rows[0].changed}
  /** Compares the computers counted as online with their fresh heartbeats and raises a device.changed event for each that came or went. */
  async sweepDevicePresence():Promise<number>{return (await this.pool.query('SELECT public.synbeat_sweep_device_presence() AS changed')).rows[0].changed as number}
  async claimFileCleanup(limit=20):Promise<Array<{ref:string;token:string}>>{integer(limit,1,100);return (await this.pool.query('SELECT * FROM public.synbeat_claim_file_cleanup($1)',[limit])).rows}
  async ackFileCleanup(ref:string,token:string):Promise<boolean>{return (await this.pool.query('SELECT public.synbeat_ack_file_cleanup($1,$2::uuid) AS done',[ref,token])).rows[0].done===true}
  async claimExternalEvents(limit=20):Promise<PostgresExternalEvent[]>{
    integer(limit,1,100)
    return (await this.pool.query<PostgresExternalEvent>('SELECT * FROM public.synbeat_claim_external_events($1,$2)',[limit,this.deliveryConsumer])).rows
  }
  async finishExternalEvent(id:string,receipt:string,success:boolean):Promise<boolean>{
    return (await this.pool.query('SELECT public.synbeat_finish_external_event($1,$2,$3) AS done',[id,receipt,success])).rows[0].done===true
  }
  async privateDispatchScopes(limit=32):Promise<TenantScope[]> {
    integer(limit,1,64)
    return (await this.pool.query('SELECT * FROM public.synbeat_private_dispatch_scopes($1)',[limit])).rows.map(r=>({organizationId:r.organization_id,userId:r.user_id}))
  }
  async cloudDispatchScopes(limit=32):Promise<TenantScope[]> {
    integer(limit,1,64)
    return (await this.pool.query('SELECT * FROM public.synbeat_cloud_dispatch_scopes($1)',[limit])).rows.map(r=>({organizationId:r.organization_id,userId:r.user_id}))
  }
  async scheduleScopes(limit=32,cloudAvailable=true):Promise<TenantScope[]> {
    integer(limit,1,64)
    return (await this.pool.query('SELECT * FROM public.synbeat_schedule_scopes($1,$2)',[limit,cloudAvailable])).rows.map(r=>({organizationId:r.organization_id,userId:r.user_id}))
  }
  async workflowScopes(limit=32):Promise<TenantScope[]> {
    integer(limit,1,64)
    return (await this.pool.query('SELECT * FROM public.synbeat_workflow_scopes($1)',[limit])).rows.map(r=>({organizationId:r.organization_id,userId:r.user_id}))
  }
  async recoverModelUsage(limit=100):Promise<number> {integer(limit,1,200);return (await this.pool.query('SELECT public.synbeat_recover_model_usage($1) AS changed',[limit])).rows[0].changed}
  async expireApprovals(limit=100):Promise<number> {integer(limit,1,200);return (await this.pool.query('SELECT public.synbeat_expire_execution_approvals($1) AS changed',[limit])).rows[0].changed}
  async recoverToolCalls(limit=100):Promise<number> {integer(limit,1,200);return (await this.pool.query('SELECT public.synbeat_recover_tool_calls($1) AS changed',[limit])).rows[0].changed}
  async claimEnvironments(providerKey:string,worker:string,limit=20):Promise<EnvironmentRecovery[]> {
    text(providerKey,200);text(worker,200);integer(limit,1,200)
    return (await this.pool.query('SELECT * FROM public.synbeat_claim_environment_recovery($1,$2,$3)',[providerKey,worker,limit])).rows
  }
  async transitionEnvironment(receipt:EnvironmentReceipt,action:EnvironmentAction,backend:string|null=null,reason:string|null=null):Promise<boolean> {
    return (await this.pool.query('SELECT public.synbeat_environment_transition($1,$2,$3,$4,$5) AS done',[receipt.id,receipt.token,action,backend,reason])).rows[0].done===true
  }
}
