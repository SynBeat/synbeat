import type {PoolClient} from 'pg'
import type {TenantScope} from './client.js'
import {CatalogStoreError} from './catalog.js'

export interface RoomSkillSelection {binding_id:string;item_id:string;version_id:string;grant_id:string;revision:number}
export interface RoomSkillSnapshot extends RoomSkillSelection {review_revision:number;catalog_epoch:number;version:string;sha256:string;name:string}
const invalid=()=>new CatalogStoreError(422,'请选择技能及其当前授权版本。')
const changed=()=>new CatalogStoreError(409,'选定技能已解绑、升级或撤权，请重新选择。')
const text=(v:unknown):v is string=>typeof v==='string'&&!!v.trim()&&v.length<=200&&!/[\u0000-\u001f\u007f]/.test(v)
export function roomSkillSelections(value:unknown):RoomSkillSelection[]{
  if(!Array.isArray(value)||value.length>64)throw invalid()
  const ids=new Set<string>()
  return value.map(v=>{
    if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).length!==5||Object.keys(v).some(k=>!['binding_id','item_id','version_id','grant_id','revision'].includes(k))
      ||![v.binding_id,v.item_id,v.version_id].every(text)||typeof v.grant_id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v.grant_id)
      ||!Number.isInteger(v.revision)||v.revision<1||v.revision>=2147483647||ids.has(v.item_id))throw invalid()
    ids.add(v.item_id);return {binding_id:v.binding_id,item_id:v.item_id,version_id:v.version_id,grant_id:v.grant_id,revision:v.revision}
  }).sort((a,b)=>a.item_id<b.item_id?-1:a.item_id>b.item_id?1:0)
}
export const roomSkillReference=(s:RoomSkillSnapshot):RoomSkillSelection=>({binding_id:s.binding_id,item_id:s.item_id,version_id:s.version_id,grant_id:s.grant_id,revision:s.revision})
export const roomSkillsView=(skills:RoomSkillSnapshot[])=>({portable_skill_ids:skills.map(s=>s.item_id),portable_skill_grants:skills.map(roomSkillReference),
  skills:skills.map(s=>({item_id:s.item_id,name:s.name,version:s.version}))})
/** The caller already holds verified identities and the room workspace lock. */
export async function currentRoomSkills(c:PoolClient,room:string,agent:string):Promise<RoomSkillSnapshot[]>{
  return (await c.query(`SELECT portable_binding_id AS binding_id,item_id,version_id,portable_grant_id AS grant_id,portable_revision AS revision,
    review_revision,catalog_epoch,version,sha256,name FROM public.room_agent_skills WHERE room_id=$1 AND agent_id=$2 ORDER BY item_id`,[room,agent])).rows as RoomSkillSnapshot[]
}
export async function validateRoomSkills(c:PoolClient,scope:TenantScope,agent:string,value:unknown):Promise<RoomSkillSnapshot[]>{
  const selected=roomSkillSelections(value);if(!selected.length)return []
  if(!(await c.query('SELECT id FROM public.agents WHERE id=$1 AND user_id=$2 FOR SHARE',[agent,scope.userId])).rowCount)throw changed()
  await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1937337965))',[scope.organizationId+':'+agent])
  for(const s of selected)await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1937337964))',['catalog:'+s.item_id])
  const rows=(await c.query(`SELECT b.*,v.version,v.sha256,v.name,v.dependencies FROM public.agent_portable_skill_bindings b
    JOIN public.catalog_versions v ON v.id=b.version_id JOIN public.catalog_items i ON i.id=b.item_id
    WHERE b.agent_id=$1 AND b.owner_user_id=$2 AND b.id=ANY($3::text[]) AND b.enabled
      AND v.review_status='approved' AND v.review_revision=b.review_revision AND i.grant_epoch=b.catalog_epoch
      AND i.kind='skill' AND i.scope<>'workspace' AND i.lifecycle_status IN ('active','unlisted')`,[agent,scope.userId,selected.map(s=>s.binding_id)])).rows
  return selected.map(s=>{
    const b=rows.find(b=>b.id===s.binding_id&&b.item_id===s.item_id&&b.version_id===s.version_id&&String(b.grant_id).toLowerCase()===s.grant_id.toLowerCase()&&b.revision===s.revision)
    if(!b)throw changed()
    if((b.dependencies as {id:string;version?:string}[]).some(d=>!rows.some(dep=>selected.some(s=>s.binding_id===dep.id)&&dep.item_id===d.id&&(!d.version||d.version==='*'||dep.version===d.version))))
      throw new CatalogStoreError(422,'请同时选择技能所需的依赖及对应版本。')
    return {...s,review_revision:b.review_revision,catalog_epoch:b.catalog_epoch,version:b.version,sha256:b.sha256,name:b.name}
  })
}
export async function saveRoomSkills(c:PoolClient,scope:TenantScope,room:string,agent:string,member:{workspace_id:string;grant_id:string;version:number},skills:RoomSkillSnapshot[]){
  for(const s of skills)await c.query(`INSERT INTO public.room_agent_skills(organization_id,room_id,workspace_id,agent_id,owner_user_id,
    member_grant_id,member_version,item_id,version_id,portable_binding_id,portable_grant_id,portable_revision,review_revision,catalog_epoch,version,sha256,name)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,[scope.organizationId,room,member.workspace_id,agent,scope.userId,
    member.grant_id,member.version,s.item_id,s.version_id,s.binding_id,s.grant_id,s.revision,s.review_revision,s.catalog_epoch,s.version,s.sha256,s.name])
  await c.query(`INSERT INTO public.room_agent_skill_versions(organization_id,room_id,workspace_id,agent_id,owner_user_id,member_grant_id,member_version,skill_grants)
    SELECT $1,$2,$3,$4,$5,$6,$7,coalesce(jsonb_agg(jsonb_build_object('binding_id',portable_binding_id,'item_id',item_id,
      'version_id',version_id,'grant_id',portable_grant_id,'revision',portable_revision) ORDER BY item_id),'[]'::jsonb)
    FROM public.room_agent_skills WHERE room_id=$2 AND agent_id=$4`,[scope.organizationId,room,member.workspace_id,agent,scope.userId,member.grant_id,member.version])
}
