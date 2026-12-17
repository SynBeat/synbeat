import {createHash,randomUUID} from 'node:crypto'
import type {PoolClient,QueryResultRow} from 'pg'
import {PostgresDatabase,type TenantScope} from './client.js'

export class CatalogStoreError extends Error {
  constructor(readonly statusCode:403|404|409|422,message:string){super(message);this.name='CatalogStoreError'}
}
const missing=()=>new CatalogStoreError(404,'目录资源不存在或无权访问。')
const conflict=()=>new CatalogStoreError(409,'目录版本或授权已变化，请刷新后重试。')
const forbidden=()=>new CatalogStoreError(403,'无权执行此目录操作。')
const invalid=()=>new CatalogStoreError(422,'目录参数无效。')
type Row=QueryResultRow
export type StoredCatalogKind='skill'|'mcp'|'template'|'workflow'
export interface CatalogPublishInput {
  id:string;kind:StoredCatalogKind;scope?:'organization'|'workspace'|'public';workspaceId?:string
  version:string;name:string;description?:string;dependencies?:{id:string;version?:string}[];capabilities?:string[]
  metadata?:Record<string,unknown>;blob?:{ref:string;sha256:string;size:number};expectedRevision?:number
}
export interface CatalogGrantRevision {revision:number;grant_id:string}
export interface ResolvedCatalogVersion {
  item_id:string;version_id:string;version:string;review_revision:number;catalog_epoch:number;kind:StoredCatalogKind;name:string
  blob_ref:string|null;sha256:string|null;size:number;metadata:Record<string,unknown>;dependencies:{id:string;version?:string}[]
  source:'workspace_pool'|'agent_binding'|'agent_portable';grant_id:string
}
function text(value:unknown,max=200,empty=false):asserts value is string {
  if(typeof value!=='string'||value.length>max||value.includes('\0')||(!empty&&!value.trim()))throw invalid()
}
function revision(value:unknown):asserts value is number {if(!Number.isInteger(value)||Number(value)<1||Number(value)>=2147483647)throw invalid()}
export function catalogMcpConfiguration(metadata:Record<string,unknown>){
  text(metadata.url,4096)
  let url:URL;try{url=new URL(metadata.url as string)}catch{throw invalid()}
  if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw invalid()
  const transport=metadata.transport??'http'
  if(transport!=='http'&&transport!=='sse')throw invalid()
  return {transport:transport as 'http'|'sse',url:url.toString()}
}
export function catalogMcpDigest(configuration:ReturnType<typeof catalogMcpConfiguration>){
  return createHash('sha256').update(JSON.stringify({transport:configuration.transport,url:configuration.url})).digest('hex')
}
function page(limit:number,offset:number){if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(offset)||offset<0||offset>1000000)throw invalid()}
function sameRevision(row:Row,expected?:CatalogGrantRevision){
  if(!expected||row.revision!==expected.revision||row.grant_id!==expected.grant_id)throw conflict()
}
function iso(value:unknown){return value instanceof Date?value.toISOString():value}
function view(row:Row):Row{return {...row,size:row.size===undefined?undefined:Number(row.size),created_at:iso(row.created_at),updated_at:iso(row.updated_at),reviewed_at:iso(row.reviewed_at)}}
const itemProjection=`SELECT i.*,v.id AS version_id,v.version,v.name,v.description,v.dependencies,v.capabilities,v.metadata,v.review_status,
  EXISTS(SELECT 1 FROM public.catalog_versions pending WHERE pending.item_id=i.id AND pending.review_status='pending') AS has_pending_version,
  v.review_revision,v.published_by_user_id,u.username AS published_by FROM public.catalog_items i
  LEFT JOIN LATERAL(SELECT v.* FROM public.catalog_versions v WHERE v.item_id=i.id
    ORDER BY (v.id=i.current_version_id) DESC NULLS LAST,v.created_at DESC,v.id DESC LIMIT 1) v ON true
  LEFT JOIN public.users u ON u.id=v.published_by_user_id`

/** Catalog metadata is authoritative in SQL. Blob I/O is performed by an authenticated
 * service before publication/after authorization, never by accepting a client path. */
