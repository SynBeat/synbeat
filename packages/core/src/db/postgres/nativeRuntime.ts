import {randomUUID} from 'node:crypto'
import type {PoolClient} from 'pg'
import type {AgentRuntimeBinding,NativeRuntimeConnection} from '@synbeat/types'
import {PostgresDatabase,type TenantScope} from './client.js'
import {DeviceStoreError} from './devices.js'

type Row=Record<string,any>
const missing=()=>new DeviceStoreError(404,'原生连接或智能体不存在。')
const conflict=()=>new DeviceStoreError(409,'执行来源已变化，或仍有任务及待检查的执行结果。')
const invalid=()=>new DeviceStoreError(422,'原生连接或绑定参数无效。')
const id=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(v)
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v)
const select=`SELECT c.*,n.name,n.revoked_at IS NULL AND n.heartbeat_at>clock_timestamp()-interval '45 seconds'
  AND n.membership_version=m.access_version AND n.user_token_version=u.token_version AS online,
  n.revoked_at IS NULL AND n.membership_version=m.access_version AND n.user_token_version=u.token_version AS valid
  FROM public.native_runtime_connections c JOIN public.execution_devices n ON n.id=c.node_id
  JOIN public.memberships m ON m.organization_id=n.organization_id AND m.user_id=n.user_id JOIN public.users u ON u.id=n.user_id`
function view(row:Row):NativeRuntimeConnection{return {
  id:row.id,organizationId:row.organization_id,ownerUserId:row.user_id,harnessKind:row.harness_kind,
  host:{kind:'device',nodeId:row.node_id,name:row.name,online:row.online},
  status:row.revoked_at?'revoked':row.online?'online':'offline',
  createdAt:row.created_at.toISOString(),revokedAt:row.revoked_at?.toISOString()??null,
}}

/** Source selection only. Native launch readiness comes from the authenticated host. */
export class PostgresNativeRuntimeStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope})}
  private transaction<T>(work:(c:PoolClient)=>Promise<T>){return this.database.withScope(this.scope,async c=>{
    await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
    return work(c)
  })}
  private async agent(c:PoolClient,agent:string){
    if(!id(agent))throw invalid()
    if(!(await c.query('SELECT id FROM public.agents WHERE id=$1 AND organization_id=$2 AND user_id=$3 FOR SHARE',[agent,this.scope.organizationId,this.scope.userId])).rowCount)throw missing()
  }
  private async connection(c:PoolClient,connection:string){
    if(!uuid(connection))throw invalid()
    const row=(await c.query(select+' WHERE c.id=$1',[connection])).rows[0]
    if(!row)throw missing();return row
  }
  list(limit=50,after?:string){
    if(!Number.isInteger(limit)||limit<1||limit>200||after!==undefined&&!uuid(after))throw invalid()
    return this.transaction(async c=>{
      const rows=(await c.query(select+' WHERE ($1::text IS NULL OR c.id>$1) ORDER BY c.id LIMIT $2',[after??null,limit+1])).rows
      return {items:rows.slice(0,limit).map(view),next_cursor:rows.length>limit?rows[limit-1].id as string:null}
    })
  }
  register(deviceId:string,harnessKind:string){
    if(typeof deviceId!=='string'||!deviceId.startsWith('desktop-')||!uuid(deviceId.slice(8))||!['codex','claude-code'].includes(harnessKind))throw invalid()
    return this.transaction(async c=>{
      const node=(await c.query(`SELECT n.id FROM public.execution_devices n JOIN public.memberships m
        ON m.organization_id=n.organization_id AND m.user_id=n.user_id JOIN public.users u ON u.id=n.user_id
        WHERE n.device_id=$1 AND n.revoked_at IS NULL AND n.membership_version=m.access_version AND n.user_token_version=u.token_version FOR UPDATE OF n`,[deviceId])).rows[0]
      if(!node)throw conflict()
      const existing=(await c.query("SELECT id FROM public.native_runtime_connections WHERE node_id=$1 AND harness_kind=$2 AND revoked_at IS NULL",[node.id,harnessKind])).rows[0]
      const connectionId=existing?.id??randomUUID()
      if(!existing)await c.query("INSERT INTO public.native_runtime_connections(id,organization_id,user_id,node_id,harness_kind) VALUES($1,$2,$3,$4,$5)",[connectionId,this.scope.organizationId,this.scope.userId,node.id,harnessKind])
      return view(await this.connection(c,connectionId))
    })
  }
  revoke(connectionId:string){return this.transaction(async c=>{
    const current=await this.connection(c,connectionId)
    await c.query('SELECT id FROM public.execution_devices WHERE id=$1 FOR UPDATE',[current.node_id])
    await c.query('UPDATE public.native_runtime_connections SET revoked_at=coalesce(revoked_at,clock_timestamp()) WHERE id=$1',[connectionId])
    // Keep the selection. Clearing it would silently reactivate managed billing.
    return view(await this.connection(c,connectionId))
  })}
  private async bindingInTransaction(c:PoolClient,agent:string):Promise<AgentRuntimeBinding>{
    const row=(await c.query('SELECT connection_id,revision FROM public.agent_runtime_bindings WHERE agent_id=$1',[agent])).rows[0]
    return {agentId:agent,revision:row?.revision??0,access:row?.connection_id?{mode:'native_runtime',connectionId:row.connection_id}:null,
      connection:row?.connection_id?view(await this.connection(c,row.connection_id)):null}
  }
  binding(agent:string){return this.transaction(async c=>{await this.agent(c,agent);return this.bindingInTransaction(c,agent)})}
  bind(agent:string,connectionId:string|null,expectedRevision:number){
    if(!id(agent)||connectionId!==null&&!uuid(connectionId)||!Number.isInteger(expectedRevision)||expectedRevision<0||expectedRevision>=2147483646)throw invalid()
    return this.transaction(async c=>{
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337964))',[this.scope.organizationId+':'+agent])
      await this.agent(c,agent)
      const current=await this.bindingInTransaction(c,agent)
      if(current.revision!==expectedRevision)throw conflict()
      if((current.access?.connectionId??null)===connectionId)return current
      if(connectionId){const connection=await this.connection(c,connectionId);if(connection.revoked_at||!connection.valid)throw conflict()}
      if((await c.query('SELECT public.synbeat_agent_source_busy($1) AS busy',[agent])).rows[0].busy)throw conflict()
      await c.query(`INSERT INTO public.agent_runtime_bindings(agent_id,organization_id,user_id,connection_id,revision) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(agent_id) DO UPDATE SET connection_id=excluded.connection_id,revision=excluded.revision,updated_at=clock_timestamp()`,[agent,this.scope.organizationId,this.scope.userId,connectionId,expectedRevision+1])
      return this.bindingInTransaction(c,agent)
    })
  }
}
