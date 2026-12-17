import { HermesInstallationError } from '@synbeat/harness'
import { OUTPUT_TRUNCATED_PREFIX, TURN_MESSAGE_BYTES, TURN_MAX_MESSAGES, TURN_STREAM_BYTES, TOOL_TRANSCRIPT_BYTES, TOOL_INLINE_BYTES, toolPreview } from '@synbeat/types'
import type {CompletedTurnInput,ExecutionLease,ExecutionView,ExecutionOutput,ModelRequestActivity,PostgresExecutionStore} from '@synbeat/core/postgres'
import {safeFailureMessage,withPostgresDiagnostics,withPostgresOperation,type PostgresTransactionTiming} from '@synbeat/core/postgres'
import type {RuntimeStreamEvent,RuntimeSubmitHandle,RuntimeTurnResult} from '@synbeat/types'
import type {PreparedAgentExecution} from './agentExecutionService.js'

export class PostgresPreparationError extends Error {
  constructor(readonly code:'mcp_network_required') {super(code);this.name='PostgresPreparationError'}
}

export interface PostgresRuntimePreparation {
  job:ExecutionView;prompt:string;lease:ExecutionLease;signal:AbortSignal;deadlineAt:number
}
export interface PostgresExecutionRunnerOptions {
  workerId:string;leaseMs?:number;heartbeatMs?:number;timeoutMs?:number;stopGraceMs?:number
  prepare:(input:PostgresRuntimePreparation)=>Promise<PreparedAgentExecution>
  dispatchKind?:'private-cloud'|'room-cloud'|'cloud'
  /** SQL claim/start persist the first two progress revisions atomically. */
  lifecycleProgress?:boolean
  onTransaction?:(event:PostgresTransactionTiming)=>void
  onStage?:(event:{jobId:string;attempt:number;phase:'claimed'|'prepared'|'started'|'submitted'|'finished';elapsedMs:number})=>void
  collectFiles?:(input:PostgresRuntimePreparation,reported?:RuntimeTurnResult['workFiles'])=>Promise<NonNullable<ExecutionOutput['files']>>
  progress?:(lease:ExecutionLease,revision:number,messages:CompletedTurnInput['messages'],phase:'preparing'|'running',modelRequests?:ModelRequestActivity)=>Promise<void>
}
type ExecutionRepository=Pick<PostgresExecutionStore,'claim'|'start'|'heartbeat'|'cancel'|'fail'|'publish'|'get'>
  & Partial<Pick<PostgresExecutionStore,'takeSteering'|'finishSteering'|'saveSubagents'>>
type Transcript=CompletedTurnInput['messages']
const bounded=(n:number,min:number,max:number)=>Number.isInteger(n)&&n>=min&&n<=max
const abortError=()=>new Error('Execution stopped')
const SENSITIVE_LOG_PATTERN=/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|Bearer\s+\S+|\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{16,}|AKIA[A-Z0-9]{16})\b|(?:api[_ -]?key|password|passwd|secret|token)\s*[:=]\s*\S+/gi
function safeErrorSummary(error:unknown){
  const errorName=error instanceof Error&&error.name?error.name:'Error'
  const raw=error instanceof Error?error.message:typeof error==='string'?error:'Unknown error'
  const message=raw.replace(SENSITIVE_LOG_PATTERN,'[REDACTED]').replace(/\s+/g,' ').trim().slice(0,240)
  return {errorName,message:message||'Unknown error'}
}
function abortable<T>(work:Promise<T>,signal:AbortSignal):Promise<T> {
  if(signal.aborted) {void work.catch(()=>{});return Promise.reject(abortError())}
  return new Promise((resolve,reject)=> {
    const abort=()=>reject(abortError());signal.addEventListener('abort',abort,{once:true})
    void work.then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort))
  })
}
async function settles(work:Promise<unknown>,ms:number) {
  let timer:ReturnType<typeof setTimeout>|undefined
  try {return await Promise.race([work.then(()=>true,()=>false),new Promise<boolean>(resolve=>{timer=setTimeout(()=>resolve(false),ms)})])}
  finally {clearTimeout(timer)}
}

