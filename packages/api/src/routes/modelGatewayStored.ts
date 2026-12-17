import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { MAX_MODEL_REQUEST_BYTES,modelRequestByteLimit,officialModelOutputTokenCeiling } from '@synbeat/types'
import { ExecutionAuthorizationError,type PostgresExecutionAuthorizationService } from '../services/postgresExecutionAuthorization.js'
import { modelUpstreamUrl } from '../services/modelUpstreamUrl.js'
import { isAllowedModelProviderHost,readRuntimeSecurityConfig } from '../config.js'
import {modelRequestDiagnostics,ModelUsageObserver} from '../services/modelUsageObservation.js'
import {TenantAccessError} from '@synbeat/core/postgres'
import {ModelUsageError,type ModelUsageStatus} from '@synbeat/core/postgres'
import {formatModelFailureMessage} from '../services/modelGatewayError.js'

/** Generation-only capability endpoint. No account token, provider credential or arbitrary proxy routes. */
export type ModelGatewayPhase='model_upstream_request'|'model_response_headers'|'model_first_byte'
class ModelRequestError extends Error {
  constructor(readonly statusCode:413|422,message:string,readonly code:string=statusCode===413?'body_too_large':'invalid_request'){super(message)}
}
function requestCapability(header:(name:string)=>string|undefined){
  const authorization=header('authorization')??''
  return authorization.startsWith('Bearer ')?authorization.slice(7):header('x-api-key')??''
}
export function createStoredModelGateway(service:PostgresExecutionAuthorizationService,env:NodeJS.ProcessEnv=process.env,onProgress?:(phase:ModelGatewayPhase)=>void,supervisedBy?:AbortSignal) {
  const progress=(phase:ModelGatewayPhase)=>{try{onProgress?.(phase)}catch{/* Observational only. */}}
  const reject=async(c:{json:(body:unknown,status:any,headers?:Record<string,string>)=>Response},status:401|403|404|409|413|422|429|503,message:string,errorCode:string,capability?:string,errorName?:string)=>{
    console.warn('[model-gateway-rejected]',{status,errorCode,...(errorName?{errorName}:{}),...(message?{message}:{})})
    if(capability){
      const formatted=formatModelFailureMessage(status,JSON.stringify({error:message}),errorCode)
      await service.recordModelRequest?.({capability},{httpStatus:status,errorCode,errorMessage:formatted.message})
    }
    return c.json({error:message},status,{'X-Synbeat-Error-Code':errorCode})
  }
  // A deployment may lower, never raise, the beta pool's per-request output budget.
  const outputTokenCeiling=officialModelOutputTokenCeiling(env)
  const router=new Hono()
  router.use('*',bodyLimit({maxSize:MAX_MODEL_REQUEST_BYTES,onError:async c=>reject(c,413,'Model request body is too large','body_too_large',requestCapability(name=>c.req.header(name)))}))
  router.post('/:providerId/*',async c=> {
    const capability=requestCapability(name=>c.req.header(name))
    if(!capability) return c.json({error:'RunGrant capability required'},401,{'X-Synbeat-Error-Code':'authorization_denied'})
    const providerId=c.req.param('providerId'),marker='/'+encodeURIComponent(providerId)+'/',at=c.req.path.lastIndexOf(marker)
    const path=at<0?'':c.req.path.slice(at+marker.length)
    if(!['chat/completions','responses','messages','v1/chat/completions','v1/responses','v1/messages'].includes(path)) return reject(c,404,'Unsupported model operation','unsupported_operation',capability)
    const query=new URL(c.req.url).searchParams
    if([...query.keys()].some(key=>key!=='beta'||!path.endsWith('messages'))||query.getAll('beta').length>1
      ||(query.has('beta')&&!['true','false'].includes(query.get('beta')!))) return reject(c,422,'Unsupported model query','invalid_request',capability)
    let body:Record<string,unknown>
    try {body=await c.req.json();if(!body||Array.isArray(body)||typeof body.model!=='string'||body.model.length>256) throw new Error()}
    catch {return reject(c,422,'Invalid model request','invalid_request',capability)}
    let encoded=JSON.stringify(body)
    const bytes=Buffer.byteLength(encoded)
    let resolved:Awaited<ReturnType<typeof service.resolve>>,target:URL|undefined,maxOutputTokens:number|null=null
    let usage:Awaited<ReturnType<typeof service.beginUsage>>
    try {
      const prepared=await service.prepareRequest(capability,providerId,body.model as string,({provider,grant})=> {
        let upstreamPath=path
        if(new URL(provider.baseUrl).pathname.replace(/\/$/,'').endsWith('/v1')&&/^v1\/(chat\/completions|responses)$/.test(path)) upstreamPath=path.slice(3)
        if(path==='messages') upstreamPath='v1/messages'
        target=modelUpstreamUrl(provider.kind,provider.baseUrl,upstreamPath);target.search=query.toString()
        const allowed=grant.payload.secrets.find(item=>item.alias==='model-provider:'+provider.id)
        const security=readRuntimeSecurityConfig(env),production=env.NODE_ENV==='production'
        if((production&&security.modelProviderAllowedHosts.length===0)
          ||!(target.protocol==='https:'||(!production&&target.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(target.hostname)))
          ||!allowed?.allowedHosts.includes(target.hostname)||!isAllowedModelProviderHost(target.hostname,security)) throw new ExecutionAuthorizationError()
      },(resolved,officialOutputTokens)=>{
        if(bytes>modelRequestByteLimit(resolved.credential.capabilities.imageInput)) throw new ModelRequestError(413,'Model request body is too large','body_too_large')
        if(officialOutputTokens===null)return
        if(bytes>128*1024) throw new ModelRequestError(413,'内测模型单次请求不能超过 128 KiB。','body_too_large')
        if(body.n!=null&&body.n!==1) throw new ModelRequestError(422,'内测模型每次仅支持一个结果。','invalid_request')
        maxOutputTokens=Math.min(officialOutputTokens,outputTokenCeiling)
        for(const name of ['max_tokens','max_completion_tokens','max_output_tokens']) {
          if(body[name]!=null) {
            if(typeof body[name]!=='number'||!Number.isSafeInteger(body[name])||(body[name] as number)<1) throw new ModelRequestError(422,'模型输出长度无效。','invalid_request')
            body[name]=Math.min(body[name] as number,maxOutputTokens)
          }
        }
        const field=path.endsWith('responses')?'max_output_tokens':body.max_completion_tokens!=null?'max_completion_tokens':'max_tokens'
        body[field]=Math.min((body[field] as number|undefined)??maxOutputTokens,maxOutputTokens);encoded=JSON.stringify(body)
      })
      resolved=prepared.resolved;usage=prepared.usage
    } catch(error) {
      if(error instanceof ModelRequestError||error instanceof ModelUsageError) {
        const code=error.code??(error.statusCode===429?'rate_limited':error.statusCode===413?'body_too_large':'model_request_rejected')
        return reject(c,error.statusCode,error.message,code,capability,error.name)
      }
      if(error instanceof ExecutionAuthorizationError||error instanceof TenantAccessError) {
        return reject(c,error.statusCode,'Model execution authorization denied','authorization_denied',capability,error.name)
      }
      return reject(c,503,'Model request accounting unavailable','accounting_unavailable',capability,error instanceof Error?error.name:'Error')
    }
    const requestRef={scope:{organizationId:resolved.context.organizationId,userId:resolved.context.userId},jobId:resolved.context.jobId,attempt:resolved.context.attempt}
    const diagnostics=env.SYNBEAT_EXECUTION_DIAGNOSTICS==='1'?{
      start:performance.now(),
      request:{max_tokens:body.max_tokens,max_completion_tokens:body.max_completion_tokens,max_output_tokens:body.max_output_tokens,
        reasoning_effort:body.reasoning_effort,reasoning:body.reasoning,thinking:body.thinking},
    }:undefined
    let observation:ModelUsageObserver|undefined,completion:Promise<void>|undefined
    const finish=(status:ModelUsageStatus)=> {
      if(completion) return completion
      const counts=observation?{...observation.accumulator.counts}:undefined
      const rawModel=observation?.accumulator.model,reportedModel=rawModel?.includes('\0')?undefined:rawModel
      completion=(async()=> {
        // Retry only the identical receipt, never the upstream call.
        for(let attempt=0;attempt<2;attempt++) {
          try {await usage.store.finish(usage.receipt,status,counts,reportedModel);return} catch { /* Ambiguous commit is idempotent. */ }
        }
        console.warn('[postgres-model-usage] Could not persist request completion')
      })()
      if(diagnostics) {
        try {
          console.info('[postgres-model-completion]',JSON.stringify({
            jobId:requestRef.jobId,attempt:requestRef.attempt,status,elapsedMs:Math.round(performance.now()-diagnostics.start),
            ...modelRequestDiagnostics(diagnostics.request,observation?.accumulator),
          }))
        } catch { /* Diagnostics cannot affect forwarding or settlement. */ }
      }
      return completion
    }
    const headers=new Headers({'Content-Type':'application/json'})
    for(const name of ['accept','anthropic-version','anthropic-beta']) {const value=c.req.header(name);if(value) headers.set(name,value)}
    if(resolved.credential.kind==='anthropic') headers.set('x-api-key',resolved.credential.apiKey)
    else if(resolved.credential.apiKey) headers.set('authorization','Bearer '+resolved.credential.apiKey)
    const abort=new AbortController(),deadline=Math.max(1,Date.parse(resolved.grant.payload.expiresAt)-Date.now())
    const timeout=setTimeout(()=>abort.abort(),Math.min(deadline,30*60_000));timeout.unref()
    let timer:ReturnType<typeof setTimeout>|undefined,closed=false
    let abortStatus:ModelUsageStatus='interrupted'
    const requestSignal=supervisedBy?AbortSignal.any([c.req.raw.signal,supervisedBy]):c.req.raw.signal
    const disconnected=()=>{abortStatus='cancelled';abort.abort()};requestSignal.addEventListener('abort',disconnected,{once:true})
    if(requestSignal.aborted) abort.abort()
    const onAbort=()=>{cleanup();void finish(abortStatus)}
    const cleanup=()=>{closed=true;clearTimeout(timeout);clearTimeout(timer);requestSignal.removeEventListener('abort',disconnected);abort.signal.removeEventListener('abort',onAbort)}
    abort.signal.addEventListener('abort',onAbort,{once:true})
    if(abort.signal.aborted) onAbort()
    const monitor=async()=> {try {await service.checkActive(capability)} catch {abort.abort()}
      if(!closed&&!abort.signal.aborted) {timer=setTimeout(()=>{void monitor()},1000);timer.unref()}}
    // Only the in-process Hub runtime may supply supervision. Public/device
    // gateways retain their independent revocation monitor.
    if(!closed&&!supervisedBy) {timer=setTimeout(()=>{void monitor()},1000);timer.unref()}
    let response:Response
    try {abort.signal.throwIfAborted();progress('model_upstream_request');response=await fetch(target!,{method:'POST',headers,body:encoded,redirect:'error',signal:abort.signal});progress('model_response_headers')}
    catch {
      cleanup()
      const aborted=abort.signal.aborted,errorCode=aborted?((abortStatus as ModelUsageStatus)==='cancelled'?'request_cancelled':'request_timeout'):'provider_unreachable'
      const errorMessage=aborted?'模型请求已中止。':'模型上游服务连接失败，请稍后重试。'
      console.warn('[model-gateway-upstream-error]',{jobId:requestRef.jobId,attempt:requestRef.attempt,status:502,errorCode})
      await Promise.all([finish(aborted?abortStatus:'failed'),service.recordModelRequest?.(requestRef,{httpStatus:502,errorCode,errorMessage})])
      return c.json({error:'Model provider request failed'},502,{'X-Synbeat-Error-Code':errorCode})
    }
    const okRecord=response.ok?service.recordModelRequest?.(requestRef,{httpStatus:response.status,errorCode:null,errorMessage:null}):undefined
    let errorRecorded=false,errorBytes=0
    const errorChunks:Uint8Array[]=[]
    const recordUpstreamError=async()=>{
      if(response.ok||errorRecorded) return
      errorRecorded=true
      const raw=errorBytes?Buffer.concat(errorChunks).toString('utf8'):''
      const formatted=formatModelFailureMessage(response.status,raw)
      console.warn('[model-gateway-upstream-error]',{jobId:requestRef.jobId,attempt:requestRef.attempt,status:response.status,errorCode:formatted.errorCode,message:formatted.message})
      await service.recordModelRequest?.(requestRef,{httpStatus:response.status,errorCode:formatted.errorCode,errorMessage:formatted.message})
    }
    observation=new ModelUsageObserver((response.headers.get('content-type')??'').includes('text/event-stream'),path.endsWith('messages')?'messages':path.endsWith('responses')?'responses':'chat')
    const outgoing=new Headers({'Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'})
    for(const name of ['content-type','retry-after','x-request-id']) {const value=response.headers.get(name);if(value) outgoing.set(name,value)}
    // The applied budget, so a length stop can be reported as the pool's limit and
    // not as a budget the requester could raise.
    if(maxOutputTokens!==null) outgoing.set('X-Synbeat-Max-Output-Tokens',String(maxOutputTokens))
    if(!response.body) {cleanup();await Promise.all([finish(response.ok?'completed':'failed'),okRecord,recordUpstreamError()]);return new Response(null,{status:response.status,headers:outgoing})}
    const reader=response.body.getReader()
    let firstByte=false
    const stream=new ReadableStream<Uint8Array>({
      async pull(controller) {try {const next=await reader.read();if(next.done) {observation!.feed(undefined,true);cleanup();await Promise.all([finish(response.ok?'completed':'failed'),okRecord,recordUpstreamError()]);reader.releaseLock();controller.close()}
          else {if(!firstByte&&next.value.byteLength){firstByte=true;progress('model_first_byte')}if(!response.ok&&errorBytes<8192){const slice=next.value.subarray(0,8192-errorBytes);errorChunks.push(slice);errorBytes+=slice.byteLength}observation!.feed(next.value);controller.enqueue(next.value)}}
        catch {cleanup();await Promise.all([finish('interrupted'),okRecord,recordUpstreamError()]);reader.releaseLock();controller.error(new Error('Model response interrupted'))}},
      async cancel() {abortStatus='cancelled';abort.abort();cleanup();try {await reader.cancel()} catch { /* Already disconnected. */ } finally {reader.releaseLock();await Promise.all([finish('cancelled'),okRecord,recordUpstreamError()])}},
    })
    return new Response(stream,{status:response.status,headers:outgoing})
  })
  return router
}
