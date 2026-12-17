import type {PoolClient} from 'pg'
import {type PostgresDatabase,type TenantScope} from './client.js'
import {type PostgresModelService,ModelStoreError} from './models.js'
import {ModelUsageError} from './modelUsage.js'

export interface OfficialModelSettings {
  provider_id:string;model:string;models?:string[];version:number;user_daily_requests:number;org_daily_requests:number;concurrent_requests:number;task_requests:number
  /** Per-request output budget of the pool. The gateway enforces it and never sends more upstream. */
  max_output_tokens:number
}
export interface OfficialProviderPoolInfo {
  models:string[];defaultModel:string|null
}

/** Enforce official beta pool model allowlist at configuration/binding time, before any RunGrant is issued. */
export async function assertOfficialModelAllowed(c:PoolClient,providerOrganizationId:string,providerId:string,model:string) {
  const registered=(await c.query('SELECT model FROM public.official_model_models WHERE organization_id=$1 AND provider_id=$2 ORDER BY model',[providerOrganizationId,providerId])).rows as {model:string}[]
  if(registered.length&&!registered.some(r=>r.model===model)) {
    throw new ModelUsageError(422,`该模型服务为内测额度池，仅允许选择已登记的内测模型（${registered.map(r=>r.model).join('、')}）。`)
  }
}

/** Read official-pool registration metadata visible to the current tenant scope, keyed by `${organizationId}:${providerId}`. */
export async function officialModelPools(database:PostgresDatabase,scope:TenantScope):Promise<Map<string,OfficialProviderPoolInfo>> {
  const {registered,defaults}=await database.withScope(scope,async c=>({
    registered:(await c.query('SELECT organization_id,provider_id,model FROM public.official_model_models ORDER BY model')).rows as {organization_id:string;provider_id:string;model:string}[],
    defaults:(await c.query('SELECT organization_id,provider_id,model FROM public.official_model_settings')).rows as {organization_id:string;provider_id:string;model:string}[],
  }))
  const map=new Map<string,OfficialProviderPoolInfo>()
  for(const row of registered) {
    const key=`${row.organization_id}:${row.provider_id}`
    let entry=map.get(key)
    if(!entry){entry={models:[],defaultModel:null};map.set(key,entry)}
    if(!entry.models.includes(row.model))entry.models.push(row.model)
  }
  for(const row of defaults) {
    const key=`${row.organization_id}:${row.provider_id}`
    const entry=map.get(key)
    if(entry)entry.defaultModel=row.model
  }
  return map
}

export class PostgresOfficialModelStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope,private readonly models:PostgresModelService) {this.scope=Object.freeze({...scope})}
  async view() {
    const {settings,used,registered}=await this.database.withScope(this.scope,async c=>{
      const settings=(await c.query('SELECT provider_id,model,version,user_daily_requests,org_daily_requests,concurrent_requests,task_requests,max_output_tokens FROM public.official_model_settings WHERE organization_id=$1',[this.scope.organizationId])).rows[0]
      const used=(await c.query('SELECT public.synbeat_official_model_used() AS used')).rows[0].used as number
      const registered=settings
        ? ((await c.query('SELECT model FROM public.official_model_models WHERE organization_id=$1 AND provider_id=$2 ORDER BY model',[this.scope.organizationId,settings.provider_id])).rows as {model:string}[]).map(r=>r.model)
        : []
      return {settings,used,registered}
    })
    let configured=false
    if(settings) {
      try {const p=await this.models.forScope(this.scope).get(settings.provider_id);configured=p.organizationId===this.scope.organizationId&&p.userId===null&&p.enabled&&p.apiKeySet&&p.models.includes(settings.model)}
      catch(error) {if(!(error instanceof ModelStoreError&&error.statusCode===404)) throw error}
    }
    return {configured,name:'SynBeat 内测模型',version:0,...settings,registered_models:registered,used_requests:used,remaining_requests:Math.max(0,(settings?.user_daily_requests??0)-used),reset_timezone:'UTC',
      ...(!configured?{reason:'管理员尚未配置可用的内测模型，可在设置中使用自己的模型服务。'}:{})}
  }
  async configure(input:OfficialModelSettings) {
    const v={...input}
    try {await this.database.withScope(this.scope,async c=> {
      // A null model list keeps every previously registered model and adds the default one.
      await c.query('SELECT public.synbeat_configure_official_model($1,$2,$3,$4,$5,$6,$7,$8::text[],$9)',
        [v.provider_id,v.model,v.version,v.user_daily_requests,v.org_daily_requests,v.concurrent_requests,v.task_requests,v.models??null,v.max_output_tokens])
    })} catch(error) {
      const e=error as {code?:string;message?:string}
      if(e.code==='42501') throw new ModelUsageError(403,'只有组织管理员可以配置内测模型。')
      if(e.code==='22023'||e.code==='22P02'||e.code==='22003') throw new ModelUsageError(422,'请选择已启用且具有凭据的组织共享模型，并填写有效额度。')
      if(e.code==='40001') throw new ModelUsageError(409,e.message==='official_provider_already_used'?'该共享服务已被使用，请新建专用内测服务。':'内测模型配置已更新，请刷新后重试。')
      throw error
    }
    return this.view()
  }
}