export class PostgresCatalogStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope})}
  private transaction<T>(work:(c:PoolClient)=>Promise<T>){
    return this.database.withScope(this.scope,async c=>{
      await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
      return work(c)
    }).catch(error=>{if(['23503','23505','23514'].includes((error as {code?:string}).code??''))throw conflict();throw error})
  }
  private async itemLock(c:PoolClient,id:string,write=false){
    text(id);await c.query(`SELECT ${write?'pg_advisory_xact_lock':'pg_advisory_xact_lock_shared'}(hashtextextended($1,1937337964))`,['catalog:'+id])
  }
  private async workspace(c:PoolClient,id:string,manage=false){
    text(id);await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337955))',[this.scope.organizationId+':'+id])
    const row=(await c.query('SELECT *,public.synbeat_catalog_workspace(id,$2) AS allowed FROM public.workspaces WHERE id=$1',[id,manage])).rows[0]
    if(!row)throw missing();if(!row.allowed)throw forbidden();return row
  }
  private async ownedAgent(c:PoolClient,id:string){
    text(id);const row=(await c.query('SELECT id FROM public.agents WHERE id=$1 AND user_id=$2 FOR SHARE',[id,this.scope.userId])).rows[0]
    if(!row)throw missing()
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337965))',[this.scope.organizationId+':'+id])
  }
  private async item(c:PoolClient,id:string){
    const row=(await c.query(`SELECT i.*,public.synbeat_catalog_actor(organization_id,owner_user_id,scope,workspace_id,false) AS can_manage,
      public.synbeat_catalog_actor(organization_id,owner_user_id,scope,workspace_id,true) AS can_review FROM public.catalog_items i WHERE id=$1`,[id])).rows[0]
    if(!row)throw missing();return row
  }
  private async governedItem(c:PoolClient,id:string){
    // Workspace membership changes take this lock too. Keep workspace -> item
    // ordering, then read permission again after any pending removal commits.
    const initial=await this.item(c,id)
    if(initial.workspace_id)await this.workspace(c,initial.workspace_id)
    await this.itemLock(c,id,true)
    return this.item(c,id)
  }
  private async publicationTarget(c:PoolClient,input:Pick<CatalogPublishInput,'id'|'kind'|'scope'|'workspaceId'|'expectedRevision'>){
    const visibility=input.scope??'organization'
    if(input.workspaceId)await this.workspace(c,input.workspaceId)
    await this.itemLock(c,input.id,true)
    let item=(await c.query('SELECT * FROM public.catalog_items WHERE id=$1',[input.id])).rows[0]
    if(item){
      item=await this.item(c,input.id)
      if(!item.can_manage||item.organization_id!==this.scope.organizationId)throw forbidden()
      if(item.revision!==input.expectedRevision||item.kind!==input.kind||item.scope!==visibility||item.workspace_id!==(input.workspaceId??null)
        ||['suspended','deleted'].includes(item.lifecycle_status))throw conflict()
    }else if(input.expectedRevision!==undefined)throw conflict()
    return item
  }
  /** Preflight before blob publication; publish repeats this in its commit transaction. */
  async authorizePublication(input:Pick<CatalogPublishInput,'id'|'kind'|'scope'|'workspaceId'|'expectedRevision'>){
    text(input.id)
    if(!['skill','mcp','template','workflow'].includes(input.kind)||!['organization','workspace','public'].includes(input.scope??'organization')
      ||(input.scope==='workspace')!==Boolean(input.workspaceId))throw invalid()
    if(input.expectedRevision!==undefined)revision(input.expectedRevision)
    await this.transaction(c=>this.publicationTarget(c,input))
  }
  private async audit(c:PoolClient,item:Row,action:string,details:Record<string,unknown>,workspace:string|null=null,agent:string|null=null){
    await c.query(`INSERT INTO public.catalog_events(organization_id,actor_user_id,item_id,workspace_id,agent_id,action,details)
      VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)`,[workspace||agent?this.scope.organizationId:item.organization_id,this.scope.userId,item.id,workspace,agent,action,JSON.stringify(details)])
  }
  async get(id:string){text(id);return this.database.withScope(this.scope,async c=>{const row=(await c.query(itemProjection+' WHERE i.id=$1',[id])).rows[0];if(!row)throw missing();return view(row)})}
  async list(options:{kind?:StoredCatalogKind;mode?:'visible'|'mine'|'organization'|'public_review';limit?:number;offset?:number}={}){
    const {kind,mode='visible',limit=50,offset=0}=options;page(limit,offset)
    if(kind&&!['skill','mcp','template','workflow'].includes(kind)||!['visible','mine','organization','public_review'].includes(mode))throw invalid()
    return this.database.withScope(this.scope,async c=>{
      if(mode==='organization'&&!(await c.query("SELECT public.synbeat_catalog_actor($1,NULL,'organization',NULL,true) AS allowed",[this.scope.organizationId])).rows[0].allowed)throw forbidden()
      if(mode==='public_review'&&!(await c.query("SELECT public.synbeat_catalog_actor(NULL,NULL,'public',NULL,true) AS allowed")).rows[0].allowed)throw forbidden()
      const rows=(await c.query(itemProjection+` WHERE ($1::text IS NULL OR i.kind=$1) AND CASE $2::text
        WHEN 'visible' THEN i.lifecycle_status='active' AND v.review_status='approved'
        WHEN 'mine' THEN i.organization_id=$3::text AND i.owner_user_id=$4::integer
        WHEN 'organization' THEN i.organization_id=$3::text ELSE i.scope='public' END
        AND i.lifecycle_status<>'deleted' ORDER BY i.created_at DESC,i.id DESC LIMIT $5 OFFSET $6`,[kind??null,mode,this.scope.organizationId,this.scope.userId,limit+1,offset])).rows
      return {items:rows.slice(0,limit).map(view),next_offset:rows.length>limit?offset+limit:null}
    })
  }
  async versions(id:string,limit=50,offset=0){text(id);page(limit,offset);return this.database.withScope(this.scope,async c=>{
    await this.item(c,id);const rows=(await c.query('SELECT * FROM public.catalog_versions WHERE item_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3',[id,limit+1,offset])).rows
    return {items:rows.slice(0,limit).map(view),next_offset:rows.length>limit?offset+limit:null}
  })}
  async publish(input:CatalogPublishInput){
    text(input.id);text(input.name);text(input.version,128);text(input.description??'',8000,true)
    const visibility=input.scope??'organization',dependencies=input.dependencies??[],capabilities=input.capabilities??[],metadata=input.metadata??{}
    if(!['skill','mcp','template','workflow'].includes(input.kind)||!['organization','workspace','public'].includes(visibility)
      ||(visibility==='workspace')!==Boolean(input.workspaceId)||!Array.isArray(dependencies)||dependencies.length>32
      ||!Array.isArray(capabilities)||capabilities.length>128||!metadata||typeof metadata!=='object'||Array.isArray(metadata))throw invalid()
    const seen=new Set<string>();for(const d of dependencies){if(!d||typeof d!=='object')throw invalid();text(d.id);if(d.version!==undefined)text(d.version,128);if(d.id===input.id||seen.has(d.id))throw invalid();seen.add(d.id)}
    capabilities.forEach(value=>text(value,200));if(Buffer.byteLength(JSON.stringify(metadata))>128*1024)throw invalid()
    if(input.kind==='mcp'){catalogMcpConfiguration(metadata);if(input.blob)throw invalid()}
    if(input.blob){const b=input.blob;if(!/^catalog\/[a-f0-9]{24,64}\.zip$/.test(b.ref)||!/^[a-f0-9]{64}$/.test(b.sha256)||!Number.isInteger(b.size)||b.size<1||b.size>50*1024*1024)throw invalid()}
    else if(input.kind==='skill')throw invalid()
    if(input.expectedRevision!==undefined)revision(input.expectedRevision)
    return this.transaction(async c=>{
      let item=await this.publicationTarget(c,input)
      if(!item){
        await c.query(`INSERT INTO public.catalog_items(id,organization_id,owner_user_id,scope,workspace_id,kind) VALUES($1,$2,$3,$4,$5,$6)`,
          [input.id,this.scope.organizationId,this.scope.userId,visibility,input.workspaceId??null,input.kind]);item=await this.item(c,input.id)
      }
      // Public publication always receives an explicit platform review, including admin uploads.
      const approved=visibility!=='public'&&item.can_review,id=randomUUID()
      const version=(await c.query(`INSERT INTO public.catalog_versions(id,organization_id,item_id,kind,version,name,description,dependencies,capabilities,metadata,
        blob_ref,sha256,size,published_by_user_id,review_status,reviewed_by_user_id,reviewed_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11,$12,$13,$14,$15,$16,CASE WHEN $16::integer IS NULL THEN NULL ELSE clock_timestamp() END) RETURNING *`,
        [id,this.scope.organizationId,input.id,input.kind,input.version,input.name,input.description??'',JSON.stringify(dependencies),JSON.stringify(capabilities),JSON.stringify(metadata),
          input.blob?.ref??null,input.blob?.sha256??null,input.blob?.size??0,this.scope.userId,approved?'approved':'pending',approved?this.scope.userId:null])).rows[0]
      const updated=(await c.query(`UPDATE public.catalog_items SET revision=revision+1,updated_at=clock_timestamp(),
        current_version_id=CASE WHEN $2 THEN $3 ELSE current_version_id END,lifecycle_status=CASE WHEN $2 THEN 'active' ELSE lifecycle_status END WHERE id=$1 RETURNING *`,[input.id,approved,id])).rows[0]
      await this.audit(c,item,'published',{version_id:id,version:input.version,review_status:version.review_status})
      return {item:view(updated),version:view(version)}
    })
  }
  async review(id:string,versionId:string,status:'approved'|'rejected'|'revoked',expectedItemRevision:number,expectedReviewRevision:number,reason=''){
    text(id);text(versionId);revision(expectedItemRevision);revision(expectedReviewRevision);text(reason,1000,true)
    if(!['approved','rejected','revoked'].includes(status)||(status!=='approved'&&!reason.trim()))throw invalid()
    return this.transaction(async c=>{
      const item=await this.governedItem(c,id);if(!item.can_review)throw forbidden()
      if(item.revision!==expectedItemRevision||item.lifecycle_status==='deleted')throw conflict()
      const old=(await c.query('SELECT * FROM public.catalog_versions WHERE id=$1 AND item_id=$2',[versionId,id])).rows[0]
      if(!old)throw missing();if(old.review_revision!==expectedReviewRevision)throw conflict()
      const updated=(await c.query(`UPDATE public.catalog_versions SET review_status=$3,review_revision=review_revision+1,reviewed_by_user_id=$4,
        reviewed_at=clock_timestamp(),review_reason=$5 WHERE id=$1 AND item_id=$2 RETURNING *`,[versionId,id,status,this.scope.userId,reason])).rows[0]
      await c.query(`UPDATE public.catalog_items SET revision=revision+1,updated_at=clock_timestamp(),
        current_version_id=CASE WHEN $2='approved' THEN $3 ELSE current_version_id END,
        lifecycle_status=CASE WHEN lifecycle_status='suspended' THEN lifecycle_status WHEN $2='approved' THEN 'active'
          WHEN current_version_id=$3 AND $2='revoked' THEN 'unlisted' ELSE lifecycle_status END WHERE id=$1`,[id,status,versionId])
      await this.audit(c,item,'reviewed',{version_id:versionId,status,review_revision:updated.review_revision,reason})
      return view(updated)
    })
  }
  async lifecycle(id:string,status:'active'|'unlisted'|'suspended'|'deleted',expectedRevision:number,reason=''){
    text(id);revision(expectedRevision);text(reason,1000,true);if(!['active','unlisted','suspended','deleted'].includes(status))throw invalid()
    return this.transaction(async c=>{
      const item=await this.governedItem(c,id)
      if(!item.can_manage&&!item.can_review)throw forbidden()
      if((status==='suspended'||item.lifecycle_status==='suspended')&&!item.can_review)throw forbidden()
      if(item.revision!==expectedRevision||item.lifecycle_status==='deleted')throw conflict()
      const updated=(await c.query(`UPDATE public.catalog_items SET lifecycle_status=$2,grant_epoch=grant_epoch+CASE WHEN $2='suspended' AND lifecycle_status<>'suspended' THEN 1 ELSE 0 END,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,[id,status])).rows[0]
      await this.audit(c,item,'lifecycle',{status,reason,revision:updated.revision});return view(updated)
    })
  }
  private async usable(c:PoolClient,id:string,versionId?:string,active=true){
    const item=await this.item(c,id)
    if(!(active?['active']:['active','unlisted']).includes(item.lifecycle_status))throw conflict()
    const version=(await c.query('SELECT * FROM public.catalog_versions WHERE item_id=$1 AND id=$2 AND review_status=\'approved\'',[id,versionId??item.current_version_id])).rows[0]
    if(!version)throw conflict();return {item,version}
  }
  async artifact(id:string,versionId?:string){text(id);if(versionId)text(versionId);return this.transaction(async c=>{await this.itemLock(c,id);const {version}=await this.usable(c,id,versionId);return view(version)})}
  /** Configuration only: this does not grant network access or execution authority.
   * An immutable version ID is mandatory; publication must not move an installed endpoint. */
  async mcpConfiguration(id:string,versionId:string){
    text(id);text(versionId)
    return this.transaction(async c=>{
      await this.itemLock(c,id)
      const {item,version}=await this.usable(c,id,versionId,false)
      if(item.kind!=='mcp')throw missing()
      const configuration=catalogMcpConfiguration(version.metadata)
      return {id:item.id,version_id:version.id,version:version.version,name:version.name,...configuration,
        sha256:catalogMcpDigest(configuration),
        review_revision:version.review_revision,catalog_epoch:item.grant_epoch}
    })
  }
  /** Moderators need the exact pending package for review; consumers only get approved content. */
  async downloadArtifact(id:string,versionId?:string){text(id);if(versionId)text(versionId);return this.transaction(async c=>{
    await this.itemLock(c,id);const item=await this.item(c,id)
    if(item.lifecycle_status==='deleted')throw missing()
    const version=(await c.query('SELECT * FROM public.catalog_versions WHERE item_id=$1 AND id=$2',[id,versionId??item.current_version_id])).rows[0]
    if(!version)throw missing()
    if(!item.can_manage&&!item.can_review&&(version.review_status!=='approved'||!['active','unlisted'].includes(item.lifecycle_status)))throw forbidden()
    return view({...version,catalog_epoch:item.grant_epoch,lifecycle_status:item.lifecycle_status})
  })}
  async status(){return this.database.withScope(this.scope,async c=>{
    const row=(await c.query(`SELECT count(*) FILTER(WHERE kind='skill')::int AS skills,count(*) FILTER(WHERE kind='mcp')::int AS mcps FROM (
      ${itemProjection} WHERE i.lifecycle_status='active' AND v.review_status='approved') visible`)).rows[0]
    return {configured:true,root:null,skills:row.skills,mcps:row.mcps}
  })}
  async installs(workspace?:string,limit=100,offset=0){if(workspace!==undefined)text(workspace);page(limit,offset);return this.database.withScope(this.scope,async c=>{
    if(workspace!==undefined&&!(await c.query('SELECT id FROM public.workspaces WHERE id=$1',[workspace])).rowCount)throw missing()
    const rows=(await c.query(`SELECT b.*,v.version,v.name,i.lifecycle_status,v.review_status,
      (b.enabled AND v.review_status='approved' AND v.review_revision=b.review_revision AND i.grant_epoch=b.catalog_epoch AND i.lifecycle_status IN ('active','unlisted')) AS usable
      FROM public.catalog_installs b LEFT JOIN public.catalog_versions v ON v.id=b.version_id LEFT JOIN public.catalog_items i ON i.id=b.item_id
      WHERE b.organization_id=$1 AND ($2::text IS NULL OR b.workspace_id=$2) ORDER BY b.workspace_id,b.item_id LIMIT $3 OFFSET $4`,[this.scope.organizationId,workspace??null,limit+1,offset])).rows
    return {items:rows.slice(0,limit).map(view),next_offset:rows.length>limit?offset+limit:null}
  })}
  async install(workspace:string,id:string,versionId?:string,expected?:CatalogGrantRevision){
    text(id);if(versionId)text(versionId);return this.transaction(async c=>{
      await this.workspace(c,workspace,true);await this.itemLock(c,id)
      const {item,version}=await this.usable(c,id,versionId)
      if(item.scope==='workspace'&&item.workspace_id!==workspace)throw forbidden()
      const old=(await c.query('SELECT * FROM public.catalog_installs WHERE workspace_id=$1 AND item_id=$2',[workspace,id])).rows[0]
      if(old&&old.enabled&&old.version_id===version.id&&old.review_revision===version.review_revision&&old.catalog_epoch===item.grant_epoch){if(expected)sameRevision(old,expected);return view(old)}
      if(old)sameRevision(old,expected);else if(expected)throw conflict()
      const total=(await c.query('SELECT count(*)::int AS n FROM public.catalog_installs WHERE workspace_id=$1 AND enabled',[workspace])).rows[0].n
      if((!old||!old.enabled)&&total>=128)throw new CatalogStoreError(409,'空间安装数量已达上限。')
      const deps=version.dependencies as {id:string;version?:string}[]
      if(deps.length){const installed=(await c.query(`SELECT i.item_id,v.version FROM public.catalog_installs i JOIN public.catalog_versions v ON v.id=i.version_id
        JOIN public.catalog_items c ON c.id=i.item_id WHERE i.workspace_id=$1 AND i.enabled AND v.review_status='approved'
        AND v.review_revision=i.review_revision AND c.grant_epoch=i.catalog_epoch AND c.lifecycle_status IN ('active','unlisted')`,[workspace])).rows
        if(deps.some(d=>!installed.some(v=>v.item_id===d.id&&(!d.version||d.version==='*'||d.version===v.version))))throw new CatalogStoreError(409,'请先安装此版本需要的依赖。')}
      const row=(await c.query(`INSERT INTO public.catalog_installs(organization_id,workspace_id,item_id,version_id,review_revision,catalog_epoch,installed_by_user_id)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(organization_id,workspace_id,item_id) DO UPDATE SET version_id=excluded.version_id,
          review_revision=excluded.review_revision,catalog_epoch=excluded.catalog_epoch,installed_by_user_id=excluded.installed_by_user_id,enabled=true,revision=catalog_installs.revision+1,
          grant_id=gen_random_uuid(),updated_at=clock_timestamp() RETURNING *`,[this.scope.organizationId,workspace,id,version.id,version.review_revision,item.grant_epoch,this.scope.userId])).rows[0]
      await this.audit(c,item,'installed',{version_id:version.id,grant_id:row.grant_id},workspace);return view(row)
    })
  }
  async uninstall(workspace:string,id:string,expected:CatalogGrantRevision){text(id);return this.transaction(async c=>{
    await this.workspace(c,workspace,true)
    const old=(await c.query('SELECT * FROM public.catalog_installs WHERE workspace_id=$1 AND item_id=$2',[workspace,id])).rows[0]
    if(!old)throw missing();sameRevision(old,expected)
    const row=(await c.query(`UPDATE public.catalog_installs SET enabled=false,revision=revision+1,grant_id=gen_random_uuid(),
      installed_by_user_id=$3,updated_at=clock_timestamp() WHERE workspace_id=$1 AND item_id=$2 RETURNING *`,[workspace,id,this.scope.userId])).rows[0]
    await this.audit(c,{id,organization_id:this.scope.organizationId},'uninstalled',{grant_id:old.grant_id},workspace);return view(row)
  })}
  async portableSkills(agent:string,limit=100,offset=0,includeDisabled=false){page(limit,offset);return this.transaction(async c=>{await this.ownedAgent(c,agent)
    const rows=(await c.query(`SELECT b.*,v.version,i.lifecycle_status,v.review_status,v.name,v.description,
      (b.enabled AND v.review_status='approved' AND v.review_revision=b.review_revision AND i.grant_epoch=b.catalog_epoch AND i.lifecycle_status IN ('active','unlisted')) AS usable
      FROM public.agent_portable_skill_bindings b LEFT JOIN public.catalog_versions v ON v.id=b.version_id
      LEFT JOIN public.catalog_items i ON i.id=b.item_id WHERE b.agent_id=$1 AND (b.enabled OR $4::boolean) ORDER BY b.item_id LIMIT $2 OFFSET $3`,[agent,limit+1,offset,includeDisabled])).rows
    return {items:rows.slice(0,limit).map(view),next_offset:rows.length>limit?offset+limit:null}
  })}
  async attach(agent:string,id:string,versionId?:string,expected?:CatalogGrantRevision){text(id);if(versionId)text(versionId);return this.transaction(async c=>{
    await this.ownedAgent(c,agent);await this.itemLock(c,id)
    const {item,version}=await this.usable(c,id,versionId);if(item.kind!=='skill'||item.scope==='workspace')throw forbidden()
    const old=(await c.query('SELECT * FROM public.agent_portable_skill_bindings WHERE agent_id=$1 AND item_id=$2',[agent,id])).rows[0]
    if(old&&old.enabled&&old.version_id===version.id&&old.review_revision===version.review_revision&&old.catalog_epoch===item.grant_epoch){if(expected)sameRevision(old,expected);return view(old)}
    if(old)sameRevision(old,expected);else if(expected)throw conflict()
    if((!old||!old.enabled)&&(await c.query('SELECT count(*)::int AS n FROM public.agent_portable_skill_bindings WHERE agent_id=$1 AND enabled',[agent])).rows[0].n>=128)throw new CatalogStoreError(409,'智能体技能数量已达上限。')
    const row=(await c.query(`INSERT INTO public.agent_portable_skill_bindings(organization_id,owner_user_id,agent_id,item_id,version_id,review_revision,catalog_epoch)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(organization_id,agent_id,item_id) DO UPDATE SET version_id=excluded.version_id,
        review_revision=excluded.review_revision,catalog_epoch=excluded.catalog_epoch,enabled=true,revision=agent_portable_skill_bindings.revision+1,
        grant_id=gen_random_uuid(),updated_at=clock_timestamp() RETURNING *`,[this.scope.organizationId,this.scope.userId,agent,id,version.id,version.review_revision,item.grant_epoch])).rows[0]
    await this.audit(c,item,'attached',{version_id:version.id,grant_id:row.grant_id},null,agent);return view(row)
  })}
  async detach(agent:string,binding:string,expected:CatalogGrantRevision){text(binding);return this.transaction(async c=>{
    await this.ownedAgent(c,agent);const old=(await c.query('SELECT * FROM public.agent_portable_skill_bindings WHERE agent_id=$1 AND id=$2',[agent,binding])).rows[0]
    if(!old)throw missing();sameRevision(old,expected)
    const row=(await c.query(`UPDATE public.agent_portable_skill_bindings SET enabled=false,revision=revision+1,grant_id=gen_random_uuid(),
      updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,[binding])).rows[0]
    await this.audit(c,{id:old.item_id,organization_id:this.scope.organizationId},'detached',{grant_id:old.grant_id},null,agent);return view(row)
  })}
  async bind(agent:string,workspace:string,id:string,expected?:CatalogGrantRevision){text(id);return this.transaction(async c=>{
    await this.workspace(c,workspace);await this.ownedAgent(c,agent);await this.itemLock(c,id)
    const install=(await c.query('SELECT * FROM public.catalog_installs WHERE workspace_id=$1 AND item_id=$2 AND enabled',[workspace,id])).rows[0]
    if(!install)throw conflict();const {item,version}=await this.usable(c,id,install.version_id,false)
    if(version.review_revision!==install.review_revision||item.grant_epoch!==install.catalog_epoch)throw conflict()
    const old=(await c.query('SELECT * FROM public.agent_catalog_bindings WHERE agent_id=$1 AND workspace_id=$2 AND item_id=$3',[agent,workspace,id])).rows[0]
    if(old&&old.enabled&&old.install_grant_id===install.grant_id){if(expected)sameRevision(old,expected);return view(old)}
    if(old)sameRevision(old,expected);else if(expected)throw conflict()
    if((!old||!old.enabled)&&(await c.query('SELECT count(*)::int AS n FROM public.agent_catalog_bindings WHERE agent_id=$1 AND workspace_id=$2 AND enabled',[agent,workspace])).rows[0].n>=128)throw new CatalogStoreError(409,'智能体空间技能数量已达上限。')
    const row=(await c.query(`INSERT INTO public.agent_catalog_bindings(organization_id,workspace_id,owner_user_id,agent_id,item_id,version_id,review_revision,catalog_epoch,install_grant_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(organization_id,workspace_id,agent_id,item_id) DO UPDATE SET version_id=excluded.version_id,
        review_revision=excluded.review_revision,catalog_epoch=excluded.catalog_epoch,install_grant_id=excluded.install_grant_id,enabled=true,revision=agent_catalog_bindings.revision+1,
        grant_id=gen_random_uuid(),updated_at=clock_timestamp() RETURNING *`,[this.scope.organizationId,workspace,this.scope.userId,agent,id,version.id,version.review_revision,item.grant_epoch,install.grant_id])).rows[0]
    await this.audit(c,item,'bound',{version_id:version.id,grant_id:row.grant_id},workspace,agent);return view(row)
  })}
  async bindings(agent:string,workspace:string,limit=100,offset=0){text(workspace);page(limit,offset);return this.transaction(async c=>{
    await this.ownedAgent(c,agent)
    if(!(await c.query('SELECT id FROM public.workspaces WHERE id=$1',[workspace])).rowCount)throw missing()
    const rows=(await c.query(`SELECT b.*,v.version,v.name,
      (b.enabled AND s.enabled AND b.install_grant_id=s.grant_id AND v.review_status='approved'
        AND b.review_revision=v.review_revision AND b.catalog_epoch=i.grant_epoch AND i.lifecycle_status IN ('active','unlisted')) AS usable
      FROM public.agent_catalog_bindings b LEFT JOIN public.catalog_installs s ON s.workspace_id=b.workspace_id AND s.item_id=b.item_id
      LEFT JOIN public.catalog_versions v ON v.id=b.version_id LEFT JOIN public.catalog_items i ON i.id=b.item_id
      WHERE b.agent_id=$1 AND b.workspace_id=$2 ORDER BY b.item_id LIMIT $3 OFFSET $4`,[agent,workspace,limit+1,offset])).rows
    return {items:rows.slice(0,limit).map(view),next_offset:rows.length>limit?offset+limit:null}
  })}
  async unbind(agent:string,workspace:string,id:string,expected:CatalogGrantRevision,byBindingId=false){text(id);return this.transaction(async c=>{
    await this.workspace(c,workspace);await this.ownedAgent(c,agent)
    const old=(await c.query(`SELECT * FROM public.agent_catalog_bindings WHERE agent_id=$1 AND workspace_id=$2 AND ${byBindingId?'id':'item_id'}=$3`,[agent,workspace,id])).rows[0]
    if(!old)throw missing();sameRevision(old,expected)
    const row=(await c.query(`UPDATE public.agent_catalog_bindings SET enabled=false,revision=revision+1,grant_id=gen_random_uuid(),updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,[old.id])).rows[0]
    await this.audit(c,{id:old.item_id,organization_id:this.scope.organizationId},'unbound',{grant_id:old.grant_id},workspace,agent);return view(row)
  })}
  /** Private capability resolution only. Group portable grants require a separate
   * room selection and must never call this method with the owner's whole library. */
  async resolvePrivate(agent:string,workspace:string):Promise<{valid:ResolvedCatalogVersion[];invalid:string[];skipped:string[]}>{
    return this.transaction(async c=>{
      const space=await this.workspace(c,workspace);if(space.visibility!=='personal')throw forbidden()
      await this.ownedAgent(c,agent)
      const candidates=(await c.query(`SELECT item_id,version_id,review_revision,catalog_epoch,grant_id,NULL::uuid AS install_grant_id,'workspace_pool' AS source
        FROM public.catalog_installs WHERE workspace_id=$2 AND enabled UNION ALL
        SELECT item_id,version_id,review_revision,catalog_epoch,grant_id,install_grant_id,'agent_binding' AS source
        FROM public.agent_catalog_bindings WHERE agent_id=$1 AND workspace_id=$2 AND enabled UNION ALL
        SELECT item_id,version_id,review_revision,catalog_epoch,grant_id,NULL::uuid,'agent_portable' AS source
        FROM public.agent_portable_skill_bindings WHERE agent_id=$1 AND enabled LIMIT 385`,[agent,workspace])).rows
      if(candidates.length>384)throw new CatalogStoreError(409,'技能授权数量超过执行上限。')
      for(const id of [...new Set(candidates.map(row=>row.item_id as string))].sort())await this.itemLock(c,id)
      const versions=(await c.query(`SELECT v.*,i.lifecycle_status,i.grant_epoch,i.scope,i.workspace_id,i.id AS catalog_item_id,i.kind AS item_kind
        FROM public.catalog_items i LEFT JOIN public.catalog_versions v ON v.item_id=i.id AND v.id=ANY($1::text[])
        WHERE i.id=ANY($2::text[])`,[candidates.map(row=>row.version_id),candidates.map(row=>row.item_id)])).rows
      const index=new Map(versions.map(row=>[row.id,row])),selected=new Map<string,ResolvedCatalogVersion>(),invalid:string[]=[],skipped:string[]=[]
      const kinds=new Map(versions.map(row=>[row.catalog_item_id,row.item_kind]))
      const rank:Record<string,number>={workspace_pool:0,agent_binding:1,agent_portable:2}
      candidates.sort((a,b)=>rank[a.source]-rank[b.source]||a.item_id.localeCompare(b.item_id))
      for(const candidate of candidates){
        if(selected.has(candidate.item_id))continue
        const v=index.get(candidate.version_id),label=candidate.item_id+'@'+candidate.version_id
        const install=candidates.find(row=>row.source==='workspace_pool'&&row.item_id===candidate.item_id)
        const valid=v&&v.review_status==='approved'&&v.review_revision===candidate.review_revision&&v.grant_epoch===candidate.catalog_epoch&&['active','unlisted'].includes(v.lifecycle_status)
          &&(v.scope!=='workspace'||v.workspace_id===workspace)
          &&(candidate.source!=='agent_binding'||(install&&install.grant_id===candidate.install_grant_id&&install.version_id===candidate.version_id
            &&install.review_revision===candidate.review_revision&&install.catalog_epoch===candidate.catalog_epoch))
        if(!valid){
          // MCP and bindings whose item is no longer visible grant nothing to new attempts.
          // Keep their receipts for explicit reconfiguration and pinned-attempt checks.
          const kind=kinds.get(candidate.item_id)
          const skip=candidate.source==='workspace_pool'||candidate.source==='agent_binding'&&(kind==='mcp'||kind===undefined)
          const unavailable=skip?skipped:invalid
          unavailable.push(label)
          continue
        }
        selected.set(candidate.item_id,{item_id:candidate.item_id,version_id:v.id,version:v.version,review_revision:v.review_revision,catalog_epoch:v.grant_epoch,kind:v.kind,name:v.name,
          blob_ref:v.blob_ref,sha256:v.sha256,size:Number(v.size),metadata:v.metadata,dependencies:v.dependencies,source:candidate.source,grant_id:candidate.grant_id})
      }
      // Removing one unavailable dependency can invalidate its dependants too.
      let changed=true
      while(changed){changed=false;for(const [id,v] of selected){if(v.dependencies.some(d=>{const dep=selected.get(d.id);return !dep||(d.version&&d.version!=='*'&&d.version!==dep.version)})){
        selected.delete(id);(v.source==='workspace_pool'||v.kind==='mcp'?skipped:invalid).push(id+'@'+v.version_id);changed=true
      }}}
      return {valid:[...selected.values()],invalid,skipped}
    })
  }
}
