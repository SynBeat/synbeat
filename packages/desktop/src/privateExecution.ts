import { compactExecutorEvent, RuntimeSteeringQueue, MAX_STEERING_CHARS } from '@synbeat/types'
import { createInterface } from 'node:readline'
import type { ApprovalRequest, ExecutorCommand, ExecutorEvent } from '@synbeat/types'
import { LocalDataError, PrivateStore } from './privateStore.js'
import type { LocalExecutionFactory, LocalExecutionInput, LocalExecutionProcess } from './nativeExecution.js'
import { LocalToolApprovals } from './localToolApprovals.js'

interface ActiveRun {
  progress:{phase:string;since:number}
  acceptMessage(message:string,mode:'steer'|'follow_up',requestId:string):void
  reviewQuery:string
  messages:Map<string,{resolve:()=>void;reject:(error:Error)=>void}>
  id:string;agentId:string;sessionId:string;workspace:string;cancelled:boolean;controller:AbortController;child?:LocalExecutionProcess;done:Promise<void>
  approvals:Map<string,ApprovalRequest>;nativeApprovals:LocalToolApprovals;send(command:ExecutorCommand):void
}
export class PrivateExecution {
  private readonly runs=new Map<string,ActiveRun>()
  private closing=false
  private readonly mutations=new Set<string>()
  constructor(private readonly store:PrivateStore,private readonly factory:LocalExecutionFactory,private readonly onFinished?:(agentId:string)=>void){}
  get active(){return this.runs.size>0||this.mutations.size>0}
  busy(agentId:string){return this.mutations.has(agentId)||[...this.runs.values()].some(run=>run.agentId===agentId)}
  async close(){this.closing=true;await Promise.all([...this.runs.values()].map(async run=>{run.cancelled=true;run.controller.abort();await run.child?.process.stop().catch(()=>undefined);await run.done}));await this.factory.close?.()}
  async change<T>(agentId:string,operation:()=>T|Promise<T>):Promise<T>{
    if(this.closing)throw new LocalDataError(401,'请重新登录。')
    if(this.busy(agentId)||this.store.nativeTasks.blocks(agentId))throw new LocalDataError(409,'请先停止运行或核对原生任务。')
    this.mutations.add(agentId)
    try{await this.factory.invalidate?.(agentId);return await operation()}finally{this.mutations.delete(agentId)}
  }
  workspaceBusy(workspaceId:string){return [...this.runs.values()].some(run=>this.store.sessionHasWorkspace(run.sessionId,workspaceId))}
  progress(runId:string){return this.runs.get(runId)?.progress}
  activity(){return [...this.runs.values()].filter(run=>!run.cancelled).map(run=>({agent_id:run.agentId,session_id:run.sessionId,run_id:run.id,approvals:this.approvals(run.agentId,run.sessionId)}))}
  approvals(agentId:string,sessionId:string){return [...this.runs.values()].filter(run=>run.agentId===agentId&&run.sessionId===sessionId).flatMap(run=>[...run.approvals.values(),...run.nativeApprovals.list()].map(item=>({id:item.id,action_digest:item.actionDigest,session_id:item.sessionId,tool_name:item.toolName,tool_input:item.toolInput,severity:item.severity,summary:item.summary,created_at:item.createdAt,timeout_ms:item.timeoutMs})))}
  decide(agentId:string,sessionId:string,id:string,decision:unknown,expectedDigest?:string){
    if(decision!=='approved'&&decision!=='rejected')throw new LocalDataError(422,'请选择批准或拒绝。')
    const run=[...this.runs.values()].find(run=>run.agentId===agentId&&run.sessionId===sessionId&&(run.approvals.has(id)||run.nativeApprovals.list().some(item=>item.id===id)))
    if(!run||run.cancelled)throw new LocalDataError(404,'审批已结束。')
    const actual=run.nativeApprovals.list().find(item=>item.id===id)||run.approvals.get(id)
    if(expectedDigest!==undefined&&actual?.actionDigest!==expectedDigest)throw new LocalDataError(409,'审批内容已变化，请重新确认。')
    if(run.nativeApprovals.list().some(item=>item.id===id)){run.nativeApprovals.decide(id,decision);return}
    const item=run.approvals.get(id)!
    if(Date.now()>item.createdAt+item.timeoutMs){run.approvals.delete(id);throw new LocalDataError(409,'审批已过期。')}
    run.approvals.delete(id);run.send({type:'approval_decision',requestId:id,actionDigest:item.actionDigest,decision})
  }
  async cancel(agentId:string,sessionId:string,id:string){
    const run=this.runs.get(id)
    if(!run||run.agentId!==agentId||run.sessionId!==sessionId)throw new LocalDataError(404,'运行已结束。')
    run.cancelled=true;run.controller.abort();run.approvals.clear();run.send({type:'cancel'});await run.child?.process.stop();await run.done
  }
  async message(agentId:string,sessionId:string,id:string,value:unknown,mode:'steer'|'follow_up',clientRequestId?:unknown){
    const run=this.runs.get(id),message=typeof value==='string'?value.trim():''
    if(!run||run.agentId!==agentId||run.sessionId!==sessionId||run.cancelled||!run.child)throw new LocalDataError(409,'运行已结束或尚未准备好。')
    if(run.approvals.size||run.nativeApprovals.list().length)throw new LocalDataError(409,'请先处理当前工具授权，再插话。')
    if(!message||message.length>MAX_STEERING_CHARS)throw new LocalDataError(422,`请输入 ${MAX_STEERING_CHARS} 字以内的内容。`)
    const requestId=typeof clientRequestId==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(clientRequestId)?clientRequestId:crypto.randomUUID()
    await new Promise<void>((resolve,reject)=>{
      const timer=setTimeout(()=>{run.messages.delete(requestId);reject(new LocalDataError(409,'插话未确认，请检查当前运行状态。'))},10000)
      run.messages.set(requestId,{resolve:()=>{clearTimeout(timer);try{run.acceptMessage(message,mode,requestId);resolve()}catch(error){reject(error)}},reject:error=>{clearTimeout(timer);reject(error)}})
      run.send({type:'message',requestId,message,mode})
    })
    if(run.cancelled||this.runs.get(id)!==run)throw new LocalDataError(409,'运行已结束。')
  }
  submit(input:Omit<LocalExecutionInput,'runId'>,validateSource?:()=>Promise<void>,remote?:{runId:string;memory:{prompt:string;invoke:NonNullable<LocalExecutionInput['memoryTool']>}}):Response{
    if(this.closing)throw new LocalDataError(401,'请重新登录。')
    if(this.busy(input.profile.id)||this.store.nativeTasks.blocks(input.profile.id,this.store.session(input.profile.id,input.sessionId).workspace_id))throw new LocalDataError(409,'这个智能体或工作空间正在执行，或有原生任务需要核对。')
    if([...this.runs.values()].some(run=>run.workspace===input.workspace))throw new LocalDataError(409,'这个空间正在被另一个智能体使用，请稍后再试。')
    if (!remote?.memory) throw new LocalDataError(409, '请通过 Hub 管理的执行环境启动任务。')
    const memoryPrompt = remote.memory.prompt
    const started=performance.now()
    const id=this.store.beginRun(input.profile.id,input.sessionId,input.query,remote?.runId)
    const phases=new Set<string>()
    const mark=(phase:string)=>{if(!phases.has(phase)){this.store.recordTiming(id,phase,performance.now()-started);phases.add(phase)}}
    const encoder=new TextEncoder();let responseClosed=false
    let resolveDone!:()=>void
    const run:ActiveRun={progress:{phase:'preparing',since:Date.now()},acceptMessage:()=>{throw new LocalDataError(409,'运行尚未准备好。')},reviewQuery:input.query,messages:new Map(),id,agentId:input.profile.id,sessionId:input.sessionId,workspace:input.workspace,cancelled:false,controller:new AbortController(),done:new Promise(resolve=>{resolveDone=resolve}),approvals:new Map(),nativeApprovals:new LocalToolApprovals(),send:()=>{}}
    this.runs.set(id,run)
    const stream=new ReadableStream<Uint8Array>({start:controller=>{
      const emit=(type:string,value:Record<string,unknown>)=>{if(!responseClosed)try{controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({...value,run_id:id})}\n\n`))}catch{responseClosed=true}}
      emit('run.started',{source:input.profile.harnessKind})
      const heartbeat=setInterval(()=>emit('run.heartbeat',run.progress),10000);heartbeat.unref()
      const setPhase=(phase:string)=>{if(run.progress.phase!==phase){run.progress={phase,since:Date.now()};emit('run.progress',run.progress)}}
      void(async()=>{
        let segmentStarted=performance.now()
        let finalText: string | undefined
        let text='',reasoning='',failed='',completed=false,protocolError=false,outputBytes=0,reusable=false,timedOut=false
        const pendingTools=new Set<string>()
        const memoryTool: NonNullable<LocalExecutionInput['memoryTool']> = async (operation, signal) => {
          await validateSource?.()
          return remote.memory.invoke(operation, AbortSignal.any([run.controller.signal,...(signal?[signal]:[])]))
        }
        let deadline:ReturnType<typeof setTimeout>|undefined
        let renewalTimer:ReturnType<typeof setInterval>|undefined,expectedRenewal:string|undefined
        let sourceWatch:ReturnType<typeof setInterval>|undefined, checkingSource=false
        const flush=()=>{if(reasoning){this.store.appendRuntimeMessage(id,'reasoning',reasoning);reasoning=''}if(text){this.store.appendRuntimeMessage(id,'assistant',text);text=''}}
        const applyMessage=(message:string,mode:'steer'|'follow_up',requestId:string)=>{
          flush()
          const now=new Date().toISOString(),duration=Math.round(performance.now()-segmentStarted)
          this.store.appendRuntimeMessage(id,'segmentBoundary',JSON.stringify({duration_ms:duration,at:now,request_id:requestId}))
          const messageId=this.store.appendRuntimeMessage(id,'user',message)
          run.reviewQuery=(run.reviewQuery+'\n'+message).slice(-32000)
          emit('message.accepted',{message,mode,request_id:requestId,message_id:messageId,created_at:now,duration_ms:duration})
          segmentStarted=performance.now();finalText=undefined
        }
        const steering=new RuntimeSteeringQueue(({message,mode,requestId})=>applyMessage(message,mode,requestId))
        run.acceptMessage=(message,mode,requestId)=>{
          if(input.profile.harnessKind!=='pi'){applyMessage(message,mode,requestId);return}
          this.store.appendRuntimeMessage(id,'userQueued',JSON.stringify({message,mode,request_id:requestId}))
          run.reviewQuery=(run.reviewQuery+'\n'+message).slice(-32000)
          emit('message.queued',{message,mode,request_id:requestId,created_at:new Date().toISOString()})
          steering.accepted({message,mode,requestId},true)
        }

        try{
          if(validateSource){
            await validateSource()
            sourceWatch=setInterval(()=>{
              if(checkingSource||run.cancelled)return
              checkingSource=true
              void validateSource().catch(()=>{failed='工作空间或来源授权已失效，已停止本次处理。';run.cancelled=true;run.controller.abort();run.send({type:'cancel'});void run.child?.process.stop().catch(()=>undefined)}).finally(()=>{checkingSource=false})
            },1500)
            sourceWatch.unref()
          }
          run.child=await this.factory({...input,systemPrompt:input.systemPrompt+memoryPrompt,memoryTool,runId:id,approveNativeTool:(request,signal)=>run.nativeApprovals.request(input.sessionId,request,signal),onModelRequest:input.profile.harnessKind!=='pi'?()=>{mark('model_request');emit('runtime.timing',{source:input.profile.harnessKind,phase:'model_request',elapsedMs:performance.now()-started})}:undefined,signal:run.controller.signal})
          mark('factory_ready')
          const child=run.child.process
          run.send=command=>{if(!child.stdin.destroyed)child.stdin.write(JSON.stringify(command)+'\n',error=>{if(error)void child.stop().catch(()=>undefined)})}
          if(run.cancelled||this.closing){await child.stop();return}
          const warm=run.child.initialize.keepAlive===true
          let turnDone!:()=>void
          const finished=new Promise<void>(resolve=>{turnDone=resolve})
          const setDeadline=(expiresAt:string)=>{
            if(deadline)clearTimeout(deadline)
            const remaining=Date.parse(expiresAt)-Date.now()
            if(!Number.isFinite(remaining))throw new Error('Invalid execution authority lease.')
            deadline=setTimeout(()=>{timedOut=true;void child.stop().catch(()=>undefined)},Math.max(1,remaining));deadline.unref()
          }
          setDeadline(run.child.initialize.grant.payload.expiresAt)
          if(run.child.renew){
            renewalTimer=setInterval(()=>{
              if(!ready||resultSeen||barrierSeen||run.cancelled||this.closing||expectedRenewal)return
              try{const renewal=run.child!.renew!();expectedRenewal=renewal.grant.payload.expiresAt;run.send(renewal)}catch{failed='本机执行授权续期失败，任务已停止。';void child.stop().catch(()=>undefined)}
            },120_000);renewalTimer.unref()
          }
          let ready=false,resultSeen=false,barrierSeen=false
          const lines=createInterface({input:child.stdout,crlfDelay:Infinity})
          if(process.env.SYNBEAT_DESKTOP_EXECUTION_TRACE==='1')child.stderr.on('data',bytes=>console.error('Executor diagnostic:',bytes.toString()))
          else child.stderr.resume() // Owner diagnostics never go to the renderer.
          lines.on('line',line=>{
            try{
              if(Buffer.byteLength(line)>2*1024*1024)throw new Error('Executor event exceeded its limit.')
              const event=compactExecutorEvent(JSON.parse(line) as ExecutorEvent)
              outputBytes+=Buffer.byteLength(JSON.stringify(event))
              if(outputBytes>8*1024*1024)throw new Error('Executor output exceeded its limit.')
              if(event.type==='renewed'){
                if(event.runId!==id||!expectedRenewal||event.expiresAt!==expectedRenewal)throw new Error('Unexpected lease renewal acknowledgement.')
                setDeadline(event.expiresAt);expectedRenewal=undefined;return
              }
              if(event.type==='message_ack'){
                const pending=run.messages.get(event.requestId);run.messages.delete(event.requestId)
                if(event.accepted&&!run.cancelled&&!this.closing){if(pending)flush();pending?.resolve()}else pending?.reject(new LocalDataError(409,event.message||'插话未送达。'))
                return
              }
              if(run.cancelled||this.closing)return
              if(barrierSeen||resultSeen&&event.type==='agent_event')throw new Error('Executor emitted after its turn boundary.')
              if(event.type==='ready'){
                if(ready||event.runId!==id)throw new Error('Executor identity mismatch.')
                mark('executor_ready')
                ready=true;run.send({type:'submit',query:input.query,systemPrompt:input.systemPrompt+memoryPrompt,history:input.history})
              }else if(event.type==='approval_request'){
                if(!ready||event.request.sessionId!==input.sessionId||!event.request.actionDigest||run.approvals.size>=32)throw new Error('Invalid approval scope.')
                run.approvals.set(event.request.id,event.request)
              }else if(event.type==='agent_event'){
                if(!ready)throw new Error('Executor emitted before initialization.')
                const e=event.event
                if(e.type==='context_compaction.started')setPhase('compacting')
                else if(e.type==='context_compaction.completed'||e.type==='context_compaction.failed')setPhase('waiting')
                else if(e.type==='reasoning_delta')setPhase('thinking')
                else if(e.type==='text_delta'||e.type==='tool_call')setPhase('working')
                else if(e.type==='runtime.timing'&&e.phase==='model_request')setPhase('waiting')
                if(['context_compaction.started','context_compaction.completed','context_compaction.failed','context_compaction.retry'].includes(e.type)){
                  const data=e as unknown as Record<string,unknown>
                  this.store.appendRuntimeMessage(id,'runtime.compaction',JSON.stringify({type:e.type,reason:data.reason,tokensBefore:data.tokensBefore,estimatedTokensAfter:data.estimatedTokensAfter,message:data.message,attempt:data.attempt,maxAttempts:data.maxAttempts}))
                }
                if(e.type==='model_retry'&&e.state==='retrying'){
                  if(e.discardTextChars)text=text.slice(0,-e.discardTextChars)
                  if(e.discardReasoningChars)reasoning=reasoning.slice(0,-e.discardReasoningChars)
                }
                if(e.type==='message.delivered'){
                  steering.delivered(e.message,e.mode)
                  return
                }
                if(e.type==='runtime.timing'&&e.source==='pi'&&['native_ready','model_request','model_activity'].includes(e.phase))mark(e.phase)
                if(e.type==='text_delta'&&e.delta)mark('first_text')
                if(e.type==='text_delta')text+=e.delta
                if(e.type==='reasoning_delta')reasoning+=e.delta
                if(e.type==='tool_call'){pendingTools.add(e.toolCallId);flush();this.store.appendRuntimeMessage(id,'toolCall',e.arguments,e.toolName,e.toolCallId)}
                if(e.type==='tool_result'){pendingTools.delete(e.toolCallId);this.store.appendRuntimeMessage(id,'toolResult',e.content,e.toolName,e.toolCallId,e.isError);run.approvals.clear()}
                if(e.type==='run.completed')finalText=e.finalText
                if(e.type==='run.failed')failed=e.message
                if(!['run.started','run.completed','run.failed','run.cancelled'].includes(e.type))emit(e.type,e as unknown as Record<string,unknown>)
              }else if(event.type==='result'){
                if(!ready||resultSeen)throw new Error('Executor result arrived outside its turn.')
                resultSeen=true
                mark('result')
                failed=event.result.error||failed;completed=!failed;flush();if(!warm)run.send({type:'shutdown'})
              }else if(event.type==='status'&&event.state==='completed'){
                if(!ready||!resultSeen)throw new Error('Executor completed without a result.')
                barrierSeen=true;turnDone()
              }else if(event.type==='fatal'){failed='智能体执行失败，请检查模型与运行配置。';run.send({type:'shutdown'})}
            }catch{protocolError=true;failed='智能体执行通道异常。';void child.stop().catch(()=>undefined)}
          })
          run.send(run.child.initialize)
          const outcome=await (warm?Promise.race([finished.then(()=>({kind:'turn' as const})),child.wait.then(exit=>({kind:'exit' as const,exit}))]):child.wait.then(exit=>({kind:'exit' as const,exit})))
          lines.close();flush()
          reusable=outcome.kind==='turn'&&completed&&!failed&&pendingTools.size===0&&!protocolError&&!run.cancelled&&!this.closing&&!timedOut
          if(!run.cancelled&&!this.closing&&(timedOut||!completed||protocolError||outcome.kind==='exit'&&(warm||outcome.exit.exitCode!==0)))failed=failed||(timedOut||outcome.kind==='exit'&&outcome.exit.reason==='timeout'?'执行超时。':'智能体执行未完成。')
        }catch(error){failed=error instanceof LocalDataError?error.message:'无法启动智能体，请检查模型与运行配置。'}
        finally{
          if(timedOut)failed=run.child?.renew?'本机执行授权未能续期，任务已停止。':'执行超时。'
          if(deadline)clearTimeout(deadline)
          if(renewalTimer)clearInterval(renewalTimer)
          if(sourceWatch)clearInterval(sourceWatch)
          try{
            if(run.child?.release)await run.child.release(reusable&&!run.cancelled&&!this.closing)
            else await run.child?.cleanup()
          }catch{failed=failed||'运行清理失败，请重新启动应用。'}
          try{
            mark('cleanup_done')
            flush();const state=run.cancelled||this.closing?'cancelled':failed||!completed?'failed':'completed'
            if(state==='completed'&&finalText!==undefined)this.store.appendRuntimeMessage(id,'finalAnswer',finalText)
            this.store.finishRun(id,state,failed)
            this.onFinished?.(input.profile.id)
            emit(`run.${state}`,failed?{message:failed,retryable:false}: {...(state==='completed'?{finalText}:{}),duration_ms:Math.round(performance.now()-segmentStarted)})
          }finally{clearInterval(heartbeat);for(const pending of run.messages.values())pending.reject(new LocalDataError(409,'运行已结束，插话未送达。'));run.messages.clear();run.nativeApprovals.clear();run.approvals.clear();this.runs.delete(id);resolveDone();if(!responseClosed){responseClosed=true;controller.close()}}
        }
      })()
    },cancel(){responseClosed=true}})
    return new Response(stream,{headers:{'Content-Type':'text/event-stream','Cache-Control':'no-store','X-Accel-Buffering':'no'}})
  }
}
