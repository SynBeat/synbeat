import type {PoolClient} from 'pg'
import {parseRunGrantSkills,type RunGrantSkill,type RunGrantMcp} from '@synbeat/types'
import type {ExecutionAuthorizationContext,ExecutionLease} from './executions.js'
import {PostgresExecutionStore} from './executions.js'
import {PostgresDatabase,type TenantScope} from './client.js'
import {CatalogStoreError,PostgresCatalogStore,catalogMcpConfiguration,catalogMcpDigest,type ResolvedCatalogVersion} from './catalog.js'
import type {DeviceCredential} from './devices.js'

const denied=()=>new CatalogStoreError(409,'本次运行的目录版本或授权已变化。')
export function executionMcpGrants(versions:ResolvedCatalogVersion[]):RunGrantMcp[]{
  return versions.filter(v=>v.kind==='mcp').map(v=>{
    const config=catalogMcpConfiguration(v.metadata)
    return {id:v.item_id,version:v.version,name:v.name,...config,sha256:catalogMcpDigest(config),
      authority:{versionId:v.version_id,reviewRevision:v.review_revision,catalogEpoch:v.catalog_epoch,grantId:v.grant_id,source:v.source}}
  })
}
export function executionSkillGrants(versions:ResolvedCatalogVersion[]):RunGrantSkill[]{
  return parseRunGrantSkills(versions.filter(v=>v.kind==='skill').map(v=>({id:v.item_id,version:v.version,sha256:v.sha256,
    authority:{versionId:v.version_id,reviewRevision:v.review_revision,catalogEpoch:v.catalog_epoch,grantId:v.grant_id,source:v.source}})))
}
/** Called within the already-authorized attempt transaction. Lock order follows
 * catalog mutations: workspace -> Agent binding -> sorted catalog item IDs.
 * Check the pinned binding, not a newly resolved library that might auto-upgrade. */
