import {isHubExecutionHarness} from '@synbeat/types'
import {randomUUID} from 'node:crypto'
import type {PoolClient} from 'pg'
import {PostgresDatabase,type TenantScope} from './client.js'
import {assertUsableModel} from './executionAuthorization.js'
import {assertOfficialModelAllowed} from './officialModels.js'
import type {PostgresModelService} from './models.js'

export class ExecutionSettingsError extends Error {
  constructor(readonly statusCode:404|409|422,message:string) {super(message);this.name='ExecutionSettingsError'}
}
const missing=()=>new ExecutionSettingsError(404,'会话或执行配置不存在。')
const conflict=(message='执行配置或授权版本已变化，请刷新后重新确认。')=>new ExecutionSettingsError(409,message)
const taskBusy='此会话仍有排队、执行中或正在停止的任务，请等待任务结束后再修改执行配置。'
const environmentBusy='执行环境尚未停止或清理完成，请等待环境释放后重试。'
const reviewRequired='此工作区有未确认的文件修改或中断任务，请先核对文件影响，并在来源会话中完成“检查确认”，再授权执行环境。'
const invalid=()=>new ExecutionSettingsError(422,'执行环境或模型参数无效。')
type Row=Record<string,any>
export interface PrivateExecutionSettingsPatch {
  enabled?:boolean;workspaceId?:string;readOnly?:boolean;projectMemory?:boolean;permissionMode?:'request'|'auto'|'full';networkEnabled?:boolean;
  modelSelection?:{providerId:string;model:string}|null
  device?:{grantId:string;version:number;token:string;mode:'cloud_loop'|'device_loop'}|null
}
export interface PrivateExecutionSettings {
  agent_id:string;session_id:string;workspace_id:string;enabled:boolean;version:number;consent_id:string;
  read_only:boolean;project_memory:boolean;permission_mode:'request'|'auto'|'full';network_enabled:boolean;
  provider_id:string|null;model:string|null;updated_at:string
  device_grant_id:string|null;device_grant_version:number|null;device_grant_token:string|null;device_node_epoch:string|null;device_mode:'cloud_loop'|'device_loop'|null
}
const view=(r:Row):PrivateExecutionSettings=>({agent_id:r.agent_id,session_id:r.session_id,workspace_id:r.workspace_id,enabled:r.enabled,version:r.version,
  consent_id:r.consent_id,read_only:r.read_only,project_memory:r.project_memory,permission_mode:r.permission_mode,network_enabled:r.network_enabled,
  provider_id:r.provider_id,model:r.model,updated_at:r.updated_at.toISOString(),device_grant_id:r.device_grant_id,device_grant_version:r.device_grant_version,
  device_grant_token:r.device_grant_token,device_node_epoch:r.device_node_epoch,device_mode:r.device_mode})
const id=(value:unknown)=>{if(typeof value!=='string'||!value.trim()||value.includes('\0')||value.length>200) throw invalid()}
function version(value:number) {if(!Number.isInteger(value)||value<0||value>=2147483647) throw invalid()}

/** User-owned selection only. Backend identity and filesystem paths never enter
 * this record. The session lock serializes changes with admission and dispatch. */
export class PostgresExecutionSettingsStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope,private readonly models?:PostgresModelService) {this.scope=Object.freeze({...scope})}
  private async parent(c:PoolClient,agentId:string,sessionId:string,write=false,allowClosed=false) {
    id(agentId);id(sessionId)
    await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
    const agent=(await c.query('SELECT id,harness_kind FROM public.agents WHERE id=$1 FOR SHARE',[agentId])).rows[0]
    const session=(await c.query(`SELECT * FROM public.sessions WHERE id=$1 AND agent_id=$2 AND deleted_at IS NULL FOR ${write?'UPDATE':'SHARE'}`,[sessionId,agentId])).rows[0]
    if(!agent||!session) throw missing()
    if(write&&!allowClosed&&session.closed_at) throw conflict('会话已关闭，不能重新授权执行环境。')
    return {agent,session}
  }
  private async pending(c:PoolClient,sessionId:string,workspaceId?:string) {
    return (await c.query(`SELECT DISTINCT j.id AS job_id,j.agent_id,j.session_id,a.attempt FROM public.execution_jobs j JOIN public.execution_attempts a ON a.job_id=j.id
      WHERE (j.session_id=$1 OR (j.workspace_id=$2 AND j.session_id IS NOT NULL)) AND (
        EXISTS(SELECT 1 FROM public.execution_tool_calls t WHERE t.job_id=j.id AND t.attempt=a.attempt AND t.modifies AND t.result->>'status'='uncertain')
        OR (j.state='interrupted' AND j.authorization_snapshot ? 'deviceNodeId' AND a.started_at IS NOT NULL))
        AND NOT EXISTS(SELECT 1 FROM public.execution_review_acknowledgements r WHERE r.job_id=j.id AND r.attempt=a.attempt)
      ORDER BY j.id,a.attempt LIMIT 101`,[sessionId,workspaceId??null])).rows as {job_id:string;agent_id:string;session_id:string;attempt:number}[]
  }
  private async idle(c:PoolClient,sessionId:string,workspaceId:string) {
    if((await c.query(`SELECT 1 FROM public.execution_jobs WHERE session_id=$1 AND state IN ('queued','leased','running','retry_wait','cancel_requested') LIMIT 1`,[sessionId])).rowCount) throw conflict(taskBusy)
    if((await c.query(`SELECT 1 FROM public.execution_environments WHERE session_id=$1 AND state NOT IN ('destroyed','idle') LIMIT 1`,[sessionId])).rowCount) throw conflict(environmentBusy)
    if((await this.pending(c,sessionId,workspaceId)).length) throw conflict(reviewRequired)
  }
  /** New conversations use the Agent's own workspace and model binding.
   * Session overrides are deliberately never consulted. Call with a transaction-bound store. */
  async initializeAgentEnvironment(agentId:string,sessionId:string,networkAvailable=false) {
    return this.database.withScope(this.scope,async c=> {
      await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
      if((await c.query('SELECT 1 FROM public.session_execution_settings WHERE session_id=$1',[sessionId])).rowCount)return
      const agent=(await c.query('SELECT workspace_id,harness_kind FROM public.agents WHERE id=$1 FOR SHARE',[agentId])).rows[0]
      if(!agent)throw missing()
      if(!isHubExecutionHarness(agent.harness_kind))return
      // An explicitly bound native runtime must never silently become cloud execution.
      if((await c.query('SELECT 1 FROM public.agent_runtime_bindings WHERE agent_id=$1 AND connection_id IS NOT NULL',[agentId])).rowCount)return
      await c.query('SAVEPOINT initialize_agent_environment')
      try {
        await this.update(agentId,sessionId,0,{enabled:true,workspaceId:agent.workspace_id,
          readOnly:false,projectMemory:false,permissionMode:'request',networkEnabled:networkAvailable})
      } catch(error) {
        await c.query('ROLLBACK TO SAVEPOINT initialize_agent_environment')
        if(!(error instanceof ExecutionSettingsError))throw error
      } finally { await c.query('RELEASE SAVEPOINT initialize_agent_environment') }
    })
  }
  /** A delegated session has a fixed workspace and no environment picker. On
   * first open, materialize the same defaults as a new private conversation.
   * Older delegations with no settings take this path as well. */
  async open(agentId:string,sessionId:string,networkAvailable:boolean) {
    return this.database.transaction(this.scope,async db=>{
      const repo=new PostgresExecutionSettingsStore(db,this.scope,this.models)
      const needsDefaults=await db.withScope(this.scope,async c=>(await c.query(`SELECT 1 FROM public.work_assistant_delegations d
        JOIN public.sessions s ON s.id=d.session_id AND s.agent_id=d.agent_id
        WHERE d.session_id=$1 AND d.agent_id=$2 AND s.closed_at IS NULL AND s.deleted_at IS NULL AND d.submitted_at IS NULL
          AND NOT EXISTS(SELECT 1 FROM public.session_execution_settings WHERE session_id=s.id)
          AND public.synbeat_delegation_session_active(s.id)`,[sessionId,agentId])).rowCount)
      if(needsDefaults)await repo.initializeAgentEnvironment(agentId,sessionId,networkAvailable)
      return repo.get(agentId,sessionId)
    })
  }
  async get(agentId:string,sessionId:string) {
    return this.database.withScope(this.scope,async c=> {
      const {agent,session}=await this.parent(c,agentId,sessionId)
      const row=(await c.query('SELECT * FROM public.session_execution_settings WHERE session_id=$1',[sessionId])).rows[0]
      const reviews=await this.pending(c,sessionId,session.workspace_id)
      const agentBinding=(await c.query('SELECT provider_id,model FROM public.agent_model_bindings WHERE agent_id=$1',[agentId])).rows[0]
      const modelOverridden=Boolean(row?.provider_id)
      const model=modelOverridden?row:agentBinding
      const workspaces=(await c.query("SELECT id,name FROM public.workspaces WHERE visibility='personal' AND status='active' ORDER BY name,id LIMIT 201")).rows as {id:string;name:string}[]
      const workspace=(await c.query('SELECT name FROM public.workspaces WHERE id=$1',[session.workspace_id])).rows[0]
      const devices=(await c.query(`SELECT g.*,n.name AS device_name,n.heartbeat_at>clock_timestamp()-interval '45 seconds' AS online,
        n.cloud_tool_heartbeat_at>clock_timestamp()-interval '15 seconds' AS cloud_tools_online,
        g.enabled AND g.node_epoch=n.epoch AND n.revoked_at IS NULL AND n.membership_version=m.access_version AND n.user_token_version=u.token_version AS usable
        FROM public.device_workspace_grants g JOIN public.execution_devices n ON n.id=g.node_id
        JOIN public.memberships m ON m.organization_id=n.organization_id AND m.user_id=n.user_id JOIN public.users u ON u.id=n.user_id
        WHERE g.agent_id=$1 AND g.workspace_ref NOT LIKE 'native-project:%' ORDER BY (g.id=$2) DESC NULLS LAST,g.id LIMIT 201`,[agentId,row?.device_grant_id??null])).rows
      const selected=devices.find(g=>g.id===row?.device_grant_id)
      const deviceBinding=selected?{node_id:selected.node_id as string,device_name:selected.device_name as string,workspace_ref:selected.workspace_ref as string,
        workspace_name:selected.workspace_name as string,online:Boolean(selected.online&&selected.usable&&selected.version===row.device_grant_version&&selected.grant_id===row.device_grant_token&&selected.node_epoch===row.device_node_epoch)}:null
      return {settings:row?view(row):null,workspace_id:session.workspace_id as string,closed:Boolean(session.closed_at),cloudDeviceOnline:Boolean(selected?.cloud_tools_online),
        deviceBinding,deviceWorkspaces:devices.slice(0,200).map(g=>({id:g.id as string,agent_id:g.agent_id as string,device_id:g.node_id as string,device_name:g.device_name as string,
          workspace_id:g.workspace_ref as string,workspace_name:g.workspace_name as string,read_only:g.read_only as boolean,project_memory:g.project_memory as boolean,
          file_access:g.file_access as boolean,version:g.version as number,grant_id:g.grant_id as string,usable:Boolean(g.usable),online:Boolean(g.online&&g.usable),native_dsh:false})),moreDeviceWorkspaces:devices.length>200,
        workspace_name:(workspace?.name??'云端项目') as string,workspaces:workspaces.slice(0,200),more_workspaces:workspaces.length>200,
        harness_kind:agent.harness_kind as string,model:{provider_id:(model?.provider_id??null) as string|null,model:(model?.model??null) as string|null},
        modelOverridden,agentModel:{provider_id:(agentBinding?.provider_id??null) as string|null,model:(agentBinding?.model??null) as string|null},
        reviews:reviews.slice(0,100),more_reviews:reviews.length>100}
    })
  }
  /** Admission needs the selected target, not the settings dialog's inventories
   * or review history. Enqueue independently rechecks the grant in its transaction. */
  async getSelection(agentId:string,sessionId:string) {
    return this.database.withScope(this.scope,async c=>{
      await this.parent(c,agentId,sessionId)
      const row=(await c.query(`SELECT s.*,n.cloud_tool_heartbeat_at>clock_timestamp()-interval '15 seconds' AS cloud_tools_online
        FROM public.session_execution_settings s
        LEFT JOIN public.device_workspace_grants g ON g.id=s.device_grant_id
        LEFT JOIN public.execution_devices n ON n.id=g.node_id
        WHERE s.session_id=$1`,[sessionId])).rows[0]
      return {settings:row?view(row):null,cloudDeviceOnline:Boolean(row?.cloud_tools_online)}
    })
  }
  async setPermissionMode(agentId:string,sessionId:string,expectedVersion:number,mode:'request'|'auto'|'full',expectedConsentId:string,networkAvailable:boolean):Promise<PrivateExecutionSettings> {
    version(expectedVersion);id(expectedConsentId)
    if(!['request','auto','full'].includes(mode))throw invalid()
    return this.database.withScope(this.scope,async c=>{
      await this.parent(c,agentId,sessionId,true)
      const old=(await c.query('SELECT * FROM public.session_execution_settings WHERE session_id=$1 FOR UPDATE',[sessionId])).rows[0]
      if(!old?.enabled||old.version!==expectedVersion||old.consent_id!==expectedConsentId)throw conflict()
      if(old.read_only&&mode!=='request')throw invalid()
      if(!old.device_grant_id&&mode==='auto')throw invalid()
      if(old.device_grant_id){
        const grant=(await c.query(`SELECT g.read_only FROM public.device_workspace_grants g
          JOIN public.execution_devices n ON n.id=g.node_id
          JOIN public.memberships m ON m.organization_id=n.organization_id AND m.user_id=n.user_id
          JOIN public.users u ON u.id=n.user_id
          WHERE g.id=$1 AND g.agent_id=$2 AND g.workspace_ref NOT LIKE 'native-project:%' AND g.enabled AND g.version=$3 AND g.grant_id=$4 AND g.node_epoch=$5
          AND n.epoch=g.node_epoch AND n.revoked_at IS NULL AND n.membership_version=m.access_version
          AND n.user_token_version=u.token_version FOR SHARE OF g,n`,
          [old.device_grant_id,agentId,old.device_grant_version,old.device_grant_token,old.device_node_epoch])).rows[0]
        if(!grant)throw conflict()
        if(grant.read_only&&mode!=='request')throw invalid()
      }
      if(mode!=='full')await c.query(`UPDATE public.execution_approvals SET status='cancelled',decided_by=NULL,
        decision_reason='permission_policy_changed' WHERE session_id=$1 AND room_id IS NULL
        AND status='approved' AND decision_reason='owner_full_access_policy'`,[sessionId])
      return view((await c.query(`UPDATE public.session_execution_settings SET permission_mode=$2,
        network_enabled=network_enabled OR ($3 AND NOT read_only AND device_grant_id IS NULL),version=version+1,updated_at=clock_timestamp()
        WHERE session_id=$1 RETURNING *`,[sessionId,mode,networkAvailable])).rows[0])
    })
  }
  async update(agentId:string,sessionId:string,expectedVersion:number,input:PrivateExecutionSettingsPatch,expectedConsentId?:string):Promise<PrivateExecutionSettings> {
    version(expectedVersion);input=structuredClone(input)
    if(!input||!Object.keys(input).length||Object.keys(input).some(k=>!['enabled','workspaceId','readOnly','projectMemory','permissionMode','networkEnabled','modelSelection','device'].includes(k))) throw invalid()
    if(input.device!==undefined&&input.device!==null){
      if(Object.keys(input.device).some(k=>!['grantId','version','token','mode'].includes(k))||!['cloud_loop','device_loop'].includes(input.device.mode))throw invalid()
      for(const value of [input.device.grantId,input.device.token])if(!/^[a-f0-9-]{36}$/i.test(value))throw invalid()
      version(input.device.version);if(input.device.version<1||input.enabled!==true||input.workspaceId!==undefined||input.readOnly!==undefined||input.projectMemory!==undefined||input.networkEnabled!==undefined)throw invalid()
    }
    for(const key of ['enabled','readOnly','projectMemory','networkEnabled'] as const) if(input[key]!==undefined&&typeof input[key]!=='boolean') throw invalid()
    if(input.workspaceId!==undefined) id(input.workspaceId)
    if(input.permissionMode!==undefined&&!['request','auto','full'].includes(input.permissionMode)) throw invalid()
    if(expectedConsentId!==undefined) id(expectedConsentId)
    let selection:{providerId:string;providerOrganizationId:string;model:string}|null|undefined
    if(input.modelSelection===null) selection=null
    else if(input.modelSelection!==undefined) {
      if(!this.models||Object.keys(input.modelSelection).some(k=>!['providerId','model'].includes(k))) throw invalid()
      id(input.modelSelection.providerId)
      const model=input.modelSelection.model
      if(typeof model!=='string'||!model.trim()||Buffer.byteLength(model)>256||/[\u0000-\u001f\u007f]/.test(model)) throw invalid()
      const provider=await this.models.forScope(this.scope).get(input.modelSelection.providerId);assertUsableModel(provider,model)
      selection={providerId:provider.id,providerOrganizationId:provider.organizationId,model}
    }
    return this.database.withScope(this.scope,async c=> {
      let device:Row|undefined
      if(input.device){
        await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
        const grant=(await c.query('SELECT node_id FROM public.device_workspace_grants WHERE id=$1 AND agent_id=$2',[input.device.grantId,agentId])).rows[0]
        if(!grant)throw missing()
        const node=(await c.query(`SELECT n.* FROM public.execution_devices n JOIN public.memberships m ON m.organization_id=n.organization_id AND m.user_id=n.user_id
          JOIN public.users u ON u.id=n.user_id WHERE n.id=$1 AND n.revoked_at IS NULL AND n.membership_version=m.access_version AND n.user_token_version=u.token_version FOR UPDATE OF n`,[grant.node_id])).rows[0]
        device=(await c.query("SELECT * FROM public.device_workspace_grants WHERE id=$1 AND agent_id=$2 AND enabled AND workspace_ref NOT LIKE 'native-project:%' FOR SHARE",[input.device.grantId,agentId])).rows[0]
        if(!node||!device||device.node_epoch!==node.epoch||device.version!==input.device.version||device.grant_id!==input.device.token)throw conflict()
        await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337964))',[this.scope.organizationId+':'+agentId])
        if((await c.query('SELECT public.synbeat_agent_uses_native($1) AS native,public.synbeat_agent_source_busy($1) AS busy',[agentId])).rows.some(r=>r.native||r.busy))throw conflict('智能体仍绑定原生运行时或有未结束的任务，请先释放原执行环境再切换设备。')
      }
      const {agent,session}=await this.parent(c,agentId,sessionId,true,input.enabled===false)
      const old=(await c.query('SELECT * FROM public.session_execution_settings WHERE session_id=$1',[sessionId])).rows[0]
      if((old?.version??0)!==expectedVersion||expectedConsentId!==undefined&&(!old?.enabled||old.consent_id!==expectedConsentId)) throw conflict()
      if(selection) {
        await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1937337958))',[selection.providerOrganizationId])
        await assertOfficialModelAllowed(c,selection.providerOrganizationId,selection.providerId,selection.model)
      }
      const enabled=input.enabled??old?.enabled??false,workspace=input.workspaceId??old?.workspace_id??session.workspace_id
      const deviceId=input.device===undefined?old?.device_grant_id??null:device?.id??null
      if(deviceId&&!device&&Object.entries(input).some(([key,value])=>value!==undefined&&key!=='modelSelection'&&!(key==='enabled'&&input.enabled===false)))throw conflict('会话当前使用设备环境，请重新确认设备授权或显式切换到云端沙箱。')
      const readOnly=device?.read_only??input.readOnly??old?.read_only??true,projectMemory=device?.project_memory??input.projectMemory??old?.project_memory??false
      const network=device?false:input.networkEnabled??(readOnly?false:old?.network_enabled??false)
      const changed=!old||input.device!==undefined||old.workspace_id!==workspace||old.read_only!==readOnly||old.project_memory!==projectMemory||old.network_enabled!==network||enabled&&!old.enabled
      const mode=input.permissionMode??(readOnly||changed?'request':old?.permission_mode??'request')
      if(!device&&!old?.device_grant_id&&mode==='auto')throw invalid()
      if(readOnly&&(mode!=='request'||network)) throw invalid()
      if(enabled&&!isHubExecutionHarness(agent.harness_kind)) throw invalid()
      if(input.enabled!==false) await this.idle(c,sessionId,workspace)
      if(!(await c.query("SELECT 1 FROM public.workspaces WHERE id=$1 AND visibility='personal' AND (NOT $2::boolean OR status='active') FOR SHARE",[workspace,enabled])).rowCount) throw missing()
      // Revocation is always available, even while waiting for tool review or
      // cleanup. In-flight work remains cancelling until its stop is confirmed.
      if(input.enabled===false) {
        await c.query("SELECT id FROM public.execution_jobs WHERE session_id=$1 AND state IN ('queued','leased','running','retry_wait','cancel_requested') ORDER BY id FOR UPDATE",[sessionId])
        await c.query(`UPDATE public.execution_attempts a SET state='cancelled',ended_at=clock_timestamp(),failure_code='environment_revoked'
          FROM public.execution_jobs j WHERE j.id=a.job_id AND j.session_id=$1 AND j.attempt=a.attempt AND a.ended_at IS NULL
          AND j.state IN ('queued','leased','retry_wait')`,[sessionId])
        await c.query(`UPDATE public.execution_jobs SET state=CASE WHEN state IN ('running','cancel_requested') THEN 'cancel_requested' ELSE 'cancelled' END,
          ended_at=CASE WHEN state IN ('running','cancel_requested') THEN NULL ELSE clock_timestamp() END,
          lease_owner=CASE WHEN state IN ('running','cancel_requested') THEN lease_owner ELSE NULL END,
          lease_token_hash=CASE WHEN state IN ('running','cancel_requested') THEN lease_token_hash ELSE NULL END,
          lease_expires_at=CASE WHEN state IN ('running','cancel_requested') THEN lease_expires_at ELSE NULL END,
          failure_code='environment_revoked',version=version+1,updated_at=clock_timestamp()
          WHERE session_id=$1 AND state IN ('queued','leased','running','retry_wait','cancel_requested')`,[sessionId])
      }
      const providerId=selection===undefined?old?.provider_id??null:selection?.providerId??null
      const providerOrg=selection===undefined?old?.provider_organization_id??null:selection?.providerOrganizationId??null
      const model=selection===undefined?old?.model??null:selection?.model??null
      const row=(await c.query(`INSERT INTO public.session_execution_settings(organization_id,user_id,agent_id,session_id,workspace_id,enabled,consent_id,version,
        read_only,project_memory,permission_mode,network_enabled,provider_id,provider_organization_id,model,device_grant_id,device_grant_version,device_grant_token,device_node_epoch,device_mode)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
        ON CONFLICT(session_id) DO UPDATE SET workspace_id=EXCLUDED.workspace_id,enabled=EXCLUDED.enabled,consent_id=EXCLUDED.consent_id,version=EXCLUDED.version,
          read_only=EXCLUDED.read_only,project_memory=EXCLUDED.project_memory,permission_mode=EXCLUDED.permission_mode,network_enabled=EXCLUDED.network_enabled,
          provider_id=EXCLUDED.provider_id,provider_organization_id=EXCLUDED.provider_organization_id,model=EXCLUDED.model,
          device_grant_id=EXCLUDED.device_grant_id,device_grant_version=EXCLUDED.device_grant_version,device_grant_token=EXCLUDED.device_grant_token,
          device_node_epoch=EXCLUDED.device_node_epoch,device_mode=EXCLUDED.device_mode,updated_at=clock_timestamp() RETURNING *`,
      [this.scope.organizationId,this.scope.userId,agentId,sessionId,workspace,enabled,randomUUID(),expectedVersion+1,readOnly,projectMemory,mode,network,providerId,providerOrg,model,
        deviceId,device?.version??(deviceId?old?.device_grant_version:null),device?.grant_id??(deviceId?old?.device_grant_token:null),
        device?.node_epoch??(deviceId?old?.device_node_epoch:null),input.device?.mode??(deviceId?old?.device_mode:null)])).rows[0]
      if(session.workspace_id!==workspace) await c.query('UPDATE public.sessions SET workspace_id=$2,version=version+1 WHERE id=$1',[sessionId,workspace])
      return view(row)
    })
  }
  async acknowledgeReview(agentId:string,sessionId:string,jobId:string,attempt:number,expectedVersion:number,deviceProcessStopped=false) {
    id(jobId);version(expectedVersion);if(!Number.isInteger(attempt)||attempt<1||attempt>10) throw invalid()
    return this.database.withScope(this.scope,async c=> {
      await this.parent(c,agentId,sessionId,true,true)
      const settings=(await c.query('SELECT version FROM public.session_execution_settings WHERE session_id=$1',[sessionId])).rows[0]
      if((settings?.version??0)!==expectedVersion) throw conflict()
      const job=(await c.query('SELECT * FROM public.execution_jobs WHERE id=$1 AND session_id=$2 FOR UPDATE',[jobId,sessionId])).rows[0]
      if(!job) throw missing()
      if(!['completed','failed','cancelled','interrupted'].includes(job.state)) throw conflict(taskBusy)
      if((await c.query(`SELECT 1 FROM public.execution_environment_bindings b JOIN public.execution_environments e ON e.id=b.environment_id
          WHERE b.job_id=$1 AND b.attempt=$2 AND e.state<>'destroyed' LIMIT 1`,[jobId,attempt])).rowCount) throw conflict(environmentBusy)
      const deviceReview=job.state==='interrupted'&&job.authorization_snapshot.deviceNodeId&&(await c.query('SELECT 1 FROM public.execution_attempts WHERE job_id=$1 AND attempt=$2 AND started_at IS NOT NULL',[jobId,attempt])).rowCount
      if(deviceReview&&deviceProcessStopped!==true)throw new ExecutionSettingsError(422,'请先确认设备上的任务进程已经停止，并核对文件影响。')
      if(!deviceReview&&!(await c.query("SELECT 1 FROM public.execution_tool_calls WHERE job_id=$1 AND attempt=$2 AND modifies AND result->>'status'='uncertain' LIMIT 1",[jobId,attempt])).rowCount) throw missing()
      await c.query(`INSERT INTO public.execution_review_acknowledgements(organization_id,user_id,job_id,attempt) VALUES($1,$2,$3,$4)
        ON CONFLICT(job_id,attempt) DO NOTHING`,[this.scope.organizationId,this.scope.userId,jobId,attempt])
      return {job_id:jobId,attempt,acknowledged:true}
    })
  }
}
