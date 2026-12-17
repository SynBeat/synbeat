import {createHash,randomBytes,randomUUID} from 'node:crypto'
import {DEFAULT_OFFICIAL_MODEL_MAX_OUTPUT_TOKENS,officialModelOutputTokens} from '@synbeat/types'
import {PostgresDatabase,type TenantScope} from './client.js'
import {PostgresExecutionStore} from './executions.js'

export interface ModelUsageCounts {inputTokens:number|null;outputTokens:number|null;cacheReadTokens:number|null;cacheWriteTokens:number|null}
export type ModelUsageStatus='completed'|'failed'|'cancelled'|'interrupted'
export interface ModelUsageReceipt {id:string;token:string}
export class ModelUsageError extends Error {
  constructor(readonly statusCode:403|409|422|429,message:string,readonly code?:string) {super(message);this.name='ModelUsageError'}
}
const invalid=()=>new ModelUsageError(422,'用量统计参数或范围无效。')
const emptyCounts=():ModelUsageCounts=>({inputTokens:null,outputTokens:null,cacheReadTokens:null,cacheWriteTokens:null})
const integer=(v:unknown)=>{const n=Number(v??0);if(!Number.isSafeInteger(n)||n<0) throw invalid();return n}
const summary=(r:Record<string,any>)=>({input:integer(r.input),output:integer(r.output),total:integer(BigInt(r.input??0)+BigInt(r.output??0)),
  cache_read:integer(r.cache_read),cache_write:integer(r.cache_write),records:integer(r.records),reported:integer(r.reported),partial:integer(r.partial),
  unknown:integer(r.unknown),active:integer(r.active),input_reported:integer(r.input_reported),output_reported:integer(r.output_reported),
  cache_read_reported:integer(r.cache_read_reported),cache_write_reported:integer(r.cache_write_reported)})
const aggregate=`coalesce(sum(input_tokens),0)::text AS input,coalesce(sum(output_tokens),0)::text AS output,
  coalesce(sum(cache_read_tokens),0)::text AS cache_read,coalesce(sum(cache_write_tokens),0)::text AS cache_write,
  count(*)::text AS records,count(*) FILTER (WHERE input_tokens IS NOT NULL AND output_tokens IS NOT NULL)::text AS reported,
  count(*) FILTER (WHERE (input_tokens IS NULL)<>(output_tokens IS NULL))::text AS partial,
  count(*) FILTER (WHERE input_tokens IS NULL AND output_tokens IS NULL)::text AS unknown,count(*) FILTER (WHERE status='active')::text AS active,
  count(input_tokens)::text AS input_reported,count(output_tokens)::text AS output_reported,
  count(cache_read_tokens)::text AS cache_read_reported,count(cache_write_tokens)::text AS cache_write_reported`