export async function assertExecutionCatalogSkills(c:PoolClient,context:ExecutionAuthorizationContext,value:unknown,mcpValue:unknown=[]){
  let skills:RunGrantSkill[]
  const mcps=new Map<string,RunGrantMcp>()
  try{
    skills=parseRunGrantSkills(value)
    if(!Array.isArray(mcpValue)||mcpValue.length>64)throw denied()
    const refs=parseRunGrantSkills(mcpValue.map(v=>{
      if(!v||typeof v!=='object'||Object.keys(v).some(k=>!['id','version','name','transport','url','sha256','authority'].includes(k))
        ||typeof v.name!=='string'||!v.name.trim()||v.name.length>200||/[\u0000-\u001f\u007f]/.test(v.name))throw denied()
      const config=catalogMcpConfiguration(v)
      if(v.transport!==config.transport||v.url!==config.url||v.sha256!==catalogMcpDigest(config)
        ||!['workspace_pool','agent_binding'].includes(v.authority?.source))throw denied()
      mcps.set(v.id,v)
      return {id:v.id,version:v.version,sha256:v.sha256,authority:v.authority}
    }))
    if(skills.some(s=>mcps.has(s.id)))throw denied()
    skills=[...skills,...refs]
  }catch{throw denied()}
  if(!skills.length)return []
  if(!context.roomId&&context.userId!==context.agentOwnerUserId||skills.some(s=>!s.authority))throw denied()
  if(skills.some(s=>context.roomId?['agent_binding','agent_portable'].includes(s.authority!.source):s.authority!.source==='room_selection'))throw denied()
  await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1937337955))',[context.organizationId+':'+context.workspaceId])
  await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1937337965))',[context.organizationId+':'+context.agent.id])
  for(const id of skills.map(s=>s.id).sort())await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1937337964))',['catalog:'+id])
  const ids=skills.map(s=>s.id),versions=(await c.query(`SELECT v.*,i.grant_epoch,i.lifecycle_status,i.scope,i.workspace_id FROM public.catalog_versions v
    JOIN public.catalog_items i ON i.id=v.item_id WHERE v.id=ANY($1::text[])`,[skills.map(s=>s.authority!.versionId)])).rows
  const grants=(await c.query(`SELECT item_id,version_id,review_revision,catalog_epoch,grant_id,NULL::uuid AS install_grant_id,'workspace_pool' AS source
    FROM public.catalog_installs WHERE workspace_id=$2 AND enabled AND item_id=ANY($3::text[]) UNION ALL
    SELECT item_id,version_id,review_revision,catalog_epoch,grant_id,install_grant_id,'agent_binding' FROM public.agent_catalog_bindings
    WHERE agent_id=$1 AND workspace_id=$2 AND enabled AND item_id=ANY($3::text[]) UNION ALL
    SELECT item_id,version_id,review_revision,catalog_epoch,grant_id,NULL::uuid,'agent_portable' FROM public.agent_portable_skill_bindings
    WHERE agent_id=$1 AND enabled AND item_id=ANY($3::text[])`,[context.agent.id,context.workspaceId,ids])).rows
  let portable:Record<string,any>[]=[]
  if(context.roomId&&skills.some(s=>s.authority!.source==='room_selection')){
    const selected=(await c.query(`SELECT *,member_grant_id AS grant_id,'room_selection' AS source FROM public.room_agent_skills
      WHERE room_id=$1 AND agent_id=$2 AND workspace_id=$3 AND owner_user_id=$4 AND item_id=ANY($5::text[])`,
      [context.roomId,context.agent.id,context.workspaceId,context.agentOwnerUserId,ids])).rows
    grants.push(...selected)
    // Only this internal port, inside the verified attempt transaction, reads
    // the owner's exact selected bindings. The private library is never shared.
    await c.query("SELECT set_config('synbeat.user_id',$1,true)",[String(context.agentOwnerUserId)])
    portable=(await c.query(`SELECT id,item_id,version_id,review_revision,catalog_epoch,grant_id,revision FROM public.agent_portable_skill_bindings
      WHERE agent_id=$1 AND owner_user_id=$2 AND enabled AND id=ANY($3::text[])`,[context.agent.id,context.agentOwnerUserId,selected.map(s=>s.portable_binding_id)])).rows
    await c.query("SELECT set_config('synbeat.user_id',$1,true)",[String(context.userId)])
  }
  return skills.map(skill=>{
    const a=skill.authority!,v=versions.find(v=>v.id===a.versionId&&v.item_id===skill.id),g=grants.find(g=>g.item_id===skill.id&&g.source===a.source)
    const mcp=mcps.get(skill.id)
    if(!v||!g||v.kind!==(mcp?'mcp':'skill')||v.version!==skill.version||(!mcp&&(v.sha256!==skill.sha256||!v.blob_ref))||v.review_status!=='approved'
      ||v.review_revision!==a.reviewRevision||v.grant_epoch!==a.catalogEpoch||!['active','unlisted'].includes(v.lifecycle_status)
      ||v.scope==='workspace'&&v.workspace_id!==context.workspaceId||g.version_id!==a.versionId||g.grant_id!==a.grantId
      ||g.review_revision!==a.reviewRevision||g.catalog_epoch!==a.catalogEpoch)throw denied()
    if(mcp){
      const config=catalogMcpConfiguration(v.metadata)
      if(mcp.name!==v.name||mcp.url!==config.url||mcp.transport!==config.transport||mcp.sha256!==catalogMcpDigest(config))throw denied()
    }
    if(a.source==='room_selection'&&(v.scope==='workspace'||!portable.some(parent=>parent.id===g.portable_binding_id&&parent.item_id===skill.id
      &&parent.version_id===a.versionId&&parent.grant_id===g.portable_grant_id&&parent.revision===g.portable_revision
      &&parent.review_revision===a.reviewRevision&&parent.catalog_epoch===a.catalogEpoch)))throw denied()
    if(a.source==='agent_binding'&&!grants.some(parent=>parent.source==='workspace_pool'&&parent.item_id===skill.id&&parent.grant_id===g.install_grant_id
      &&parent.version_id===a.versionId&&parent.review_revision===a.reviewRevision&&parent.catalog_epoch===a.catalogEpoch))throw denied()
    if((v.dependencies as {id:string;version?:string}[]).some(d=>!skills.some(s=>s.id===d.id&&(!d.version||d.version==='*'||s.version===d.version))))throw denied()
    return {skill,name:v.name as string,description:v.description as string,blobRef:v.blob_ref as string,size:Number(v.size)}
  }).filter(result=>!mcps.has(result.skill.id))
}
/** Worker-only metadata projection. No caller supplies a filesystem path. */
export class PostgresExecutionCatalogStore {
  private readonly jobs:PostgresExecutionStore
  constructor(private readonly database:PostgresDatabase,private readonly scope:TenantScope,private readonly deviceCredential?:DeviceCredential){this.jobs=new PostgresExecutionStore(database,scope,deviceCredential)}
  /** Select once during preparation, then revalidate the exact installed grants. */
  async prepareDevice(lease:ExecutionLease){
    if(!this.deviceCredential)throw denied()
    const first=await this.jobs.withAuthorizedAttempt({...lease},async(c,context)=>{
      if(!context.device||context.roomId)throw denied()
      const row=(await c.query('SELECT device_catalog FROM public.execution_attempts WHERE job_id=$1 AND attempt=$2',[context.jobId,context.attempt])).rows[0]
      const job=(await c.query('SELECT purpose FROM public.execution_jobs WHERE id=$1',[context.jobId])).rows[0]
      return {context,saved:row?.device_catalog,compact:job.purpose==='compact'}
    })
    if(first.saved)return this.deviceSnapshot(lease)
    const selected=first.compact?{valid:[],invalid:[]}:await new PostgresCatalogStore(this.database,this.scope).resolvePrivate(first.context.agent.id,first.context.workspaceId)
    if(selected.invalid.length)throw denied()
    const candidate={skills:executionSkillGrants(selected.valid),mcps:executionMcpGrants(selected.valid)}
    return this.jobs.withAuthorizedAttempt({...lease},async(c,context)=>{
      if(!context.device||context.roomId)throw denied()
      const row=(await c.query('SELECT device_catalog FROM public.execution_attempts WHERE job_id=$1 AND attempt=$2',[context.jobId,context.attempt])).rows[0]
      const snapshot=row?.device_catalog??candidate
      const artifacts=await assertExecutionCatalogSkills(c,context,snapshot.skills,snapshot.mcps)
      if(!row?.device_catalog){
        if(!(await c.query("SELECT 1 FROM public.execution_jobs WHERE id=$1 AND state='leased'",[context.jobId])).rowCount)throw denied()
        await c.query('UPDATE public.execution_attempts SET device_catalog=$3::jsonb WHERE job_id=$1 AND attempt=$2',[context.jobId,context.attempt,JSON.stringify(snapshot)])
      }
      return {skills:snapshot.skills as RunGrantSkill[],mcps:snapshot.mcps as RunGrantMcp[],artifacts}
    })
  }
  deviceSnapshot(lease:ExecutionLease){
    if(!this.deviceCredential)throw denied()
    return this.jobs.withAuthorizedAttempt({...lease},async(c,context)=>{
      if(!context.device||context.roomId)throw denied()
      const snapshot=(await c.query('SELECT device_catalog FROM public.execution_attempts WHERE job_id=$1 AND attempt=$2',[context.jobId,context.attempt])).rows[0]?.device_catalog
      if(!snapshot)throw denied()
      const artifacts=await assertExecutionCatalogSkills(c,context,snapshot.skills,snapshot.mcps)
      return {skills:snapshot.skills as RunGrantSkill[],mcps:snapshot.mcps as RunGrantMcp[],artifacts}
    })
  }
  snapshot(lease:ExecutionLease,skills:RunGrantSkill[]){
    const copy=structuredClone(skills)
    return this.jobs.withAuthorizedAttempt(lease,(c,context)=>assertExecutionCatalogSkills(c,context,copy))
  }
  /** Group preparation must use this selected projection, never resolvePrivate. */
  mcpsForRoom(lease:ExecutionLease):Promise<RunGrantMcp[]>{
    return this.jobs.withAuthorizedAttempt({...lease},async(c,context)=>{
      if(!context.roomId)throw denied()
      const rows=(await c.query(`SELECT v.*,g.item_id,g.version_id,g.review_revision,g.catalog_epoch,g.grant_id,'workspace_pool' AS source
        FROM public.catalog_installs g JOIN public.catalog_versions v ON v.id=g.version_id
        JOIN public.catalog_items i ON i.id=g.item_id
        WHERE g.workspace_id=$1 AND g.enabled AND v.kind='mcp' AND v.review_status='approved'
          AND v.review_revision=g.review_revision AND i.grant_epoch=g.catalog_epoch
          AND i.lifecycle_status IN ('active','unlisted') ORDER BY g.item_id`,[context.workspaceId])).rows
      return executionMcpGrants(rows as ResolvedCatalogVersion[])
    })
  }
  selectedForRoom(lease:ExecutionLease,mcps:RunGrantMcp[]=[]):Promise<RunGrantSkill[]>{
    return this.jobs.withAuthorizedAttempt({...lease},async(c,context)=>{
      if(!context.roomId)throw denied()
      const rows=(await c.query('SELECT * FROM public.room_agent_skills WHERE room_id=$1 AND agent_id=$2 ORDER BY item_id',[context.roomId,context.agent.id])).rows
      const skills=parseRunGrantSkills(rows.map(s=>({id:s.item_id,version:s.version,sha256:s.sha256,
        authority:{versionId:s.version_id,reviewRevision:s.review_revision,catalogEpoch:s.catalog_epoch,grantId:s.member_grant_id,source:'room_selection'}})))
      await assertExecutionCatalogSkills(c,context,skills,mcps);return skills
    })
  }
}
export type ExecutionCatalogArtifact=Awaited<ReturnType<PostgresExecutionCatalogStore['snapshot']>>[number]