/** No SQLite dependency. The same PreparedAgentExecution/RuntimeSubmitHandle contract
 * is used by native, sandbox and device adapters; authorization belongs to the PG preparer. */
export class PostgresExecutionRunner {
  private readonly leaseMs:number
  private readonly heartbeatMs:number
  private readonly timeoutMs:number
  private readonly stopGraceMs:number
  constructor(private readonly repository:ExecutionRepository,private readonly options:PostgresExecutionRunnerOptions) {
    this.leaseMs=options.leaseMs??30_000;this.heartbeatMs=options.heartbeatMs??Math.floor(this.leaseMs/3)
    this.timeoutMs=options.timeoutMs??24*60*60_000;this.stopGraceMs=options.stopGraceMs??5000
    if(!bounded(this.leaseMs,1000,300_000)||!bounded(this.heartbeatMs,10,Math.floor(this.leaseMs/2))||!bounded(this.timeoutMs,100,24*60*60_000)||!bounded(this.stopGraceMs,10,30_000)) throw new Error('Invalid execution runner timing')
  }
  /** One leased turn. A dispatcher owns concurrency, scope discovery and shutdown. */
  async runNext(shutdown?:AbortSignal):Promise<ExecutionView|null> {
    if(shutdown?.aborted) return null
    const began=performance.now()
    const claim=await this.repository.claim(this.options.workerId,this.leaseMs,this.options.dispatchKind,this.options.lifecycleProgress);if(!claim) return null
    return withPostgresDiagnostics({jobId:claim.lease.jobId,attempt:claim.lease.attempt},this.options.onTransaction,()=>this.runClaim(claim,began,shutdown))
  }
  private async runClaim(claim:NonNullable<Awaited<ReturnType<ExecutionRepository['claim']>>>,began:number,shutdown?:AbortSignal):Promise<ExecutionView> {
    const stage=(phase:Parameters<NonNullable<PostgresExecutionRunnerOptions['onStage']>>[0]['phase'])=>{
      try{this.options.onStage?.({jobId:claim.lease.jobId,attempt:claim.lease.attempt,phase,elapsedMs:performance.now()-began})}catch{/* Observational only. */}
    }
    stage('claimed')
    const abort=new AbortController(),now=Date.now()
    const deadlineAt=Math.min(now+this.timeoutMs,claim.job.policy_deadline_at?Date.parse(claim.job.policy_deadline_at):Infinity)
    let stopReason:'cancel'|'authorization'|'lease'|'timeout'|'shutdown'|undefined
    const stop=(reason:NonNullable<typeof stopReason>)=>{stopReason??=reason;abort.abort()}
    const shutdownListener=()=>stop('shutdown');shutdown?.addEventListener('abort',shutdownListener,{once:true})
    if(shutdown?.aborted) stop('shutdown')
    const deadline=setTimeout(()=>stop('timeout'),Math.max(0,deadlineAt-now))
    let timer:ReturnType<typeof setTimeout>|undefined,heartbeat:Promise<void>|undefined,finished=false
    let prepared:PreparedAgentExecution|undefined,handle:RuntimeSubmitHandle|undefined,events:Promise<void>|undefined
    let started=false,disposed=false,published=false
    let publishedReference:string|undefined
    let publication:ExecutionOutput|undefined
    const pulse=async()=> {
      const nextPulse=performance.now()+this.heartbeatMs
      try {
        const state=await withPostgresOperation('heartbeat',()=>this.repository.heartbeat(claim.lease,this.leaseMs))
        if(!state.continueExecution) {
          console.warn('[postgres-heartbeat-stopped]',{jobId:claim.lease.jobId,attempt:claim.lease.attempt,state:state.job.state})
          stop(state.job.state==='cancel_requested'?'cancel':'authorization')
        }
      } catch {
        console.warn('[postgres-heartbeat-failed]',{jobId:claim.lease.jobId,attempt:claim.lease.attempt})
        stop('lease')
      }
      if(!finished&&!abort.signal.aborted) timer=setTimeout(()=>{heartbeat=pulse()},Math.max(0,nextPulse-performance.now()))
    }
    timer=setTimeout(()=>{heartbeat=pulse()},this.heartbeatMs)
    const transcript:Transcript=[]
    let steeringWork:Promise<void>|undefined,steeringTimer:ReturnType<typeof setInterval>|undefined,steeringBoundary=-1
    let awaitingSteering:{message:string;resolve:(position:number|null)=>void}|undefined,streamEnded=false
    const pollSteering=async()=>{
      const command=await withPostgresOperation('steering',async()=>this.repository.takeSteering?.(claim.lease))
      if(!command)return
      let position:number|null=null
      if(handle?.steer&&!abort.signal.aborted&&!streamEnded){
        const delivery=new Promise<number|null>(resolve=>{awaitingSteering={message:command.message,resolve}})
        try{await abortable(handle.steer(command.message),abort.signal);position=await abortable(delivery,abort.signal)}
        catch{/* A dispatched command is never replayed across attempts. */}
        finally{awaitingSteering=undefined}
      }
      await this.repository.finishSteering?.(claim.lease,command.request_id,position??0,position!==null)
    }
    const stopSteering=async()=>{clearInterval(steeringTimer);await steeringWork?.catch(()=>{})}
    let progressWork:Promise<void>|undefined,progressDirty=false,progressRevision=this.options.lifecycleProgress?2:0,progressStopped=false,firstContentFlushed=false
    let progressPhase:'preparing'|'running'='preparing'
    const modelRequests:ModelRequestActivity={attempts:0,ok:0}
    const snapshotModelRequests=(final=false):ModelRequestActivity|undefined=>modelRequests.attempts>0
      ?{...modelRequests,...(final?{retrying:false}:{})}
      :undefined
    const flushProgress=async()=> {
      if(!this.options.progress||progressStopped) return
      await progressWork
      if(progressStopped) return
      progressDirty=false
      const revision=++progressRevision,messages=transcript.map(message=>({...message})),activity=snapshotModelRequests(false)
      const work=withPostgresOperation('progress',()=>activity
        ?this.options.progress!(claim.lease,revision,messages,progressPhase,activity)
        :this.options.progress!(claim.lease,revision,messages,progressPhase))
      progressWork=work
      try {await work} finally {if(progressWork===work) progressWork=undefined}
    }
    // At most one write is in flight. Slow SQL coalesces subsequent deltas;
    // it cannot build an unbounded queue of full transcript copies.
    const progressTimer=this.options.progress?setInterval(()=> {
      if(progressDirty&&!progressWork&&!progressStopped&&!abort.signal.aborted) void flushProgress().catch(()=>stop('lease'))
    },500):undefined
    progressTimer?.unref?.()
    const stopProgress=async()=>{progressStopped=true;clearInterval(progressTimer);await progressWork?.catch(()=>{})}
    let bytes=0,text='',terminalEvent:RuntimeStreamEvent|undefined
    let toolBytes=0
    // Truncate observations only. The driver has already received the original
    // arguments. Keep tool pairs and cursor positions stable for steering.
    const add=(message:Transcript[number])=> {
      if(message.role==='toolCall'||message.role==='toolResult'){
        const original=message.content.replaceAll('\0','�')
        const remaining=TOOL_TRANSCRIPT_BYTES-toolBytes
        let limit=Math.max(0,Math.min(TOOL_INLINE_BYTES,remaining))
        for(;;){
          const preview=limit?toolPreview(original,limit):''
          message.content=preview===original ? original : message.role==='toolCall'
            ? JSON.stringify({truncated:true,preview}) : preview||'[tool output omitted]'
          const cost=Buffer.byteLength(JSON.stringify(message.content))
          if(cost<=remaining||!limit){toolBytes+=cost;break}
          limit=limit<=128?0:Math.floor(limit/2)
        }
      }
      bytes+=Buffer.byteLength(JSON.stringify(message))
      if(bytes>TURN_STREAM_BYTES||transcript.length>=TURN_MAX_MESSAGES-2||Buffer.byteLength(message.content)>TURN_MESSAGE_BYTES) throw new Error('Execution output limit exceeded')
      transcript.push(message)
    }
    const discard=(role:'assistant'|'reasoning',count:number|undefined)=> {
      if(count===undefined) return
      if(!Number.isSafeInteger(count)||count<0) throw new Error('Invalid runtime retry cursor')
      if(role==='assistant') text=text.slice(0,Math.max(0,text.length-count))
      for(let i=transcript.length-1;i>=0&&count>0;i--) {
        const message=transcript[i];if(message.role!==role) continue
        const removed=Math.min(message.content.length,count);message.content=message.content.slice(0,message.content.length-removed);count-=removed
        if(!message.content) transcript.splice(i,1)
      }
    }
    const children=new Map<string,{subagent_id:string;label:string;task:string;harness:string;mode:string;parent_session_id:string|null;
      status:string;summary:string;output:string;event_count:number;started_at:string;updated_at:string;ended_at:string|null}>()
    const consume=async(runtime:RuntimeSubmitHandle)=> {
      for await(const event of runtime.events) {
        if(abort.signal.aborted) break
        if(event.runId!==runtime.runId) throw new Error('Runtime event belongs to another execution')
        if(event.type==='subagent_started'||event.type==='subagent_status'||event.type==='subagent_completed'||event.type==='subagent_event'){
          if(claim.job.room_id||claim.job.purpose==='compact'||!this.repository.saveSubagents)continue
          const id=event.subagentId
          if(!id||id.length>200||(!children.has(id)&&children.size>=64))throw new Error('Subagent activity limit exceeded')
          const now=new Date().toISOString()
          const item=children.get(id)??{subagent_id:id,label:'',task:'',harness:event.source,mode:'foreground',parent_session_id:null,
            status:'running',summary:'',output:'',event_count:0,started_at:now,updated_at:now,ended_at:null}
          children.set(id,item);item.updated_at=now
          if(event.type==='subagent_event'){item.event_count++;continue}
          if(event.type==='subagent_started')Object.assign(item,{label:event.label?.slice(0,128)||'',task:event.task?.slice(0,512)||'',
            harness:event.harness||event.source,mode:event.mode||'foreground',parent_session_id:event.parentSessionId??null})
          if(event.type==='subagent_status'){item.status=event.status;item.summary=event.summary?.slice(0,512)||item.summary}
          if(event.type==='subagent_completed'){if(!['failed','cancelled'].includes(item.status))item.status='completed';item.output=event.output?.slice(0,768)||''}
          if(['completed','failed','cancelled'].includes(item.status))item.ended_at=now
          await this.repository.saveSubagents(claim.lease,[...children.values()])
          continue
        }
        if(event.type==='text_delta'||event.type==='reasoning_delta') {
          modelRequests.retrying=false
          const role=event.type==='text_delta'?'assistant':'reasoning',last=transcript.at(-1)
          bytes+=Buffer.byteLength(event.delta)
          if(bytes>TURN_STREAM_BYTES) throw new Error('Execution output limit exceeded')
          if(last?.role===role&&transcript.length!==steeringBoundary) {if(Buffer.byteLength(last.content+event.delta)>TURN_MESSAGE_BYTES) throw new Error('Execution message limit exceeded');last.content+=event.delta}
          else {if(transcript.length>=TURN_MAX_MESSAGES-2||Buffer.byteLength(event.delta)>TURN_MESSAGE_BYTES) throw new Error('Execution message limit exceeded');transcript.push({role,content:event.delta})}
          if(role==='assistant') text+=event.delta
        } else if(event.type==='model_retry') {
          if(event.state==='retrying') {
            discard('assistant',event.discardTextChars);discard('reasoning',event.discardReasoningChars)
            modelRequests.attempts=Math.max(modelRequests.attempts,Number.isSafeInteger(event.attempt)&&event.attempt>0?event.attempt:modelRequests.attempts+1)
            modelRequests.retrying=true
            if(event.status!==undefined) modelRequests.lastStatus=event.status
            const sanitized=safeFailureMessage(event.error)
            if(sanitized) modelRequests.lastError=sanitized
          } else if(event.state==='recovered') {
            modelRequests.attempts=Math.max(modelRequests.attempts,Number.isSafeInteger(event.attempt)&&event.attempt>0?event.attempt:modelRequests.attempts)
            modelRequests.ok=Math.max(modelRequests.ok,Number.isSafeInteger(event.okCount)&&event.okCount!>0?event.okCount!:modelRequests.ok+1)
            modelRequests.retrying=false
          } else if(event.state==='failed') {
            modelRequests.retrying=false
          }
        }
        else if(event.type==='message.delivered'&&event.mode==='steer'&&awaitingSteering?.message===event.message){
          steeringBoundary=transcript.length;awaitingSteering.resolve(steeringBoundary)
        }
        else if(event.type==='tool_call') {modelRequests.retrying=false;add({role:'toolCall',content:event.arguments,toolName:event.toolName,toolCallId:event.toolCallId})}
        else if(event.type==='tool_result') add({role:'toolResult',content:event.content,toolName:event.toolName,toolCallId:event.toolCallId,isError:event.isError})
        else if(['run.completed','run.failed','run.cancelled'].includes(event.type)) terminalEvent=event
        progressDirty=true
        if(((!firstContentFlushed&&transcript.length>0)||event.type==='model_retry')&&this.options.progress&&!progressWork){
          if(transcript.length>0) firstContentFlushed=true
          void flushProgress().catch(()=>stop('lease'))
        }
      }
    }
    const dispose=async()=>{if(prepared&&!disposed) {await prepared.dispose?.();disposed=true}}
    const stopRuntime=async()=> {
      if(!handle) return settles(dispose(),this.stopGraceMs)
      const runtime=handle
      const cooperative=Promise.all([Promise.resolve().then(()=>runtime.cancel()).catch(()=>{}),runtime.result.then(()=>{},()=>{}),events?.catch(()=>{})??Promise.resolve()])
      let stopped=await settles(cooperative,this.stopGraceMs)
      if(!stopped&&runtime.forceTerminate) stopped=await settles(Promise.resolve().then(()=>runtime.forceTerminate!('PostgreSQL execution stopped')),this.stopGraceMs)
      if(!stopped) return false
      return settles(dispose(),this.stopGraceMs)
    }
    try {
      if(!this.options.lifecycleProgress)await flushProgress()
      const preparing=withPostgresOperation('prepare',()=>this.options.prepare({...claim,signal:abort.signal,deadlineAt}))
      // A late preparation result must still release its resources after a timeout/shutdown.
      void preparing.then(async value=>{if(abort.signal.aborted&&prepared!==value) await value.dispose?.()},()=>{}).catch(()=>{})
      prepared=await abortable(preparing,abort.signal)
      stage('prepared')
      const permit=await withPostgresOperation('start',()=>this.repository.start(claim.lease,this.options.lifecycleProgress))
      if(!permit.continueExecution) return permit.job
      started=true;abort.signal.throwIfAborted()
      stage('started')
      progressPhase='running';if(!this.options.lifecycleProgress)await flushProgress();abort.signal.throwIfAborted()
      handle=prepared.submit({query:claim.prompt,deadlineAt,captureContext:false})
      stage('submitted')
      // Room attempts are steered by the requester's re-@; private attempts by the owner.
      if(this.repository.takeSteering&&this.repository.finishSteering){
        steeringTimer=setInterval(()=>{
          if(steeringWork||abort.signal.aborted)return
          steeringWork=pollSteering().catch(()=>{}).finally(()=>{steeringWork=undefined})
        },500)
        steeringTimer.unref?.()
      }
      events=consume(handle).finally(()=>{streamEnded=true;awaitingSteering?.resolve(null)})
      const outcome=await abortable(Promise.all([handle.result,events]).then(([result])=>result),abort.signal)
      await stopSteering()
      await dispose();abort.signal.throwIfAborted()
      const failed=Boolean(outcome.error)||terminalEvent?.type==='run.failed'||terminalEvent?.type==='run.cancelled'
      if(failed&&modelRequests.attempts>0&&modelRequests.ok===0){
        for(let i=transcript.length-1;i>=0;i--) if(transcript[i].role==='assistant'||transcript[i].role==='reasoning') transcript.splice(i,1)
        text=''
      }
      const explicit=terminalEvent?.type==='run.completed'?terminalEvent.finalText:undefined
      const lastAnswer=[...transcript].reverse().find(m=>m.role==='assistant'&&m.content.trim())?.content
      const returned=outcome.outputText||text
      const finalText=failed?text:explicit??(returned===text?lastAnswer??returned:returned)
      // Some adapters stream progress but return the actual answer only at the
      // end. Persist that answer too, without repeating streamed final text.
      if(!failed&&finalText&&!text.trimEnd().endsWith(finalText.trim())) {
        const missing=finalText.startsWith(text)?finalText.slice(text.length):finalText
        add({role:'assistant',content:missing});text+=missing
      }
      if(!failed&&outcome.workFiles?.length&&!this.options.collectFiles)throw new Error('Runtime artifact publication is not connected')
      const files=!failed&&this.options.collectFiles?await abortable(this.options.collectFiles({...claim,signal:abort.signal,deadlineAt},outcome.workFiles),abort.signal):undefined
      abort.signal.throwIfAborted()
      const failureMessage=failed
        ?(safeFailureMessage(outcome.error)
          ??safeFailureMessage(terminalEvent?.type==='run.failed'?terminalEvent.message:terminalEvent?.type==='run.cancelled'?terminalEvent.reason:undefined)
          ??modelRequests.lastError
          ??'执行未完成。')
        :undefined
      // Harnesses tag a length stop with a machine marker; people only need the explanation.
      const truncated=failureMessage?.startsWith(OUTPUT_TRUNCATED_PREFIX)
      const explanation=truncated?failureMessage?.slice(OUTPUT_TRUNCATED_PREFIX.length):failureMessage
      const activity=snapshotModelRequests(true)
      publication={state:failed?'failed':'completed',messages:transcript,files,
        ...(claim.job.room_id?{roomText:finalText||(failed?explanation||'执行未完成。':'任务已完成，未返回文字。')}:{}),
        ...(failed?{failureCode:truncated?'output_truncated':'runtime_failed',failureMessage:explanation}:{}),
        ...(activity?{modelRequests:activity}:{})}
      await stopProgress()
      const completed=await this.repository.publish(claim.lease,publication)
      published=completed.state==='completed'
      publishedReference=completed.published_room_message_id??completed.published_run_id
      return completed
    } catch(error) {
      abort.abort()
      await stopSteering()
      await stopProgress()
      if(stopReason==='timeout'||stopReason==='shutdown') await this.repository.cancel(claim.job.id).catch(()=>{})
      const stopped=await stopRuntime()
      // Never publish cancellation or retry if process termination could not be confirmed.
      if(!stopped) {
        console.warn('[postgres-runtime-stop-unconfirmed]',{jobId:claim.lease.jobId,attempt:claim.lease.attempt,reason:stopReason??'runtime_error'})
        return this.repository.get(claim.job.id)
      }
      const current=await this.repository.get(claim.job.id)
      if(['completed','failed','cancelled','interrupted'].includes(current.state)) return current
      const activity=snapshotModelRequests(true)
      if(current.state==='cancel_requested') {
        // A pending progress write can observe cancellation before heartbeat
        // does. It is then rejected as inactive, but a confirmed runtime stop
        // still needs acknowledgement. publish rechecks this exact lease and
        // parent authorization; an expired/replaced worker cannot acknowledge.
        const priorFailure=(modelRequests.retrying||(modelRequests.attempts>0&&modelRequests.ok===0))&&modelRequests.lastError
          ?`停止前已尝试 ${modelRequests.attempts} 次模型请求，最近一次失败：${modelRequests.lastError}`
          :undefined
        const cancelledMessage=stopReason==='timeout'
          ?(priorFailure?`已达到运行策略允许的最长执行时间，当前进度已保存。${priorFailure}`:'已达到运行策略允许的最长执行时间，当前进度已保存；直接发送消息（如「继续」）即可接着执行。')
          :priorFailure
        try {return await this.repository.publish(claim.lease,{state:'cancelled',messages:transcript,
          ...(claim.job.room_id?{roomText:text||(cancelledMessage?`已停止。${cancelledMessage}`:'执行已停止。')}:{}),
          ...(stopReason==='timeout'?{failureCode:'execution_timeout'}:{}),
          ...(cancelledMessage?{failureMessage:cancelledMessage}:{}),
          ...(activity?{modelRequests:activity}:{})})}
        catch(error) {if(stopReason==='lease'||stopReason==='authorization')return this.repository.get(claim.job.id);throw error}
      }
      if(stopReason==='lease'||stopReason==='authorization') return current
      // A storage failure cannot change the runtime's outcome. Retry only the
      // identical publication, never the model/tool execution or an invented failure.
      if(publication) return this.repository.publish(claim.lease,publication)
      if(started) {
        const reason=safeFailureMessage(error)
        const truncated=reason?.startsWith(OUTPUT_TRUNCATED_PREFIX)
        const failureMessage=truncated?reason!.slice(OUTPUT_TRUNCATED_PREFIX.length):modelRequests.lastError??reason??'执行未完成。'
        console.warn('[postgres-runtime-failed]',{jobId:claim.lease.jobId,attempt:claim.lease.attempt,...safeErrorSummary(error)})
        return this.repository.publish(claim.lease,{state:'failed',messages:transcript,
          ...(claim.job.room_id?{roomText:text||failureMessage}:{}),
          failureCode:truncated?'output_truncated':'runtime_failed',failureMessage,
          ...(activity?{modelRequests:activity}:{})})
      }
      if(error instanceof HermesInstallationError) console.warn('[postgres-runtime-prepare-failed]',{
        jobId:claim.lease.jobId,attempt:claim.lease.attempt,code:error.code,reason:error.reason,message:error.message,
      })
      else {
        const code=error instanceof PostgresPreparationError?error.code:'prepare_failed'
        console.warn('[postgres-runtime-prepare-failed]',{jobId:claim.lease.jobId,attempt:claim.lease.attempt,code,...safeErrorSummary(error)})
      }
      const prepareCode=error instanceof PostgresPreparationError?error.code:'prepare_failed'
      const prepareMessage=error instanceof PostgresPreparationError?undefined:safeFailureMessage(error)
      return (await (prepareMessage?this.repository.fail(claim.lease,prepareCode,prepareMessage):this.repository.fail(claim.lease,prepareCode))).job
    } finally {
      finished=true;clearTimeout(timer);clearTimeout(deadline);shutdown?.removeEventListener('abort',shutdownListener)
      await stopProgress()
      await heartbeat?.catch(()=>{})
      // A failed disposal is not proof of cancellation; the lease recovery path retains that uncertainty.
      if(!disposed) await settles(dispose(),this.stopGraceMs)
      await prepared?.finalize?.(published,publishedReference)
      stage('finished')
    }
  }
}
