import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { modelCapabilities, type ModelCapabilities } from '@synbeat/types'
import { assertPostgresRuntimeRole, withPostgresScope, type TenantScope } from './client.js'
import { ModelCredentialCipher } from './modelCredentialCipher.js'
import { postgresTenantTables } from './tables.js'

export class ModelStoreError extends Error {
  constructor(readonly statusCode:403|404|409|422,message:string) { super(message); this.name='ModelStoreError' }
}
export const modelProviderKinds=['openai','anthropic','deepseek','dashscope','ollama','vllm','custom'] as const
type Kind=typeof modelProviderKinds[number]
export interface ModelProviderRecord {
  id:string; organizationId:string; userId:number|null; kind:Kind; name:string; baseUrl:string;
  models:string[]; modelCapabilities:ModelCapabilities; enabled:boolean; apiKeySet:boolean;
  version:number; createdAt:string; updatedAt:string; organizationName:string|null; canManage:boolean;
}
export interface ModelProviderInput {
  kind?:Kind; name:string; baseUrl?:string; models?:string[]; modelCapabilities?:ModelCapabilities;
  enabled?:boolean; shared?:boolean; apiKey?:string;
}
export type ModelProviderPatch=Partial<Omit<ModelProviderInput,'shared'>> & {clearApiKey?:boolean}
export interface ModelProviderStore {
  list(limit?:number,offset?:number):Promise<ModelProviderRecord[]>
  get(id:string):Promise<ModelProviderRecord>
  create(input:ModelProviderInput):Promise<ModelProviderRecord>
  update(id:string,version:number,input:ModelProviderPatch):Promise<ModelProviderRecord>
  remove(id:string,version:number):Promise<void>
}
/** Trusted server use only. Never serialize this value to HTTP, events or logs. */
export interface ResolvedModelCredential {
  providerId:string; fundingOrganizationId:string; userId:number; version:number;
  model:string; kind:Kind; baseUrl:string; apiKey:string; capabilities:ModelCapabilities[string];
}
const metadata=`p.id,p.organization_id AS "organizationId",p.user_id AS "userId",p.kind,p.name,
  p.base_url AS "baseUrl",p.models,p.model_capabilities AS "modelCapabilities",p.enabled,
  p.credential IS NOT NULL AS "apiKeySet",p.version,p.created_at AS "createdAt",p.updated_at AS "updatedAt",
  CASE WHEN p.organization_id=current_setting('synbeat.organization_id',true) THEN NULL ELSE o.name END AS "organizationName",
  (p.organization_id=current_setting('synbeat.organization_id',true) AND
    (p.user_id=nullif(current_setting('synbeat.user_id',true),'')::integer OR
      (p.user_id IS NULL AND EXISTS (SELECT 1 FROM public.memberships m
        WHERE m.organization_id=p.organization_id AND m.user_id=nullif(current_setting('synbeat.user_id',true),'')::integer
          AND m.status='active' AND m.role IN ('owner','admin'))))) AS "canManage"`