/** Internal begin/finish plus bounded aggregate reads. No transcript or model key is stored. */
export class PostgresModelUsageStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope) {this.scope=Object.freeze({...scope})}
  async isOfficial(providerOrganizationId:string,providerId:string,model:string):Promise<boolean> {
    return (await this.officialOutputLimit(providerOrganizationId,providerId,model))!==null
  }
  /** The beta pool's per-request output budget for a registered model, or null for
   * a personal provider. Read once per gateway request; the Hub may lower it further. */
  async officialOutputLimit(providerOrganizationId:string,providerId:string,model:string):Promise<number|null> {
    return this.database.withScope(this.scope,async c=> {
      const registered=(await c.query('SELECT model FROM public.official_model_models WHERE organization_id=$1 AND provider_id=$2',[providerOrganizationId,providerId])).rows
      if(registered.length&&!registered.some(r=>r.model===model)) throw new ModelUsageError(403,'内测额度仅支持已登记的内测模型。','official_model_unregistered')
      if(!registered.length) return null
      const settings=(await c.query('SELECT max_output_tokens FROM public.official_model_settings WHERE organization_id=$1',[providerOrganizationId])).rows[0]
      return officialModelOutputTokens(settings?.max_output_tokens)??DEFAULT_OFFICIAL_MODEL_MAX_OUTPUT_TOKENS
    })
  }
  async begin(ref:{jobId:string;attempt:number;grantDigest:string},funding:'shared'|'personal'):Promise<ModelUsageReceipt> {
    if(!['shared','personal'].includes(funding)) throw invalid()
    try {return await new PostgresExecutionStore(this.database,this.scope).withAuthorizedAttempt(ref,async(c,context)=> {
      const id=randomUUID(),token=randomBytes(32).toString('hex'),hash=createHash('sha256').update(token).digest('hex')
      const inserted=await c.query(`INSERT INTO public.model_usage(id,organization_id,user_id,job_id,attempt,agent_id,room_id,funding_organization_id,provider_id,provider_version,
        model,funding,completion_token_hash,deadline_at)
        SELECT $1,g.organization_id,g.user_id,g.job_id,g.attempt,$2,$3,g.provider_organization_id,g.provider_id,g.provider_version,g.model,$4,$5,g.expires_at
        FROM public.execution_grants g WHERE g.job_id=$6 AND g.attempt=$7 AND g.agent_version=$8 AND g.binding_id=$9 AND g.binding_version=$10
          AND g.agent_owner_user_id=$11 RETURNING id`,[id,context.agent.id,context.roomId,funding,hash,context.jobId,context.attempt,context.agent.version,
        context.binding?.id??null,context.binding?.version??null,context.agentOwnerUserId])
      if(inserted.rowCount!==1) throw new ModelUsageError(409,'执行的模型授权已变化。','grant_changed')
      return {id,token}
    })} catch(error) {
      const e=error as {code?:string;message?:string}
      if(e.code==='P0001'&&['official_daily_limit','official_concurrent_limit','official_task_limit'].includes(e.message??'')) {
        const reason=e.message==='official_daily_limit'?'今日内测模型额度已用完。':e.message==='official_concurrent_limit'?'内测模型并发已达上限，请等待当前请求结束。':'本次任务的内测模型请求数已达上限。'
        throw new ModelUsageError(429,reason,e.message)
      }
      if(e.code==='42501'&&e.message==='official_model_denied') throw new ModelUsageError(403,'本次模型不在有效内测授权范围内。','official_model_denied')
      throw error
    }
  }
  async finish(receipt:ModelUsageReceipt,status:ModelUsageStatus,counts:ModelUsageCounts=emptyCounts(),reportedModel?:string):Promise<void> {
    const values=[counts.inputTokens,counts.outputTokens,counts.cacheReadTokens,counts.cacheWriteTokens]
    if(values.some(v=>v!==null&&(!Number.isSafeInteger(v)||v<0))||reportedModel!==undefined&&(typeof reportedModel!=='string'||reportedModel.length>256||reportedModel.includes('\0'))) throw invalid()
    if(!await this.database.finishModelUsage(receipt.id,receipt.token,status,values,reportedModel??null)) throw new ModelUsageError(409,'用量记录已结束或回执无效。')
  }
  /** The SQL admission trigger rechecks the live room/provider and serializes all request limits. */
  async beginWorkflowDraft(roomId:string,provider:{id:string;version:number;model:string}):Promise<ModelUsageReceipt> {
    const id=randomUUID(),token=randomBytes(32).toString('hex'),hash=createHash('sha256').update(token).digest('hex')
    try {await this.database.withScope(this.scope,c=>c.query(`INSERT INTO public.model_usage
      (id,organization_id,user_id,room_id,funding_organization_id,provider_id,provider_version,model,funding,completion_token_hash,deadline_at,purpose)
      VALUES($1,$2,$3,$4,$2,$5,$6,$7,'shared',$8,clock_timestamp()+interval '70 seconds','workflow_draft')`,
      [id,this.scope.organizationId,this.scope.userId,roomId,provider.id,provider.version,provider.model,hash]))}
    catch(error){
      const e=error as {code?:string;message?:string}
      if(e.code==='42501')throw new ModelUsageError(403,'群参与权限或组织模型授权已变化。')
      if(e.code==='P0001'&&['official_daily_limit','official_concurrent_limit','draft_request_limit'].includes(e.message??''))
        throw new ModelUsageError(429,e.message==='official_daily_limit'?'今日内测模型额度已用完。':'流程生成请求过于频繁，请稍后再试。')
      throw error
    }
    return {id,token}
  }
  async report(options:{scope:'me'|'organization';from:string;to:string;timezone:string;agentId?:string;funding?:'shared'|'personal'}) {
    options={...options};const from=new Date(options.from),to=new Date(options.to)
    if(!['me','organization'].includes(options.scope)||!Number.isFinite(+from)||!Number.isFinite(+to)||+to<=+from||+to-+from>93*86400_000
      ||options.funding!==undefined&&!['shared','personal'].includes(options.funding)||options.scope==='organization'&&options.agentId
      ||options.agentId!==undefined&&(typeof options.agentId!=='string'||!options.agentId||options.agentId.length>200)) throw invalid()
    let format:Intl.DateTimeFormat
    try {format=new Intl.DateTimeFormat('en-CA',{timeZone:options.timezone,year:'numeric',month:'2-digit',day:'2-digit'})} catch {throw invalid()}
    return this.database.withScope(this.scope,async c=> {
      await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
      const membership=(await c.query("SELECT role FROM public.memberships WHERE organization_id=$1 AND user_id=$2 AND status='active'",[this.scope.organizationId,this.scope.userId])).rows[0]
      if(options.scope==='organization'&&!['owner','admin'].includes(membership?.role)) throw new ModelUsageError(403,'只有组织管理员可以查看组织用量。')
      const params:unknown[]=[from.toISOString(),to.toISOString(),options.timezone]
      const where:string[]=[]
      const add=(sql:string,value:unknown)=>{params.push(value);where.push(sql.replace('?',String(params.length)))}
      if(options.scope==='me') add('user_id=$?',this.scope.userId)
      else {params.push(this.scope.organizationId);where.push(`(organization_id=$${params.length} OR (funding_organization_id=$${params.length} AND funding='shared'))`)}
      if(options.agentId) add('agent_id=$?',options.agentId)
      if(options.funding) add('funding=$?',options.funding)
      const domain=where.join(' AND '),day="(created_at AT TIME ZONE $3)::date"
      const rows=(await c.query(`SELECT CASE WHEN grouping(${day})=0 THEN 'day' WHEN grouping(model,funding)=0 THEN 'model'
        WHEN grouping(user_id)=0 THEN 'member' WHEN grouping(agent_id)=0 THEN 'agent' ELSE 'total' END AS bucket,
        ${day}::text AS day,model,funding,user_id,agent_id,${aggregate}
        FROM public.model_usage WHERE ${domain} AND legacy_counted AND created_at>=$1::timestamptz AND created_at<$2::timestamptz
        GROUP BY GROUPING SETS ((),(${day}),(model,funding),(user_id),(agent_id)) LIMIT 10002`,params)).rows
      if(rows.length>10000) throw invalid()
      const daily=new Map(rows.filter(r=>r.bucket==='day').map(r=>[r.day,{id:r.day,...summary(r)}]))
      const zero=()=>summary({}),asDay=(date:Date)=>format.format(date)
      for(let cursor=+from;cursor<+to;cursor+=12*3600_000) {const id=asDay(new Date(cursor));if(!daily.has(id)) daily.set(id,{id,...zero()})}
      const last=asDay(new Date(+to-1));if(!daily.has(last)) daily.set(last,{id:last,...zero()})
      const today=daily.get(asDay(new Date()))
      // Reuse exact filters; placeholders 1..3 remain typed even outside the date predicate.
      const first=(await c.query(`SELECT min(created_at) AS at FROM public.model_usage WHERE ${domain}
        AND $1::timestamptz IS NOT NULL AND $2::timestamptz IS NOT NULL AND $3::text IS NOT NULL`,params)).rows[0].at
      const agentRows=options.scope==='me'?rows.filter(r=>r.bucket==='agent'&&r.agent_id!==null):[],memberRows=options.scope==='organization'?rows.filter(r=>r.bucket==='member'):[]
      const agentNames=new Map<string,string>(),userNames=new Map<number,string>()
      if(agentRows.length) for(const a of (await c.query('SELECT id,name FROM public.agents WHERE id=ANY($1::text[])',[agentRows.map(r=>r.agent_id)])).rows) agentNames.set(a.id,a.name)
      if(memberRows.length) for(const u of (await c.query('SELECT id,username FROM public.users WHERE id=ANY($1::integer[])',[memberRows.map(r=>r.user_id)])).rows) userNames.set(u.id,u.username)
      const sort=(a:{total:number;id:string},b:{total:number;id:string})=>b.total-a.total||a.id.localeCompare(b.id)
      return {scope:options.scope,from:from.toISOString(),to:to.toISOString(),timezone:options.timezone,summary:summary(rows.find(r=>r.bucket==='total')??{}),
        today:today?(({id,...value})=>value)(today):zero(),first_record_at:first?.toISOString()??null,daily:[...daily.values()].sort((a,b)=>a.id.localeCompare(b.id)),
        models:rows.filter(r=>r.bucket==='model').map(r=>({id:r.model+'\u001f'+r.funding,model:r.model,funding:r.funding,...summary(r)})).sort(sort),
        agents:agentRows.map(r=>({id:r.agent_id,name:agentNames.get(r.agent_id)??'',...summary(r)})).sort(sort),
        members:memberRows.map(r=>({id:String(r.user_id),name:userNames.get(r.user_id)??'已移除的成员',...summary(r)})).sort(sort)}
    })
  }
  async execution(jobId:string) {
    if(typeof jobId!=='string'||!jobId||jobId.length>200) throw invalid()
    return this.database.withScope(this.scope,async c=> {
      // Accept the execution ID and its published private-history run ID; ownership stays explicit.
      const job=(await c.query('SELECT id FROM public.execution_jobs WHERE (id=$1 OR published_run_id=$1) AND user_id=$2',[jobId,this.scope.userId])).rows[0]
      if(!job) {
        // Imported accounting may outlive its old run or Agent. It is readable
        // only under the existing tenant RLS and the original human requester.
        const old=(await c.query(`SELECT ${aggregate},array_agg(DISTINCT model) AS models,
          array_agg(DISTINCT legacy_source->>'source') AS sources FROM public.model_usage
          WHERE purpose='legacy' AND legacy_counted AND organization_id=$1 AND user_id=$2 AND legacy_source->>'runId'=$3`,
        [this.scope.organizationId,this.scope.userId,jobId])).rows[0]
        if(!old||integer(old.records)===0)throw new ModelUsageError(403,'无权查看该执行的用量。')
        return {run_id:jobId,...summary(old),models:old.models??[],sources:old.sources??[],chain:null}
      }
      const r=(await c.query(`SELECT ${aggregate},array_agg(DISTINCT model) AS models FROM public.model_usage WHERE organization_id=$1 AND user_id=$2 AND job_id=$3`,[this.scope.organizationId,this.scope.userId,job.id])).rows[0]
      return {run_id:jobId,...summary(r),models:r.models??[],sources:integer(r.records)>0?['request']:[],chain:null}
    })
  }
}
