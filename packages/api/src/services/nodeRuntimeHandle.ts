import type { ApprovalService, ExecutorEvent, NodeRunEnvelope, RelayDispatcher, RuntimeStreamEvent, RuntimeSubmitHandle, RuntimeTurnResult } from '@synbeat/types'
import { ExecutionNodeService } from './executionNodeService.js'
import { sameRelayContext } from './sandboxRuntimeHandle.js'

export function createNodeRuntimeHandle(input: { envelope:NodeRunEnvelope; approvals:ApprovalService; relay?:RelayDispatcher; service?:ExecutionNodeService }):RuntimeSubmitHandle {
  const service=input.service||new ExecutionNodeService(), envelope=input.envelope, runId=envelope.grant.payload.runId
  service.enqueue(envelope)
  const pendingApprovals=new Set<string>()
  let terminal:RuntimeStreamEvent|undefined, stopped=false, cursor=0
  const values:RuntimeStreamEvent[]=[],waiters:Array<(item:IteratorResult<RuntimeStreamEvent>)=>void>=[]
  let ended=false
  const push=(event:RuntimeStreamEvent)=>{const waiter=waiters.shift();if(waiter)waiter({done:false,value:event});else values.push(event)}
  const result=(async():Promise<RuntimeTurnResult>=>{
    push({type:'runtime.timing',runId,source:'desktop',phase:'node_wait',elapsedMs:0})
    let claimed=false
    while(true){
      const delivery=service.live(runId)
      if(!delivery)throw new Error('Device dispatch disappeared')
      if(!claimed && delivery.state==='claimed'){claimed=true;push({type:'runtime.timing',runId,source:'desktop',phase:'node_ready',elapsedMs:0})}
      const batch=service.events(runId,cursor)
      for(const row of batch){
        const event=JSON.parse(row.event_json) as ExecutorEvent;cursor=row.sequence
        if(event.type==='agent_event'){
          if(['run.completed','run.failed','run.cancelled'].includes(event.event.type))terminal=event.event
          else push(event.event)
        }else if(event.type==='approval_request'){
          if(pendingApprovals.has(event.request.id)||pendingApprovals.size>=32){service.cancel(runId);continue}
          pendingApprovals.add(event.request.id)
          // Never await a human decision in the event drain: Stop and lease
          // expiry must continue to be processed while approval is pending.
          void(async()=>{
            const request=event.request
            const persisted=await input.approvals.createRequest({sessionId:request.sessionId,toolName:request.toolName,toolInput:request.toolInput,severity:request.severity,summary:request.summary,timeoutMs:request.timeoutMs})
            const decision=await input.approvals.waitForDecision(persisted.id,persisted.timeoutMs)
            if(service.live(runId)?.state==='claimed')service.command(runId,{type:'approval_decision',requestId:request.id,actionDigest:request.actionDigest,decision:decision==='approved'?'approved':'rejected'})
          })().catch(()=>service.cancel(runId)).finally(()=>pendingApprovals.delete(event.request.id))
        }else if(event.type==='relay_request'){
          void(async()=>{
            const expected=envelope.submit.relayContext
            const result=input.relay&&expected&&sameRelayContext(event.context,expected)?await input.relay.dispatch(expected,event.input):{ok:false as const,error:'Relay context mismatch'}
            if(service.live(runId)?.state==='claimed')service.command(runId,{type:'relay_result',requestId:event.requestId,result})
          })().catch(()=>service.cancel(runId))
        }
      }
      if(['completed','failed','cancelled','interrupted'].includes(delivery.state)&&cursor>=delivery.last_sequence){
        const output=delivery.result_json?JSON.parse(delivery.result_json) as RuntimeTurnResult:{error:'本机执行已中断。'}
        if(delivery.state==='cancelled'||stopped){
          push(terminal?.type==='run.cancelled'?terminal:{type:'run.cancelled',runId,source:'desktop',reason:'cancelled'})
          return {...output,error:'cancelled'}
        }
        if(delivery.state==='interrupted')return {...output,error:output.error||'本机执行已中断。'}
        if(terminal)push(terminal)
        return output
      }
      if(batch.length===100)continue
      await new Promise(resolve=>setTimeout(resolve,100))
    }
  })().catch((error):RuntimeTurnResult=>({error:error instanceof Error?error.message:String(error)})).finally(async()=>{await input.approvals.cancelAllPending(envelope.grant.payload.systemSessionId).catch(()=>undefined);ended=true;while(waiters.length)waiters.shift()!({done:true,value:undefined})})
  return {runId,result,events:{[Symbol.asyncIterator]:()=>({next:()=>values.length?Promise.resolve({done:false,value:values.shift()!}):ended?Promise.resolve({done:true,value:undefined}):new Promise(resolve=>waiters.push(resolve))})},cancel:async()=>{
    stopped=true;service.cancel(runId);await input.approvals.cancelAllPending(envelope.grant.payload.systemSessionId).catch(()=>undefined);await result
  }}
}
