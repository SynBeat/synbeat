import {createHash,randomUUID} from 'node:crypto'
import {z} from 'zod'
import {HttpError} from '@synbeat/core'
import {DeviceStoreError,PostgresDeviceStore,type AuthenticatedDevice,type DeviceCredential,type PostgresDatabase,type TenantScope} from '@synbeat/core/postgres'
import {assertNativeRuntimeRunGrant,canonicalJson,nativeRuntimeRequestDigest,signNativeRuntimeRunGrant} from '@synbeat/security'
import {NATIVE_DRAFT_SESSION_ID,nativeSubmissionTitle} from '@synbeat/types'
import type {NativeRuntimeConfiguration,NativeRuntimeRunGrant,NativeRuntimeTask,NativeRuntimeTaskDelivery,NativeRuntimeTaskState,SignedNativeRuntimeRunGrant} from '@synbeat/types'

const identifier=z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/)
const selection=z.object({agentId:identifier,sessionId:identifier,connectionId:z.string().uuid(),bindingRevision:z.number().int().min(1),workspaceGrantId:z.string().uuid()})
const configuration=z.object({credentialGeneration:z.number().int().min(1),runtimeVersion:z.string(),binaryDigest:z.string(),permissionProfileId:z.string(),permissionProfileDigest:z.string(),nativeModelId:z.string(),instructionsDigest:z.string()}).strict()
const preparation=selection.extend({version:z.literal(1),configuration}).strict()
const submission=z.object({request_id:identifier,message:z.string().min(1).max(256000),connection_id:z.string().uuid(),binding_revision:z.number().int().min(1),workspace_grant_id:z.string().uuid()}).strict()
type Selection=z.infer<typeof selection>
type Row=Record<string,any>
type PoolClient=Parameters<Parameters<PostgresDatabase['withScope']>[1]>[0]
type Target=Selection&{harness?:NativeRuntimeRunGrant['harness'];organizationId:string;ownerUserId:number;nodeId:string;nodeEpoch:string;workspaceRef:string;workspaceGrantToken:string;permissionMode:NativeRuntimeRunGrant['permissionMode']}
const terminal=(state:string)=>!['queued','running','cancelling'].includes(state)
const missing=()=>new HttpError(404,'原生任务或授权不存在。')
const conflict=()=>new HttpError(409,'原生执行来源、设备或空间授权已变化。')
function parse<T>(schema:z.ZodType<T>,input:unknown):T{const result=schema.safeParse(input);if(!result.success)throw new HttpError(422,'原生任务参数无效。');return result.data}
const hash=(target:Target)=>createHash('sha256').update(canonicalJson(target)).digest('hex')
const taskView=(row:Row):NativeRuntimeTask=>({id:row.id,agentId:row.agent_id,sessionId:row.session_id,connectionId:row.connection_id,nodeId:row.node_id,
  workspaceRef:row.target.workspaceRef,state:row.state,createdAt:row.created_at.toISOString(),endedAt:row.ended_at?.toISOString()??null,requiresReview:row.state==='unknown',
  ...(row.reviewed_at?{reviewedAt:row.reviewed_at.toISOString()}:{} )})

/** Native process control. Managed models keep the shared SQL execution queue;
 * native transcripts, credentials and local process journals stay on the device. */
