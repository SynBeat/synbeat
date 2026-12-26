import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import type {PoolClient} from 'pg'
import {desktopNodeCapabilities,type ExecutionDeviceList} from '@synbeat/types'
import {PostgresDatabase,type TenantScope} from './client.js'

export class DeviceStoreError extends Error {
  constructor(readonly statusCode:403|404|409|422,message:string){super(message);this.name='DeviceStoreError'}
}
const invalid=()=>new DeviceStoreError(422,'设备或空间授权参数无效。')
const missing=()=>new DeviceStoreError(404,'设备或空间授权不存在。')
const stale=()=>new DeviceStoreError(409,'设备或空间授权已变化，请重新确认。')
const digest=(token:string)=>createHash('sha256').update(token).digest('hex')
const uuid=(value:unknown):value is string=>typeof value==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)
const label=(value:unknown,max:number):value is string=>typeof value==='string'&&Boolean(value.trim())&&value.length<=max&&!/[\x00-\x1f]/.test(value)
type Row=Record<string,any>
export interface DeviceCredential {nodeId:string;epoch:string;token:string}
/** A device that has been authenticated inside the caller's transaction. */
export type AuthenticatedDevice={id:string;epoch:string;capabilities:Record<string,unknown>}

/** This registry authenticates device requests; registration alone grants no execution. */
export class PostgresDeviceStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope})}
  private transaction<T>(work:(c:PoolClient)=>Promise<T>){return this.database.withScope(this.scope,async c=>{
    await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
    return work(c)
  })}
  private async node(c:PoolClient,id:string){
    if(!uuid(id))throw invalid()
    const row=(await c.query('SELECT * FROM public.execution_devices WHERE id=$1 FOR UPDATE',[id])).rows[0]
    if(!row)throw missing();return row
  }
  /** Internal composition port: caller must use this owner's scoped transaction and identity locks. */
  async authenticate(c:PoolClient,credential:DeviceCredential){
    if(!uuid(credential.nodeId)||!uuid(credential.epoch)||typeof credential.token!=='string'||credential.token.length!==43)throw new DeviceStoreError(403,'设备授权已失效。')
    const row=(await c.query('SELECT * FROM public.execution_devices WHERE id=$1 FOR UPDATE',[credential.nodeId])).rows[0]
    const expected=Buffer.from(row?.token_hash??'0'.repeat(64),'hex'),actual=Buffer.from(digest(credential.token),'hex')
    if(!timingSafeEqual(expected,actual)||!row||row.revoked_at||row.epoch!==credential.epoch)throw new DeviceStoreError(403,'设备授权已失效。')
    const authority=(await c.query(`SELECT m.access_version AS version,u.token_version FROM public.memberships m JOIN public.users u ON u.id=m.user_id
      WHERE m.organization_id=$1 AND m.user_id=$2 AND m.status='active' AND u.status='active'`,[this.scope.organizationId,this.scope.userId])).rows[0]
    if(!authority||authority.version!==row.membership_version||authority.token_version!==row.user_token_version)throw new DeviceStoreError(403,'设备授权已失效，请重新连接。')
    return row
  }
  register(deviceId:string,name:string,capabilities:unknown){
    if(!/^desktop-[a-f0-9-]{36}$/.test(deviceId)||!uuid(deviceId.slice(8))||!label(name,80))throw invalid()
    const caps=capabilities as Record<string,unknown>|null
    if(!caps||!['win32','darwin'].includes(String(caps.platform))||!Array.isArray(caps.harnesses)||caps.harnesses.length>16||caps.harnesses.some(item=>typeof item!=='string'))throw invalid()
    let expected:ReturnType<typeof desktopNodeCapabilities>
    try{expected=desktopNodeCapabilities(caps.harnesses as string[],caps.platform as 'win32'|'darwin',caps.privateTaskControl===1,caps.remoteToolExecution===1,caps.deviceFiles===1,caps.localExecutionConsent==='accepted')}catch{throw invalid()}
    if(!isDeepStrictEqual(expected,caps))throw invalid()
    return this.transaction(async c=>{
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337963))',[`${this.scope.organizationId}:${this.scope.userId}:${deviceId}`])
      const id=randomUUID(),epoch=randomUUID(),token=randomBytes(32).toString('base64url')
      const authority=(await c.query('SELECT m.access_version AS version,u.token_version FROM public.memberships m JOIN public.users u ON u.id=m.user_id WHERE m.organization_id=$1 AND m.user_id=$2',[this.scope.organizationId,this.scope.userId])).rows[0]
      // A change of account authority ends persisted consent, even on the same computer.
      const previous=(await c.query('SELECT id,membership_version,user_token_version FROM public.execution_devices WHERE organization_id=$1 AND user_id=$2 AND device_id=$3 FOR UPDATE',[this.scope.organizationId,this.scope.userId,deviceId])).rows[0]
      if(previous&&(previous.membership_version!==authority.version||previous.user_token_version!==authority.token_version))await this.disableFolders(c,previous.id)
      const row=(await c.query(`INSERT INTO public.execution_devices(id,organization_id,user_id,device_id,epoch,token_hash,name,capabilities,membership_version,user_token_version)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(organization_id,user_id,device_id) DO UPDATE SET
        epoch=excluded.epoch,token_hash=excluded.token_hash,name=excluded.name,capabilities=excluded.capabilities,revoked_at=NULL,heartbeat_at=clock_timestamp(),cloud_tool_heartbeat_at=NULL,
        membership_version=excluded.membership_version,user_token_version=excluded.user_token_version
        RETURNING id`,[id,this.scope.organizationId,this.scope.userId,deviceId,epoch,digest(token),name.trim(),JSON.stringify(expected),authority.version,authority.token_version])).rows[0]
      return {version:2 as const,nodeId:row.id as string,epoch,token,leaseMs:45000}
    })
  }
  /** Use this transaction for future claims/reports so revoke cannot race publication. */
  withDevice<T>(credential:DeviceCredential,work:(c:PoolClient,node:AuthenticatedDevice)=>Promise<T>){
    credential={...credential}
    return this.transaction(async c=>{const row=await this.authenticate(c,credential);return work(c,{id:row.id,epoch:row.epoch,capabilities:row.capabilities})})
  }
  heartbeat(credential:DeviceCredential){return this.withDevice(credential,(c,node)=>this.touch(c,node))}
  /** Renews the heartbeat inside a transaction that has already authenticated the device. */
  async touch(c:PoolClient,node:AuthenticatedDevice){
    const row=(await c.query('UPDATE public.execution_devices SET heartbeat_at=clock_timestamp() WHERE id=$1 RETURNING heartbeat_at',[node.id])).rows[0]
    return {heartbeat_at:row.heartbeat_at.toISOString() as string,leaseMs:45000}
  }
  revokeAuthenticated(credential:DeviceCredential){return this.withDevice(credential,async(c,node)=>{
    await c.query('UPDATE public.execution_devices SET revoked_at=clock_timestamp() WHERE id=$1',[node.id])
    return {ok:true as const}
  })}
  touchPhone(id:string,platform:'android'|'ios'|'web'){
    if(!uuid(id)||!['android','ios','web'].includes(platform))throw invalid()
    return this.transaction(async c=>{
      // Serialize the per-account retention bound with concurrent heartbeats/removals.
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337967))',[this.scope.organizationId+':'+this.scope.userId])
      await c.query(`INSERT INTO public.mobile_device_presence(organization_id,user_id,device_id,platform,membership_version,user_token_version)
        SELECT m.organization_id,m.user_id,$3,$4,m.access_version,u.token_version FROM public.memberships m JOIN public.users u ON u.id=m.user_id
        WHERE m.organization_id=$1 AND m.user_id=$2 AND m.status='active' AND u.status='active'
        ON CONFLICT(organization_id,user_id,device_id) DO UPDATE SET platform=excluded.platform,last_seen_at=clock_timestamp(),
          membership_version=excluded.membership_version,user_token_version=excluded.user_token_version`,[this.scope.organizationId,this.scope.userId,id,platform])
      await c.query(`DELETE FROM public.mobile_device_presence WHERE last_seen_at<=clock_timestamp()-interval '30 days'
        OR device_id IN (SELECT device_id FROM public.mobile_device_presence ORDER BY last_seen_at DESC,device_id OFFSET 20)`)
      return {ok:true as const}
    })
  }
  removePhone(id:string){
    if(!uuid(id))throw invalid()
    return this.transaction(async c=>{
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337967))',[this.scope.organizationId+':'+this.scope.userId])
      const row=(await c.query(`SELECT p.device_id,p.last_seen_at>clock_timestamp()-interval '90 seconds'
        AND p.membership_version=m.access_version AND p.user_token_version=u.token_version AS online
        FROM public.mobile_device_presence p JOIN public.memberships m USING(organization_id,user_id) JOIN public.users u ON u.id=p.user_id
        WHERE p.device_id=$1 FOR UPDATE OF p`,[id])).rows[0]
      if(row?.online)throw new DeviceStoreError(409,'手机仍在线，请稍后再移除记录。')
      await c.query('DELETE FROM public.mobile_device_presence WHERE device_id=$1',[id])
      return {ok:true as const}
    })
  }
  /** A single stable cursor bounds the complete roster, including workspace grants. */
  roster(limit=50,after?:string):Promise<Omit<ExecutionDeviceList,'cloud_available'>>{
    if(!Number.isInteger(limit)||limit<1||limit>200||after!==undefined&&!/^[cgp]:[0-9a-f-]{36}$/.test(after))throw invalid()
    return this.transaction(async c=>{
      const rows=(await c.query(`WITH nodes AS (
        SELECT n.*,n.revoked_at IS NULL AND n.membership_version=m.access_version AND n.user_token_version=u.token_version AS current,
          n.heartbeat_at>clock_timestamp()-interval '45 seconds' AS recent
        FROM public.execution_devices n JOIN public.memberships m USING(organization_id,user_id) JOIN public.users u ON u.id=n.user_id
      ), entries AS (
        SELECT 'c:'||n.id AS cursor,'computers' AS kind,jsonb_build_object('id',n.id,'name',n.name,'platform',n.capabilities->>'platform',
          'epoch',n.epoch,'revoked',n.revoked_at IS NOT NULL,'online',n.current AND n.recent,'last_seen_at',n.heartbeat_at) AS value FROM nodes n
        UNION ALL
        SELECT 'g:'||g.id,'grants',jsonb_build_object('id',g.id,'agent_id',g.agent_id,'device_id',n.id,'device_name',n.name,
          'workspace_id',g.workspace_ref,'workspace_name',g.workspace_name,'read_only',g.read_only,'project_memory',g.project_memory,
          'file_access',g.file_access,'online',n.current AND n.recent AND g.node_epoch=n.epoch,
          'usable',n.current AND g.node_epoch=n.epoch,'native_dsh',false,'version',g.version,'grant_id',g.grant_id)
        FROM public.device_workspace_grants g JOIN nodes n ON n.id=g.node_id WHERE g.enabled AND g.workspace_ref NOT LIKE 'native-project:%'
        UNION ALL
        SELECT 'p:'||p.device_id::text,'phones',jsonb_build_object('id',p.device_id,'platform',p.platform,'last_seen_at',p.last_seen_at,
          'online',p.last_seen_at>clock_timestamp()-interval '90 seconds' AND p.membership_version=m.access_version AND p.user_token_version=u.token_version)
        FROM public.mobile_device_presence p JOIN public.memberships m USING(organization_id,user_id) JOIN public.users u ON u.id=p.user_id
        WHERE p.last_seen_at>clock_timestamp()-interval '30 days'
      ) SELECT * FROM entries WHERE ($1::text IS NULL OR cursor>$1) ORDER BY cursor LIMIT $2`,[after??null,limit+1])).rows
      const result:Omit<ExecutionDeviceList,'cloud_available'>={computers:[],grants:[],phones:[],next_cursor:rows.length>limit?rows[limit-1].cursor:null}
      for(const row of rows.slice(0,limit)){
        if(row.kind==='computers')result.computers.push(row.value)
        else if(row.kind==='grants')result.grants.push(row.value)
        else result.phones.push(row.value)
      }
      return result
    })
  }
  list(limit=50,after?:string){
    if(!Number.isInteger(limit)||limit<1||limit>200||after!==undefined&&!uuid(after))throw invalid()
    return this.transaction(async c=>{
    const rows=(await c.query(`SELECT n.id,device_id,n.name,capabilities->>'platform' AS platform,epoch,heartbeat_at,revoked_at,
    revoked_at IS NULL AND heartbeat_at>clock_timestamp()-interval '45 seconds' AND n.membership_version=m.access_version AND n.user_token_version=u.token_version AS online
    FROM public.execution_devices n JOIN public.memberships m ON m.organization_id=n.organization_id AND m.user_id=n.user_id JOIN public.users u ON u.id=n.user_id
    WHERE ($1::text IS NULL OR n.id>$1) ORDER BY n.id LIMIT $2`,[after??null,limit+1])).rows
    return {next_cursor:rows.length>limit?rows[limit-1].id as string:null,items:rows.slice(0,limit).map(row=>({
      id:row.id as string,device_id:row.device_id as string,name:row.name as string,platform:row.platform as string,epoch:row.epoch as string,
      online:row.online as boolean,last_seen_at:row.heartbeat_at.toISOString() as string,revoked_at:row.revoked_at?.toISOString()??null,
    }))}
  })}
  private async disableFolders(c:PoolClient,node:string){
    await c.query('UPDATE public.device_workspace_grants SET enabled=false,version=version+1,grant_id=gen_random_uuid() WHERE node_id=$1 AND enabled',[node])
  }
  // Registration alone grants nothing. Only renew unchanged, still-enabled local consents.
  restoreWorkspaces(credential:DeviceCredential,items:{id:string;agent_id:string;workspace_ref:string;read_only:boolean;project_memory:boolean;file_access:boolean}[]){
    return this.withDevice(credential,async(c,node)=>{
      if(node.capabilities.remoteToolExecution!==1)throw invalid()
      const result=await c.query(`UPDATE public.device_workspace_grants g SET node_epoch=$2
        FROM jsonb_to_recordset($3::jsonb) AS local(id text,agent_id text,workspace_ref text,read_only boolean,project_memory boolean,file_access boolean)
        WHERE g.node_id=$1 AND g.enabled AND g.node_epoch<>$2 AND g.id=local.id AND g.agent_id=local.agent_id
          AND g.workspace_ref=local.workspace_ref AND g.read_only=local.read_only AND g.project_memory=local.project_memory
          AND g.file_access=local.file_access AND (NOT g.file_access OR $4::boolean)`,[node.id,node.epoch,JSON.stringify(items),node.capabilities.deviceFiles===1])
      return {restored:result.rowCount}
    })
  }
  revoke(id:string,epoch:string){
    if(!uuid(epoch))throw invalid()
    return this.transaction(async c=>{const row=await this.node(c,id);if(row.epoch!==epoch)throw stale()
      await this.disableFolders(c,id)
      await c.query('UPDATE public.execution_devices SET revoked_at=coalesce(revoked_at,clock_timestamp()) WHERE id=$1',[id])
      return {ok:true as const}
    })
  }
  private grantView(row:Row){return {id:row.id as string,agent_id:row.agent_id as string,node_id:row.node_id as string,node_epoch:row.node_epoch as string,
    device_name:row.device_name as string|undefined,online:Boolean(row.recent&&row.enabled&&row.node_epoch===row.current_epoch&&!row.revoked_at&&row.authority_current),
    workspace_ref:row.workspace_ref as string,workspace_name:row.workspace_name as string,read_only:row.read_only as boolean,project_memory:row.project_memory as boolean,
    file_access:row.file_access as boolean,enabled:row.enabled as boolean,version:row.version as number,grant_id:row.grant_id as string,
    usable:Boolean(row.enabled&&row.node_epoch===row.current_epoch&&!row.revoked_at&&row.authority_current)} }
  grants(agent:string,limit=50,after?:string){
    if(!Number.isInteger(limit)||limit<1||limit>200||after!==undefined&&!uuid(after))throw invalid()
    return this.transaction(async c=>{
    if(!(await c.query('SELECT id FROM public.agents WHERE id=$1 AND organization_id=$2 AND user_id=$3',[agent,this.scope.organizationId,this.scope.userId])).rowCount)throw missing()
    const rows=(await c.query(`SELECT g.*,n.name AS device_name,n.heartbeat_at>clock_timestamp()-interval '45 seconds' AS recent,n.epoch AS current_epoch,n.revoked_at,n.membership_version=m.access_version AND n.user_token_version=u.token_version AS authority_current
      FROM public.device_workspace_grants g JOIN public.execution_devices n ON n.id=g.node_id
      JOIN public.memberships m ON m.organization_id=n.organization_id AND m.user_id=n.user_id JOIN public.users u ON u.id=n.user_id
      WHERE g.agent_id=$1 AND g.workspace_ref NOT LIKE 'native-project:%' AND ($2::text IS NULL OR g.id>$2) ORDER BY g.id LIMIT $3`,[agent,after??null,limit+1])).rows
    return {next_cursor:rows.length>limit?rows[limit-1].id as string:null,items:rows.slice(0,limit).map(row=>this.grantView(row))}
  })}
  authorize(credential:DeviceCredential,input:{agentId:string;workspaceRef:string;workspaceName:string;readOnly:boolean;projectMemory:boolean;fileAccess:boolean;enabled:boolean;version:number;grantId?:string}){
    input=structuredClone(input)
    if(!input||!label(input.agentId,200)||!label(input.workspaceName,160)||typeof input.workspaceRef!=='string'||input.workspaceRef.startsWith('native-project:')||!/^[-\w.:-]{1,160}$/.test(input.workspaceRef)||
      [input.readOnly,input.projectMemory,input.fileAccess,input.enabled].some(value=>typeof value!=='boolean')||!Number.isInteger(input.version)||input.version<0||input.version>=2147483646||input.grantId!==undefined&&!uuid(input.grantId))throw invalid()
    return this.withDevice(credential,async(c,node)=>{
      if(input.enabled&&(node.capabilities.remoteToolExecution!==1||input.fileAccess&&node.capabilities.deviceFiles!==1))throw new DeviceStoreError(409,'设备尚未提供所需的执行或文件能力。')
      if(!(await c.query('SELECT id FROM public.agents WHERE id=$1 AND organization_id=$2 AND user_id=$3 FOR SHARE',[input.agentId,this.scope.organizationId,this.scope.userId])).rowCount)throw missing()
      const current=(await c.query('SELECT * FROM public.device_workspace_grants WHERE agent_id=$1 AND node_id=$2 AND workspace_ref=$3 FOR UPDATE',[input.agentId,node.id,input.workspaceRef])).rows[0]
      if(current?current.version!==input.version||current.grant_id!==input.grantId:input.version!==0||input.grantId!==undefined)throw stale()
      const row=(await c.query(`INSERT INTO public.device_workspace_grants(id,organization_id,user_id,agent_id,node_id,node_epoch,workspace_ref,workspace_name,
        read_only,project_memory,file_access,enabled,version,grant_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        ON CONFLICT(agent_id,node_id,workspace_ref) DO UPDATE SET node_epoch=excluded.node_epoch,workspace_name=excluded.workspace_name,
        read_only=excluded.read_only,project_memory=excluded.project_memory,file_access=excluded.file_access,enabled=excluded.enabled,version=excluded.version,grant_id=excluded.grant_id
        RETURNING *`,[current?.id??randomUUID(),this.scope.organizationId,this.scope.userId,input.agentId,node.id,node.epoch,input.workspaceRef,input.workspaceName.trim(),
          input.readOnly,input.projectMemory,input.fileAccess,input.enabled,input.version+1,randomUUID()])).rows[0]
      return this.grantView({...row,current_epoch:node.epoch,revoked_at:null,authority_current:true})
    })
  }
  revokeWorkspace(agentId:string,id:string,version:number,grantId:string){
    if(!label(agentId,200)||!uuid(id)||!uuid(grantId)||!Number.isInteger(version)||version<1||version>=2147483646)throw invalid()
    return this.transaction(async c=>{
      const found=(await c.query('SELECT node_id FROM public.device_workspace_grants WHERE id=$1 AND agent_id=$2',[id,agentId])).rows[0]
      if(!found)throw missing()
      await this.node(c,found.node_id)
      const row=(await c.query('SELECT version,grant_id FROM public.device_workspace_grants WHERE id=$1 FOR UPDATE',[id])).rows[0]
      if(row.version!==version||row.grant_id!==grantId)throw stale()
      const updated=(await c.query(`UPDATE public.device_workspace_grants SET enabled=false,version=version+1,grant_id=$2 WHERE id=$1 RETURNING version,grant_id`,[id,randomUUID()])).rows[0]
      return {ok:true as const,version:updated.version as number,grant_id:updated.grant_id as string}
    })
  }
}
