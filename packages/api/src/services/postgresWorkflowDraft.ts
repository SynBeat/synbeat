import {HttpError} from '@synbeat/core'
import {DEFAULT_OFFICIAL_MODEL_MAX_OUTPUT_TOKENS,officialModelOutputTokenCeiling,officialModelOutputTokens} from '@synbeat/types'
import {PostgresModelUsageStore,PostgresWorkflowStore,type PostgresDatabase,type PostgresModelService,type TenantScope,type ModelUsageStatus} from '@synbeat/core/postgres'
import {isAllowedModelProviderHost,readRuntimeSecurityConfig} from '../config.js'
import {modelUpstreamUrl} from './modelUpstreamUrl.js'
import {ModelUsageAccumulator} from './modelUsageObservation.js'
import {workflowDraftPrompt} from './workflowDraftPrompt.js'

interface DraftOptions {signal?:AbortSignal;env?:NodeJS.ProcessEnv;fetch?:typeof fetch;timeoutMs?:number}
const unavailable=()=>new HttpError(409,'组织没有配置启用的共享模型服务，请联系管理员配置。')
const failed=()=>new HttpError(502,'流程生成失败，请检查组织模型服务后重试。')

/** Interactive one-shot completion. No SQLite, agent job, stored prompt or external I/O under SQL locks. */
export async function draftPostgresRoomWorkflow(database:PostgresDatabase,models:PostgresModelService,scope:TenantScope,roomId:string,instruction:string,options:DraftOptions={}) {
  if(typeof instruction!=='string'||!instruction.trim()||instruction.length>8000||instruction.includes('\0'))throw new HttpError(422,'请填写目标和交付要求，最多 8000 字。')
  const flows=new PostgresWorkflowStore(database,scope),roster=await flows.draftRoster(roomId)
  const {registered,settings}=await database.withScope(scope,async c=>({
    registered:(await c.query('SELECT DISTINCT provider_id FROM public.official_model_models WHERE organization_id=$1',[scope.organizationId])).rows.map(r=>r.provider_id as string),
    settings:(await c.query('SELECT provider_id,model,max_output_tokens FROM public.official_model_settings WHERE organization_id=$1',[scope.organizationId])).rows[0],
  }))
  const candidates=await models.workflowDraftProviders(scope)
  const provider=candidates.find(p=>!registered.includes(p.id)||settings?.provider_id===p.id&&p.models.includes(settings.model))
  if(!provider)throw unavailable()
  const official=registered.includes(provider.id),model=official?settings!.model as string:provider.models[0]
  const env=options.env??process.env,security=readRuntimeSecurityConfig(env),production=env.NODE_ENV==='production'
  let target:URL
  try {
    const base=new URL(provider.baseUrl)
    if(base.username||base.password||base.search||base.hash)throw failed()
    target=modelUpstreamUrl(provider.kind,provider.baseUrl,provider.kind==='anthropic'?'v1/messages':'chat/completions')
    if(production&&!security.modelProviderAllowedHosts.length||!isAllowedModelProviderHost(target.hostname,security)
      ||!(target.protocol==='https:'||!production&&target.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(target.hostname)))throw failed()
  }catch{throw new HttpError(403,'组织模型服务地址未获准，请联系管理员检查。')}
  // The draft shares the pool's per-request output budget with agent execution.
  const officialOutputTokens=official?Math.min(officialModelOutputTokens(settings!.max_output_tokens)??DEFAULT_OFFICIAL_MODEL_MAX_OUTPUT_TOKENS,officialModelOutputTokenCeiling(env)):null
  const prompt=workflowDraftPrompt(instruction,roster as Parameters<typeof workflowDraftPrompt>[1]),maxTokens=officialOutputTokens??5000
  const body=JSON.stringify(provider.kind==='anthropic'?{model,max_tokens:maxTokens,stream:false,system:prompt.systemPrompt,messages:[{role:'user',content:prompt.userPrompt}]}:
    {model,max_tokens:maxTokens,stream:false,response_format:{type:'json_object'},messages:[{role:'system',content:prompt.systemPrompt},{role:'user',content:prompt.userPrompt}]})
  if(Buffer.byteLength(body)>128*1024)throw new HttpError(422,'群成员和目标信息过多，请缩小规划范围。')
  options.signal?.throwIfAborted()
  const usage=new PostgresModelUsageStore(database,scope),receipt=await usage.beginWorkflowDraft(roomId,{id:provider.id,version:provider.version,model})
  const controller=new AbortController(),signal=options.signal?AbortSignal.any([controller.signal,options.signal]):controller.signal
  const timer=setTimeout(()=>controller.abort(),Math.max(1,Math.min(options.timeoutMs??60000,60000)));timer.unref()
  const observation=new ModelUsageAccumulator();let status:ModelUsageStatus='failed'
  try {
    const credential=await models.resolveForUse(scope,provider.id,model)
    if(credential.version!==provider.version)throw new HttpError(409,'组织模型配置已变化，请重新生成。')
    await flows.draftRoster(roomId);signal.throwIfAborted()
    const headers=new Headers({'content-type':'application/json'})
    if(provider.kind==='anthropic'){headers.set('x-api-key',credential.apiKey);headers.set('anthropic-version','2023-06-01')}
    else if(credential.apiKey)headers.set('authorization','Bearer '+credential.apiKey)
    let response:Response
    try{response=await (options.fetch??fetch)(target,{method:'POST',headers,body,signal,redirect:'error'})}catch{throw failed()}
    if(!response.ok||!response.body){await response.body?.cancel();throw failed()}
    const reader=response.body.getReader(),chunks:Buffer[]=[];let size=0
    try {
      while(true){const chunk=await reader.read();if(chunk.done)break;size+=chunk.value.byteLength
        if(size>256*1024)throw failed();chunks.push(Buffer.from(chunk.value))}
    }catch{await reader.cancel().catch(()=>undefined);throw failed()}finally{reader.releaseLock()}
    let data:any
    try{data=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw failed()}
    observation.accept(data,provider.kind==='anthropic'?'messages':'chat');status='completed'
    const text=provider.kind==='anthropic'?(Array.isArray(data?.content)?data.content.filter((b:any)=>b?.type==='text'&&typeof b.text==='string').map((b:any)=>b.text).join(''):''):data?.choices?.[0]?.message?.content
    // Output that stopped at the pool's budget left the JSON cut short; that is a
    // budget limit, not a model that returned an unusable plan.
    if(officialOutputTokens!==null&&[data?.choices?.[0]?.finish_reason,data?.stop_reason].some(reason=>reason==='length'||reason==='max_tokens'))
      throw new HttpError(422,`内测模型单次输出上限（${officialOutputTokens} tokens）内没有完成流程生成，请缩小规划范围，或请管理员提高内测模型输出上限。`)
    let parsed:unknown
    try{if(typeof text!=='string'||!text.trim())throw failed();parsed=JSON.parse(text.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,''))}
    catch{throw new HttpError(422,'模型未返回有效流程，请调整描述后重试。')}
    signal.throwIfAborted()
    // Generation may take a minute. Reject stale participants and lost room access before returning anything.
    return {graph:await flows.validateDraft(roomId,parsed)}
  }catch(error){
    if(signal.aborted){status=options.signal?.aborted?'cancelled':'interrupted';throw new HttpError(502,'流程生成已取消或超时，请稍后重试。')}
    throw error
  }finally{
    clearTimeout(timer)
    const reportedModel=observation.model?.includes('\0')?undefined:observation.model
    let saved=false
    for(let attempt=0;attempt<2&&!saved;attempt++)try{await usage.finish(receipt,status,observation.counts,reportedModel);saved=true}catch{ /* Retry this receipt only, never generation. */ }
    if(!saved)throw new HttpError(503,'模型用量记录暂未完成，请稍后查看；本次请求不会自动重发。')
  }
}
