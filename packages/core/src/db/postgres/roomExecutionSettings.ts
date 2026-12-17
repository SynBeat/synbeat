import {isHubExecutionHarness} from '@synbeat/types'
import {randomUUID} from 'node:crypto'
import type {PoolClient} from 'pg'
import {PostgresDatabase,type TenantScope} from './client.js'
import {ExecutionSettingsError} from './executionSettings.js'
import {assertUsableModel} from './executionAuthorization.js'
import {assertOfficialModelAllowed} from './officialModels.js'
import type {PostgresModelService} from './models.js'

const missing=()=>new ExecutionSettingsError(404,'群聊或智能体不存在，或无权访问。')
const conflict=()=>new ExecutionSettingsError(409,'群执行授权已变化，请刷新后重试。')
const invalid=()=>new ExecutionSettingsError(422,'群执行参数无效。')
const id=(v:unknown)=>{if(typeof v!=='string'||!v.trim()||v.includes('\0')||v.length>200)throw invalid()}
type Row=Record<string,any>
type RoomExecutionUpdate={version:number;member_grant_id:string;enabled:boolean;read_only:boolean;permission_mode:'request'|'full';network_enabled?:boolean}

/** Shared lock order for human room execution settings, projection and control. */
export async function roomExecutionAccess(c:PoolClient,scope:TenantScope,room:string,write=false,agent?:string) {
  id(room);if(agent!==undefined)id(agent)
  const first=(await c.query('SELECT workspace_id FROM public.team_rooms WHERE id=$1',[room])).rows[0]
  if(!first)throw missing()
  const member=agent?(await c.query("SELECT owner_user_id FROM public.team_room_agents WHERE room_id=$1 AND agent_id=$2 AND status='active'",[room,agent])).rows[0]:null
  if(agent&&!member)throw missing()
  await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[...new Set([scope.userId,...(member?[member.owner_user_id]:[])])]])
  await c.query(`SELECT ${write?'pg_advisory_xact_lock':'pg_advisory_xact_lock_shared'}(hashtextextended($1,1937337955))`,[scope.organizationId+':'+first.workspace_id])
  const access=(await c.query(`SELECT w.id,w.status,m.role FROM public.workspaces w JOIN public.workspace_members m
    ON m.workspace_id=w.id AND m.user_id=$2 AND m.status='active' WHERE w.id=$1 AND w.visibility='members'`,[first.workspace_id,scope.userId])).rows[0]
  if(!access||write&&access.role==='viewer')throw missing()
  await c.query("SELECT set_config('synbeat.workspace_id',$1,true),set_config('synbeat.workspace_role',$2,true)",[access.id,access.role])
  if(!agent)return {workspace:access,member:null}
  const current=(await c.query(`SELECT a.*,m.access_version AS owner_epoch FROM public.team_room_agents a
    JOIN public.workspace_members w ON w.organization_id=a.organization_id AND w.workspace_id=a.workspace_id AND w.user_id=a.owner_user_id
    JOIN public.memberships m ON m.organization_id=w.organization_id AND m.user_id=w.user_id JOIN public.users u ON u.id=m.user_id
    WHERE a.room_id=$1 AND a.agent_id=$2 AND a.status='active' AND w.status='active' AND w.role<>'viewer'
      AND m.status='active' AND u.status='active' AND w.membership_version=m.access_version`,[room,agent])).rows[0]
  if(!current)throw missing()
  return {workspace:access,member:current}
}

export class PostgresRoomExecutionSettingsStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope,private readonly models?:PostgresModelService){this.scope=Object.freeze({...scope})}
  private async binding(c:PoolClient,owner:number,agent:string) {
    // Called only after the room/owner membership was verified and locked.
    await c.query("SELECT set_config('synbeat.user_id',$1,true)",[String(owner)])
    try{return (await c.query('SELECT b.binding_id,b.version,b.provider_id,b.model,a.harness_kind FROM public.agent_model_bindings b JOIN public.agents a ON a.id=b.agent_id WHERE b.agent_id=$1',[agent])).rows[0]}
    finally{await c.query("SELECT set_config('synbeat.user_id',$1,true)",[String(this.scope.userId)])}
  }
  private view(row:Row|undefined,member:Row,binding:Row|undefined,active:boolean) {
    const ready=active&&row?.enabled===true&&row.member_grant_id===member.grant_id&&row.owner_epoch===member.owner_epoch
      &&row.model_binding_id===binding?.binding_id&&row.model_binding_version===binding?.version
    return {room_id:member.room_id as string,agent_id:member.agent_id as string,workspace_id:member.workspace_id as string,
      can_configure:member.owner_user_id===this.scope.userId,enabled:row?.enabled===true,ready:Boolean(ready),version:(row?.version??0) as number,
      consent_id:(row?.consent_id??null) as string|null,read_only:(row?.read_only??true) as boolean,network_enabled:(row?.network_enabled??false) as boolean,
      permission_mode:(row?.permission_mode??'request') as 'request'|'full',member_grant_id:member.grant_id as string,
      model_configured:Boolean(binding),updated_at:row?.updated_at?.toISOString()??null}
  }
  get(room:string,agent:string){return this.database.withScope(this.scope,async c=>{
    const {workspace,member}=await roomExecutionAccess(c,this.scope,room,false,agent)
    const row=(await c.query('SELECT * FROM public.room_execution_settings WHERE room_id=$1 AND agent_id=$2',[room,agent])).rows[0]
    return this.view(row,member!,await this.binding(c,member!.owner_user_id,agent),workspace.status==='active')
  })}
  update(room:string,agent:string,input:RoomExecutionUpdate) {
    input=structuredClone(input)
    if(input.network_enabled!==undefined&&typeof input.network_enabled!=='boolean'||input.read_only&&input.network_enabled)throw invalid()
    if(!input||!Number.isInteger(input.version)||input.version<0||input.version>=2147483646||typeof input.enabled!=='boolean'||typeof input.read_only!=='boolean'
      ||!['request','full'].includes(input.permission_mode)||input.read_only&&input.permission_mode!=='request')throw invalid()
    id(input.member_grant_id)
    return this.database.withScope(this.scope,c=>this.save(c,room,agent,input))
  }
  /** Membership creation and the owner's initial consent share one transaction. */
  authorizeOnJoin(c:PoolClient,room:string,agent:string,grantId:string,consent:true | import('@synbeat/types').RoomExecutionPermissions=true){
    const permissions=consent===true ? {read_only:false,permission_mode:'request' as const,network_enabled:false} : consent
    if(permissions.read_only && (permissions.permission_mode!=='request' || permissions.network_enabled))throw invalid()
    return this.save(c,room,agent,{...permissions,version:0,member_grant_id:grantId,enabled:true})
  }
  private async save(c:PoolClient,room:string,agent:string,input:RoomExecutionUpdate){
      const {workspace,member}=await roomExecutionAccess(c,this.scope,room,true,agent)
      if(member!.owner_user_id!==this.scope.userId)throw missing()
      const old=(await c.query('SELECT * FROM public.room_execution_settings WHERE room_id=$1 AND agent_id=$2',[room,agent])).rows[0]
      if((old?.version??0)!==input.version||member!.grant_id!==input.member_grant_id)throw conflict()
      const binding=await this.binding(c,this.scope.userId,agent)
      if(input.enabled){
        if(workspace.status!=='active'||!binding||!isHubExecutionHarness(binding.harness_kind)||!this.models)throw new ExecutionSettingsError(409,'请先给智能体配置可用的云端模型。')
        const provider=await this.models.forScope(this.scope).get(binding.provider_id)
        assertUsableModel(provider,binding.model)
        await assertOfficialModelAllowed(c,provider.organizationId,binding.provider_id,binding.model)
      }
      if(!binding&&!old)throw new ExecutionSettingsError(409,'请先给智能体配置模型。')
      // An approval preference does not revoke the owner's unchanged workspace
      // grant. Network newly enabled here is available to the next prepared run.
      if(old?.enabled&&input.enabled&&old.member_grant_id===member!.grant_id&&old.owner_epoch===member!.owner_epoch
        &&old.model_binding_id===binding?.binding_id&&old.model_binding_version===binding?.version
        &&old.read_only===input.read_only&&!(old.network_enabled&&input.network_enabled===false)){
        if(input.permission_mode!=='full')await c.query(`UPDATE public.execution_approvals SET status='cancelled',decided_by=NULL,
          decision_reason='permission_policy_changed' WHERE room_id=$1 AND agent_id=$2
          AND status='approved' AND decision_reason='owner_full_access_policy'`,[room,agent])
        const row=(await c.query(`UPDATE public.room_execution_settings SET permission_mode=$3,
          network_enabled=COALESCE($4,network_enabled),version=version+1,updated_at=clock_timestamp()
          WHERE room_id=$1 AND agent_id=$2 RETURNING *`,[room,agent,input.permission_mode,input.network_enabled??null])).rows[0]
        return this.view(row,member!,binding,workspace.status==='active')
      }
      const row=(await c.query(`INSERT INTO public.room_execution_settings(organization_id,room_id,workspace_id,agent_id,owner_user_id,
        member_grant_id,owner_epoch,model_binding_id,model_binding_version,enabled,consent_id,version,read_only,permission_mode,network_enabled)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
        ON CONFLICT(organization_id,room_id,agent_id) DO UPDATE SET member_grant_id=EXCLUDED.member_grant_id,owner_epoch=EXCLUDED.owner_epoch,
          model_binding_id=EXCLUDED.model_binding_id,model_binding_version=EXCLUDED.model_binding_version,enabled=EXCLUDED.enabled,
          consent_id=EXCLUDED.consent_id,version=EXCLUDED.version,read_only=EXCLUDED.read_only,permission_mode=EXCLUDED.permission_mode,network_enabled=EXCLUDED.network_enabled,updated_at=clock_timestamp() RETURNING *`,
      [this.scope.organizationId,room,workspace.id,agent,this.scope.userId,member!.grant_id,member!.owner_epoch,binding?.binding_id??old.model_binding_id,
        binding?.version??old.model_binding_version,input.enabled,randomUUID(),input.version+1,input.read_only,input.permission_mode,input.read_only?false:input.network_enabled??old?.network_enabled??false])).rows[0]
      // Cancellation is part of consent rotation. A progress writer can notice
      // revocation before the heartbeat; it must still see a stop request and
      // acknowledge shutdown instead of leaving a stale running status.
      await c.query('SELECT public.synbeat_revoke_room_executions($1,$2)',[room,agent])
      return this.view(row,member!,binding,workspace.status==='active')
  }
}
export type RoomExecutionSettings=Awaited<ReturnType<PostgresRoomExecutionSettingsStore['get']>>