export class PostgresNativeTaskService {
  private readonly scope:TenantScope
  private readonly devices:PostgresDeviceStore
  constructor(private readonly database:PostgresDatabase,scope:TenantScope,private readonly signingEnv:NodeJS.ProcessEnv=process.env){this.scope=Object.freeze({...scope});this.devices=new PostgresDeviceStore(database,this.scope)}
  private transaction<T>(work:(c:PoolClient)=>Promise<T>){return this.database.withScope(this.scope,async c=>{
    await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
    return work(c)
  })}
  async remoteTarget(agentId:string,sessionId:string):Promise<import('./nativeRemote.js').RemoteTarget>{
    return this.database.withScope(this.scope,async c=>{
      const row=(await c.query(`SELECT b.connection_id,b.revision,n.id,n.epoch,r.harness_kind
        FROM public.agents a
        JOIN public.agent_runtime_bindings b ON b.agent_id=a.id AND b.user_id=a.user_id AND b.organization_id=a.organization_id
        JOIN public.native_runtime_connections r ON r.id=b.connection_id AND r.user_id=a.user_id AND r.organization_id=a.organization_id AND r.revoked_at IS NULL
        JOIN public.execution_devices n ON n.id=r.node_id AND n.user_id=a.user_id AND n.revoked_at IS NULL
        JOIN public.memberships m ON m.organization_id=n.organization_id AND m.user_id=n.user_id
        JOIN public.users u ON u.id=n.user_id
        WHERE a.organization_id=$1 AND a.user_id=$2 AND a.id=$3 AND a.deleted_at IS NULL AND n.organization_id=a.organization_id
        AND ($4::text=$5::text OR EXISTS (SELECT 1 FROM public.sessions s
          WHERE s.organization_id=a.organization_id AND s.user_id=a.user_id AND s.agent_id=a.id AND s.id=$4
          AND s.scope='private' AND s.closed_at IS NULL AND s.deleted_at IS NULL))
        AND n.membership_version=m.access_version AND n.user_token_version=u.token_version
        AND n.heartbeat_at>clock_timestamp()-interval '45 seconds'`,[this.scope.organizationId,this.scope.userId,agentId,sessionId,NATIVE_DRAFT_SESSION_ID])).rows[0]
      if(!row)throw new HttpError(409,'请确认已连接的电脑在线，且智能体仍使用该连接。')
      return {...this.scope,nodeId:row.id,epoch:row.epoch,connectionId:row.connection_id,bindingRevision:row.revision,harness:row.harness_kind}
    })
  }
  remoteOwner(credential:DeviceCredential){
    return this.devices.withDevice(credential,async(_c,node)=>({...this.scope,nodeId:node.id,epoch:node.epoch}))
  }
  private async target(c:PoolClient,input:Selection,nodeId?:string):Promise<Target>{
    await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1937337964))',[this.scope.organizationId+':'+input.agentId])
    const binding=(await c.query('SELECT connection_id,revision FROM public.agent_runtime_bindings WHERE agent_id=$1',[input.agentId])).rows[0]
    const connection=(await c.query('SELECT * FROM public.native_runtime_connections WHERE id=$1 AND revoked_at IS NULL',[input.connectionId])).rows[0]
    if(!connection||binding?.connection_id!==input.connectionId||binding.revision!==input.bindingRevision||nodeId&&connection.node_id!==nodeId)throw conflict()
    const node=(await c.query(`SELECT n.* FROM public.execution_devices n JOIN public.memberships m ON m.organization_id=n.organization_id AND m.user_id=n.user_id
      JOIN public.users u ON u.id=n.user_id WHERE n.id=$1 AND n.revoked_at IS NULL AND n.heartbeat_at>clock_timestamp()-interval '45 seconds'
      AND n.membership_version=m.access_version AND n.user_token_version=u.token_version FOR UPDATE OF n`,[connection.node_id])).rows[0]
    if(!node)throw conflict()
    const agent=(await c.query('SELECT id FROM public.agents WHERE id=$1 AND user_id=$2 FOR SHARE',[input.agentId,this.scope.userId])).rows[0]
    const session=(await c.query('SELECT id FROM public.sessions WHERE id=$1 AND agent_id=$2 AND closed_at IS NULL FOR SHARE',[input.sessionId,input.agentId])).rows[0]
    const grant=(await c.query('SELECT * FROM public.device_workspace_grants WHERE id=$1 AND agent_id=$2 AND node_id=$3 AND node_epoch=$4 AND enabled FOR SHARE',
      [input.workspaceGrantId,input.agentId,node.id,node.epoch])).rows[0]
    if(!agent||!session||!grant)throw conflict()
    if(grant.workspace_ref.startsWith('native-project:')&&(!grant.workspace_ref.startsWith('native-project:'+input.connectionId+':')||grant.file_access||grant.project_memory))throw conflict()
    return {...input,...(connection.harness_kind==='claude-code'?{harness:'claude-code' as const}:{}),organizationId:this.scope.organizationId,ownerUserId:this.scope.userId,nodeId:node.id,nodeEpoch:node.epoch,
      workspaceRef:grant.workspace_ref,workspaceGrantToken:grant.grant_id,permissionMode:grant.read_only?'read-only':'workspace-write'}
  }
  private async configuration(c:PoolClient,target:Target):Promise<NativeRuntimeConfiguration>{
    const row=(await c.query('SELECT configuration FROM public.native_runtime_configurations WHERE target_hash=$1 AND expires_at>clock_timestamp() FOR SHARE',[hash(target)])).rows[0]
    if(!row)throw new HttpError(503,'此设备尚无有效的原生启动配置，请在设备重新准备后再试。')
    return row.configuration
  }
  private payload(id:string,message:string,deadline:Date,target:Target,config:NativeRuntimeConfiguration,now:Date):NativeRuntimeRunGrant{
    return {version:1,kind:'native-runtime',organizationId:target.organizationId,ownerUserId:target.ownerUserId,nodeId:target.nodeId,nodeEpoch:target.nodeEpoch,
      connectionId:target.connectionId,bindingRevision:target.bindingRevision,agentId:target.agentId,systemSessionId:target.sessionId,runId:id,
      workspaceRef:target.workspaceRef,permissionMode:target.permissionMode,harness:target.harness??'codex',...config,requestDigest:nativeRuntimeRequestDigest(message),
      issuedAt:now.toISOString(),expiresAt:new Date(Math.min(now.getTime()+45000,deadline.getTime())).toISOString()}
  }
  // The authenticated desktop supplies an opaque project identifier. Neither
  // the local path nor transcript metadata is stored in the Hub.
  project(credential:DeviceCredential,input:unknown){
    const body=parse(z.object({agentId:identifier,connectionId:z.string().uuid(),bindingRevision:z.number().int().positive(),
      projectId:z.string().uuid(),restore:z.boolean()}).strict(),input)
    return this.devices.withDevice(credential,async(c,node)=>{
      const binding=await c.query(`SELECT a.id FROM public.agents a
        JOIN public.agent_runtime_bindings b ON b.agent_id=a.id
        JOIN public.native_runtime_connections n ON n.id=b.connection_id
        WHERE a.id=$1 AND a.user_id=$2 AND n.id=$3 AND b.revision=$4 AND n.node_id=$5 AND n.revoked_at IS NULL`,
        [body.agentId,this.scope.userId,body.connectionId,body.bindingRevision,node.id])
      if(!binding.rowCount)throw conflict()
      const ref='native-project:'+body.connectionId+':'+body.projectId
      const old=(await c.query('SELECT * FROM public.device_workspace_grants WHERE agent_id=$1 AND node_id=$2 AND workspace_ref=$3 FOR UPDATE',[body.agentId,node.id,ref])).rows[0]
      if(old&&(!old.enabled||old.project_memory||old.file_access||old.read_only)||!old&&body.restore)throw conflict()
      const id=old?.id??randomUUID()
      if(!old)await c.query(`INSERT INTO public.device_workspace_grants(id,organization_id,user_id,agent_id,node_id,node_epoch,workspace_ref,workspace_name,
         read_only,project_memory,file_access,enabled,version,grant_id) VALUES($1,$2,$3,$4,$5,$6,$7,'Native project',false,false,false,true,1,$8)`,
         [id,this.scope.organizationId,this.scope.userId,body.agentId,node.id,node.epoch,ref,randomUUID()])
      else if(old.node_epoch!==node.epoch)await c.query('UPDATE public.device_workspace_grants SET node_epoch=$2 WHERE id=$1',[id,node.epoch])
      return {id,workspaceRef:ref,nodeId:node.id,agentId:body.agentId}
    })
  }
  prepare(credential:DeviceCredential,input:unknown){
    const body=parse(preparation,input)
    return this.devices.withDevice(credential,async(c,node)=>{
      const {version,configuration:config,...selected}=body,target=await this.target(c,selected,node.id)
      return this.publish(c,target,config)
    })
  }
  private async publish(c:PoolClient,target:Target,config:NativeRuntimeConfiguration){
    const now=(await c.query('SELECT clock_timestamp() AS now')).rows[0].now as Date
    try{assertNativeRuntimeRunGrant(this.payload('configuration-check','configuration-check',new Date(now.getTime()+45000),target,config,now))}catch{throw new HttpError(422,'原生启动配置无效。')}
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337966))',[this.scope.organizationId+':'+this.scope.userId])
    await c.query('DELETE FROM public.native_runtime_configurations WHERE expires_at<=clock_timestamp()')
    const key=hash(target),count=(await c.query('SELECT count(*)::integer AS count FROM public.native_runtime_configurations WHERE target_hash<>$1',[key])).rows[0].count
    if(count>=4096)throw new HttpError(503,'原生启动配置数量已达上限。')
    const row=(await c.query(`INSERT INTO public.native_runtime_configurations(organization_id,user_id,target_hash,configuration,expires_at)
      VALUES($1,$2,$3,$4,clock_timestamp()+interval '45 seconds') ON CONFLICT(organization_id,user_id,target_hash)
      DO UPDATE SET configuration=excluded.configuration,expires_at=excluded.expires_at RETURNING expires_at`,[this.scope.organizationId,this.scope.userId,key,JSON.stringify(config)])).rows[0]
    return {expiresAt:row.expires_at.toISOString()}
  }
  private async row(c:PoolClient,id:string){const row=(await c.query('SELECT * FROM public.native_runtime_tasks WHERE id=$1',[id])).rows[0];if(!row)throw missing();return row}
  private async policy(c:PoolClient,agent:string,session:string,claim=false){
    const target=(await c.query<{workspace_id:string}>('SELECT workspace_id FROM public.sessions WHERE id=$1 AND agent_id=$2',[session,agent])).rows[0]
    if(!target)throw conflict()
    const policy=(await c.query<{reason:string|null;seconds:number|null}>('SELECT * FROM public.synbeat_check_execution_policy($1,$2,$3,true)',
      [target.workspace_id,agent,claim])).rows[0]
    return {...policy,workspaceId:target.workspace_id}
  }
  private async invalidate(c:PoolClient,row:Row){
    if(terminal(row.state))return row
    return (await c.query("UPDATE public.native_runtime_tasks SET state=CASE WHEN state='queued' THEN 'cancelled' ELSE 'unknown' END,ended_at=clock_timestamp() WHERE id=$1 RETURNING *",[row.id])).rows[0]
  }
  private async live(c:PoolClient,original:Row){
    // Device -> session -> task lock order also serializes consent revocation.
    await c.query('SELECT id FROM public.execution_devices WHERE id=$1 FOR UPDATE',[original.node_id])
    let valid=true
    if(!terminal(original.state))try{
      const t=original.target as Target,target=await this.target(c,{agentId:t.agentId,sessionId:t.sessionId,connectionId:t.connectionId,bindingRevision:t.bindingRevision,workspaceGrantId:t.workspaceGrantId})
      valid=canonicalJson(target)===canonicalJson(t)&&canonicalJson(await this.configuration(c,target))===canonicalJson(original.configuration)
        &&!(await this.policy(c,original.agent_id,original.session_id)).reason
    }catch(error){if(error instanceof HttpError||error instanceof DeviceStoreError)valid=false;else throw error}
    const row=(await c.query('SELECT *,deadline_at>clock_timestamp() AND (state=\'queued\' OR lease_until>clock_timestamp()) AS live FROM public.native_runtime_tasks WHERE id=$1 FOR UPDATE',[original.id])).rows[0]
    if(!row)throw missing()
    return terminal(row.state)?row:valid&&row.live?row:this.invalidate(c,row)
  }
  async compactIfNative(agentId:string,sessionId:string,requestId:string,instructions?:string){
    const selection=await this.transaction(async c=>{
      const binding=(await c.query('SELECT connection_id,revision FROM public.agent_runtime_bindings WHERE agent_id=$1',[agentId])).rows[0]
      if(!binding?.connection_id)return null
      if((await c.query('SELECT harness_kind FROM public.native_runtime_connections WHERE id=$1',[binding.connection_id])).rows[0]?.harness_kind!=='codex')throw new HttpError(422,'此原生工具不支持压缩会话。')
      if(instructions?.trim())throw new HttpError(422,'原生 Codex 使用线程自身的压缩设置。')
      const prior=(await c.query(`SELECT workspace_grant_id FROM public.native_runtime_tasks
        WHERE agent_id=$1 AND session_id=$2 AND connection_id=$3 AND state='completed' ORDER BY created_at DESC LIMIT 1`,
        [agentId,sessionId,binding.connection_id])).rows[0]
      if(!prior)throw new HttpError(409,'此会话还没有可压缩的本机 Codex 线程。')
      return {connection_id:binding.connection_id,binding_revision:binding.revision,workspace_grant_id:prior.workspace_grant_id}
    })
    return selection?this.submit(agentId,sessionId,{...selection,request_id:requestId,message:'/compact'}):null
  }
  submit(agentId:string,sessionId:string,input:unknown){
    return this.enqueue(agentId,sessionId,parse(submission,input))
  }
  // Only a node-authenticated request can supply a launch configuration.
  // Authenticate, bind the exact target, publish and admit in one transaction.
  submitPrepared(credential:DeviceCredential,input:unknown){
    const body=parse(preparation.extend({request_id:identifier,message:submission.shape.message}).strict(),input)
    return this.enqueue(body.agentId,body.sessionId,{request_id:body.request_id,message:body.message,
      connection_id:body.connectionId,binding_revision:body.bindingRevision,workspace_grant_id:body.workspaceGrantId},
      {credential,configuration:body.configuration})
  }
  private enqueue(agentId:string,sessionId:string,body:z.infer<typeof submission>,device?:{credential:DeviceCredential;configuration:NativeRuntimeConfiguration}){
    const selected=parse(selection,{agentId,sessionId,connectionId:body.connection_id,bindingRevision:body.binding_revision,workspaceGrantId:body.workspace_grant_id})
    if(!body.message.trim())throw new HttpError(422,'任务消息不能为空。')
    return this.transaction(async c=>{
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337956))',[this.scope.organizationId+':'+this.scope.userId+':'+body.request_id])
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337965))',[this.scope.organizationId+':'+this.scope.userId])
      const node=device?await this.devices.authenticate(c,device.credential):undefined
      const previous=(await c.query('SELECT * FROM public.native_runtime_tasks WHERE request_id=$1',[body.request_id])).rows[0]
      if(previous){
        if(node&&(previous.node_id!==node.id||previous.node_epoch!==node.epoch))throw conflict()
        if(previous.agent_id!==agentId||previous.session_id!==sessionId||previous.message!==body.message||previous.connection_id!==body.connection_id||previous.target.bindingRevision!==body.binding_revision||previous.workspace_grant_id!==body.workspace_grant_id)throw conflict()
        return taskView(await this.live(c,previous))
      }
      if((await c.query('SELECT 1 FROM public.execution_jobs WHERE request_id=$1',[body.request_id])).rowCount)throw conflict()
      const target=await this.target(c,selected,node?.id)
      // Preserve idempotent retries above. A new turn must use the original chat's runtime.
      const origin=(await c.query(`SELECT last_sequence,(SELECT connection_id FROM public.native_runtime_tasks
        WHERE session_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1) AS connection_id FROM public.sessions WHERE id=$1`,[sessionId])).rows[0]
      if(!origin||(origin.connection_id?origin.connection_id!==target.connectionId:origin.last_sequence>0))
        throw new HttpError(409,'此会话使用其他运行方式。请切回原运行方式，或新建会话。')
      const policy=await this.policy(c,agentId,sessionId)
      if(policy.reason)throw new HttpError(409,'运行策略不允许此原生任务。')
      const config=device?.configuration??await this.configuration(c,target)
      const pending=(await c.query(`SELECT * FROM public.native_runtime_tasks WHERE (agent_id=$1 OR node_id=$2 AND target->>'workspaceRef'=$3)
        AND state IN ('queued','running','cancelling') ORDER BY id`,[agentId,target.nodeId,target.workspaceRef])).rows
      for(const row of pending)await this.live(c,row)
      // What holds a folder: work in flight on it, or a result awaiting review whose
      // process tree was not confirmed stopped, because that work may still be running.
      // A result whose process did stop holds only its own conversation.
      if((await c.query('SELECT public.synbeat_agent_source_busy($1) AS busy',[agentId])).rows[0].busy||
        (await c.query(`SELECT 1 FROM public.native_runtime_tasks
          WHERE (agent_id=$3 AND session_id=$4 AND state='unknown')
             OR (node_id=$1 AND target->>'workspaceRef'=$2 AND
               (state IN ('queued','running','cancelling') OR (state='unknown' AND report_json->>'stopped' IS DISTINCT FROM 'true')))
          LIMIT 1`,[target.nodeId,target.workspaceRef,agentId,sessionId])).rowCount)throw new HttpError(409,'智能体或工作空间有在途任务或待检查结果。')
      if(device)await this.publish(c,target,config)
      const now=(await c.query('SELECT clock_timestamp() AS now')).rows[0].now as Date,deadline=new Date(now.getTime()+1800000),id=(body.message==='/compact'?'native-compact-':'native-')+randomUUID()
      if(!this.signingEnv.SYNBEAT_RUN_GRANT_PRIVATE_KEY)throw new HttpError(503,'Hub 尚未配置原生执行签名密钥。')
      signNativeRuntimeRunGrant(this.payload(id,body.message,deadline,target,config,now),this.signingEnv)
      const row=(await c.query(`INSERT INTO public.native_runtime_tasks(id,organization_id,user_id,agent_id,session_id,node_id,node_epoch,connection_id,workspace_grant_id,request_id,message,target,configuration,deadline_at,policy_workspace_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,[id,this.scope.organizationId,this.scope.userId,agentId,sessionId,target.nodeId,target.nodeEpoch,body.connection_id,body.workspace_grant_id,body.request_id,body.message,JSON.stringify(target),JSON.stringify(config),deadline,policy.workspaceId])).rows[0]
      await c.query('UPDATE public.sessions SET title=$2,version=version+1 WHERE id=$1 AND title IS NULL',[sessionId,nativeSubmissionTitle(body.message)])
      return taskView(row)
    })
  }
  private async owned(c:PoolClient,agent:string,session:string,id:string){const row=await this.row(c,id);if(row.agent_id!==agent||row.session_id!==session)throw missing();return this.live(c,row)}
  get(agent:string,session:string,id:string){return this.transaction(async c=>taskView(await this.owned(c,agent,session,id)))}
  cancel(agent:string,session:string,id:string){return this.transaction(async c=>{
    const row=await this.owned(c,agent,session,id)
    if(row.state==='queued')return taskView((await c.query("UPDATE public.native_runtime_tasks SET state='cancelled',ended_at=clock_timestamp() WHERE id=$1 RETURNING *",[id])).rows[0])
    if(row.state==='running')return taskView((await c.query("UPDATE public.native_runtime_tasks SET state='cancelling' WHERE id=$1 RETURNING *",[id])).rows[0])
    return taskView(row)
  })}
  review(agent:string,session:string,id:string,input:unknown){
    parse(z.object({version:z.literal(1),process_stopped:z.literal(true),files_checked:z.literal(true)}).strict(),input)
    return this.transaction(async c=>{
      const row=await this.owned(c,agent,session,id)
      if(row.reviewed_at)return taskView(row)
      if(row.state!=='unknown')throw new HttpError(409,'只有结果待核对的任务可以确认关闭。')
      // Unknown can precede expiry of the signed execution lease after revocation.
      const expired=(await c.query('SELECT $1::timestamptz IS NULL OR $1::timestamptz<=clock_timestamp() AS expired',[row.lease_until])).rows[0].expired
      if(!expired)throw new HttpError(409,'旧执行授权尚未到期，请稍后再确认关闭。')
      return taskView((await c.query("UPDATE public.native_runtime_tasks SET state='cancelled',reviewed_at=clock_timestamp() WHERE id=$1 RETURNING *",[id])).rows[0])
    })
  }
  /** The poll a node asks for. Checked before any transaction is opened. */
  static pollBody(input:unknown){
    const body=parse(z.object({version:z.literal(1),active:z.array(identifier).max(16)}).strict(),input)
    if(new Set(body.active).size!==body.active.length)throw new HttpError(422,'重复的原生任务。')
    return body
  }
  poll(credential:DeviceCredential,input:unknown,compactSupported=false):Promise<NativeRuntimeTaskDelivery[]>{
    const body=PostgresNativeTaskService.pollBody(input)
    return this.devices.withDevice(credential,(c,node)=>this.pollAuthenticated(c,node,body,compactSupported))
  }
  /** The same poll for a device already authenticated on `c`, in this transaction.
   * It lets one node frame read several queues behind a single authentication. */
  async pollAuthenticated(c:PoolClient,node:AuthenticatedDevice,body:{version:1;active:string[]},compactSupported=false):Promise<NativeRuntimeTaskDelivery[]>{
    const rows=new Map<string,Row>()
    for(const id of body.active){const row=await this.row(c,id);if(row.node_id!==node.id||row.node_epoch!==node.epoch)throw missing();rows.set(id,row)}
    const pending=(await c.query("SELECT * FROM public.native_runtime_tasks WHERE node_id=$1 AND node_epoch=$2 AND state IN ('queued','running','cancelling') ORDER BY created_at,id LIMIT 64",[node.id,node.epoch])).rows
    for(const row of pending)rows.set(row.id,row)
    const result:NativeRuntimeTaskDelivery[]=[];let claimed=false
    for(const original of rows.values()){
      let row=await this.live(c,original),delivery:NativeRuntimeTaskDelivery={task:taskView(row)}
      if(row.id.startsWith('native-compact-')&&!compactSupported&&row.state==='queued'){
        await c.query("UPDATE public.native_runtime_tasks SET state='failed',ended_at=clock_timestamp() WHERE id=$1",[row.id])
        continue
      }
      if(row.state==='queued'&&!claimed&&body.active.length<16||row.state==='running'&&body.active.includes(row.id)){
        const queued=row.state==='queued',policy=queued?await this.policy(c,row.agent_id,row.session_id,true):null
        if(policy?.reason){result.push(delivery);continue}
        const now=(await c.query('SELECT clock_timestamp() AS now')).rows[0].now as Date
        const deadline=policy?.seconds?new Date(Math.min(row.deadline_at.getTime(),now.getTime()+policy.seconds*1000)):row.deadline_at
        const grant=signNativeRuntimeRunGrant(this.payload(row.id,row.message,deadline,row.target,row.configuration,now),this.signingEnv)
        const old=row.grant_json as SignedNativeRuntimeRunGrant|null
        if(row.state==='queued'||!old||grant.payload.expiresAt>old.payload.expiresAt){
          row=(await c.query(`UPDATE public.native_runtime_tasks SET state='running',grant_json=$2,lease_until=$3,deadline_at=$4,
            policy_started_at=coalesce(policy_started_at,$5) WHERE id=$1 RETURNING *`,
          [row.id,JSON.stringify(grant),grant.payload.expiresAt,deadline,now])).rows[0]
          delivery.task=taskView(row)
          if(queued){delivery.start={query:row.message,grant};claimed=true}else delivery.renewal=grant
        }
      }
      result.push(delivery)
    }
    return result
  }
  report(credential:DeviceCredential,id:string,input:unknown){
    const body=parse(z.object({version:z.literal(1),outcome:z.enum(['completed','failed','cancelled','unknown']),stopped:z.literal(true).optional()}).strict(),input)
    return this.devices.withDevice(credential,async(c,node)=>{
      const original=await this.row(c,id)
      if(original.node_id!==node.id||original.node_epoch!==node.epoch||!original.grant_json)throw missing()
      const row=await this.live(c,original)
      if(row.report_json){if(canonicalJson(row.report_json)!==canonicalJson(body))throw conflict();return taskView(row)}
      if(terminal(row.state)&&row.state!=='unknown')throw conflict()
      const state:NativeRuntimeTaskState=row.state==='unknown'?'unknown':row.state==='cancelling'&&body.outcome==='completed'?'cancelled':body.outcome
      return taskView((await c.query('UPDATE public.native_runtime_tasks SET state=$2,ended_at=coalesce(ended_at,clock_timestamp()),report_json=$3 WHERE id=$1 RETURNING *',[id,state,JSON.stringify(body)])).rows[0])
    })
  }
}