const from='FROM public.llm_providers p JOIN public.organizations o ON o.id=p.organization_id'
const record=(row:any):ModelProviderRecord => ({...row,canManage:Boolean(row.canManage),createdAt:row.createdAt.toISOString(),updatedAt:row.updatedAt.toISOString()})
const unavailable=()=>new ModelStoreError(404,'模型服务不存在或不可用。')
const invalid=()=>new ModelStoreError(422,'模型配置参数无效。')
function string(value:unknown,max:number,empty=false):string {
  if (typeof value!=='string' || /[\u0000-\u001f\u007f]/.test(value) || value.length>max || (!empty && !value.trim())) throw invalid()
  return value.trim()
}
function validate(input:ModelProviderPatch):ModelProviderPatch {
  const result:ModelProviderPatch={}
  if (input.name!==undefined) result.name=string(input.name,120)
  if (input.kind!==undefined) {
    if (!modelProviderKinds.includes(input.kind)) throw invalid()
    result.kind=input.kind
  }
  if (input.baseUrl!==undefined) {
    result.baseUrl=string(input.baseUrl,2048,true)
    if (result.baseUrl) {
      try {
        const url=new URL(result.baseUrl)
        if (!['https:','http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw invalid()
      } catch { throw invalid() }
    }
  }
  if (input.models!==undefined) {
    if (!Array.isArray(input.models) || input.models.length>200) throw invalid()
    result.models=[...new Set(input.models.map(value=>string(value,256)))]
  }
  if (input.modelCapabilities!==undefined) {
    if (!input.modelCapabilities || typeof input.modelCapabilities!=='object' || Array.isArray(input.modelCapabilities)
      || JSON.stringify(input.modelCapabilities).length>64*1024) throw invalid()
    for (const name of Object.keys(input.modelCapabilities)) string(name,256)
    result.modelCapabilities=modelCapabilities(input.modelCapabilities)
  }
  for (const key of ['enabled','clearApiKey'] as const) if (input[key]!==undefined) {
    if (typeof input[key]!=='boolean') throw invalid()
    result[key]=input[key]
  }
  if (input.apiKey!==undefined) {
    result.apiKey=string(input.apiKey,8192,true)
    if (Buffer.byteLength(result.apiKey,'utf8')>8192) throw invalid()
  }
  if (result.clearApiKey && result.apiKey) throw invalid()
  return result
}
function checkVersion(version:number) {
  if (!Number.isInteger(version) || version<1 || version>=2147483647) throw invalid()
}
async function find(client:PoolClient,id:string,lock=false):Promise<ModelProviderRecord> {
  string(id,200)
  const result=await client.query(`SELECT ${metadata} ${from} WHERE p.id=$1${lock?' FOR UPDATE OF p':''}`,[id])
  if (!result.rowCount) throw unavailable()
  return record(result.rows[0])
}
async function lockAccess(client:PoolClient,fundingOrganizationId?:string):Promise<string> {
  try {
    return (await client.query('SELECT public.synbeat_lock_model_access($1) AS role',[fundingOrganizationId??null])).rows[0].role
  } catch (error) {
    if ((error as {code?:string}).code==='42501') throw new ModelStoreError(403,'模型使用权限已失效。')
    throw error
  }
}

/** Separate encrypted-credential pool. No SQLite fallback and no secret cache. */
export class PostgresModelService {
  private constructor(private readonly pool:Pool,private readonly cipher:ModelCredentialCipher) {}
  static async connect(pool:Pool,cipher:ModelCredentialCipher):Promise<PostgresModelService> {
    await assertPostgresRuntimeRole(pool)
    const result=await pool.query(`SELECT has_column_privilege(current_user,'public.llm_providers','credential','SELECT') AS models,
      has_function_privilege(current_user,'public.synbeat_lock_model_access(text)','EXECUTE') AS locks,
      (has_column_privilege(current_user,'public.users','password_hash','SELECT')
        OR has_any_column_privilege(current_user,'public.users','UPDATE')
        OR has_any_column_privilege(current_user,'public.memberships','UPDATE')
        OR EXISTS (SELECT 1 FROM unnest($1::text[]) AS t(name) WHERE has_any_column_privilege(current_user,'public.'||t.name,'SELECT'))) AS unsafe`,[postgresTenantTables.filter(t=>t!=='llm_providers')])
    if (!result.rows[0].models || !result.rows[0].locks || result.rows[0].unsafe) throw new Error('Model service requires its own restricted credential role.')
    return new PostgresModelService(pool,cipher)
  }
  forScope(scope:TenantScope):ModelProviderStore {
    const fixed=Object.freeze({...scope})
    const transaction=<T>(work:(client:PoolClient)=>Promise<T>)=>withPostgresScope(this.pool,fixed,work)
    return {
      list:(limit=100,offset=0)=>transaction(async client=> {
        if (!Number.isInteger(limit) || limit<1 || limit>200 || !Number.isSafeInteger(offset) || offset<0) throw invalid()
        return (await client.query(`SELECT ${metadata} ${from} ORDER BY p.created_at DESC,p.id LIMIT $1 OFFSET $2`,[limit,offset])).rows.map(record)
      }),
      get:id=>transaction(client=>find(client,id)),
      create:input=>transaction(async client=> {
        const fields=validate(input)
        if (!fields.name || (input.shared!==undefined && typeof input.shared!=='boolean')) throw invalid()
        const role=await lockAccess(client)
        if (input.shared && !['owner','admin'].includes(role)) throw new ModelStoreError(403,'只有组织管理员可以发布组织共享的模型凭据。')
        const context={id:randomUUID(),organizationId:fixed.organizationId,userId:input.shared?null:fixed.userId}
        const credential=fields.apiKey?this.cipher.seal(fields.apiKey,context):null
        await client.query(`INSERT INTO public.llm_providers
          (id,organization_id,user_id,kind,name,base_url,models,model_capabilities,enabled,credential)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[context.id,context.organizationId,context.userId,fields.kind??'openai',
          fields.name,fields.baseUrl??'',JSON.stringify(fields.models??[]),JSON.stringify(fields.modelCapabilities??{}),fields.enabled??true,credential])
        return find(client,context.id)
      }),
      update:(id,version,input)=>transaction(async client=> {
        checkVersion(version); const fields=validate(input)
        await lockAccess(client)
        const current=await find(client,id,true)
        if (!current.canManage) throw unavailable()
        if (version!==current.version) throw new ModelStoreError(409,'模型配置已更新，请刷新后重试。')
        const params:unknown[]=[id,version], changes:string[]=[]
        const set=(column:string,value:unknown)=>{params.push(value);changes.push(`${column}=$${params.length}`)}
        if (fields.name!==undefined) set('name',fields.name)
        if (fields.kind!==undefined) set('kind',fields.kind)
        if (fields.baseUrl!==undefined) set('base_url',fields.baseUrl)
        if (fields.models!==undefined) set('models',JSON.stringify(fields.models))
        if (fields.modelCapabilities!==undefined) set('model_capabilities',JSON.stringify(fields.modelCapabilities))
        if (fields.enabled!==undefined) set('enabled',fields.enabled)
        if (fields.clearApiKey) set('credential',null)
        else if (fields.apiKey) set('credential',this.cipher.seal(fields.apiKey,current))
        await client.query(`UPDATE public.llm_providers SET ${[...changes,'version=version+1','updated_at=now()'].join(',')}
          WHERE id=$1 AND version=$2`,params)
        return find(client,id)
      }),
      remove:(id,version)=>transaction(async client=> {
        checkVersion(version); await lockAccess(client)
        const current=await find(client,id,true)
        if (!current.canManage) throw unavailable()
        if (version!==current.version) throw new ModelStoreError(409,'模型配置已更新，请刷新后重试。')
        await client.query('DELETE FROM public.llm_providers WHERE id=$1 AND version=$2',[id,version])
      }),
    }
  }

  /** Only local shared providers may fund interactive workflow planning. Private and other-organization keys are excluded in SQL. */
  async workflowDraftProviders(scope:TenantScope):Promise<ModelProviderRecord[]> {
    return withPostgresScope(this.pool,{...scope},async client=>(await client.query(`SELECT ${metadata} ${from}
      WHERE p.organization_id=$1 AND p.user_id IS NULL AND p.enabled AND jsonb_array_length(p.models)>0 AND length(p.base_url)>0
        AND (p.credential IS NOT NULL OR p.kind IN ('ollama','vllm','custom')) ORDER BY p.created_at,p.id LIMIT 100`,[scope.organizationId])).rows.map(record))
  }
  /** Authorization building block, NOT a RunGrant verifier.
   * Call only after verifying the active run or interactive room action and upstream host policy.
   * Recheck each request; resolved credentials must never be cached or handed to an agent.
   */
  async resolveForUse(scope:TenantScope,id:string,model:string):Promise<ResolvedModelCredential> {
    string(model,256)
    const fixed=Object.freeze({...scope})
    return withPostgresScope(this.pool,fixed,async client=> {
      await lockAccess(client)
      const candidate=await find(client,id)
      await lockAccess(client,candidate.organizationId)
      // Final snapshot checks membership (RLS), enabled state and model allowlist
      // together. An already authorized in-flight upstream call is not recalled.
      const result=await client.query(`SELECT ${metadata},p.credential ${from} WHERE p.id=$1`,[id])
      if (!result.rowCount) throw unavailable()
      const {credential,...raw}=result.rows[0], current=record(raw)
      if (!current.enabled || !current.baseUrl || !current.models.includes(model)
        || (!credential && !['ollama','vllm','custom'].includes(current.kind))) throw unavailable()
      return {providerId:id,fundingOrganizationId:current.organizationId,userId:fixed.userId,version:current.version,
        model,kind:current.kind,baseUrl:current.baseUrl,apiKey:credential?this.cipher.open(credential,current):'',capabilities:current.modelCapabilities[model]??{}}
    })
  }
}
