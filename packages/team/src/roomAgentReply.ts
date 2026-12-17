import { localText } from './language'
import type {RoomAgentJob} from './api'
import type {AgentBlock} from './agentTurnPresentation'
import type {AgentProgress} from './agentProgress'
import {isLiveRoomJob} from './roomWorkbench'
import {roomJobQueueState} from './roomJobQueueState'

/** Room transports feed the same reply renderer used by private chats. */
export function roomAgentReply(job:RoomAgentJob,answer?:string){
 const running=isLiveRoomJob(job)
 const rawFinalText=running?undefined:answer??job.progress.final_text
 const blocks:AgentBlock[]=(job.progress.events||[]).map(event=>event.kind==='text'||event.kind==='thinking'
  ?{kind:event.kind,text:event.text}
  :{kind:'tool',id:event.id,name:event.name,input:event.input,result:event.result,state:event.state==='failed'?'error':event.state==='completed'?'success':running?'running':'error'})
 const failure=job.status==='cancelled'
  ?(job.error?`已停止 · ${job.error}`:'已停止')
  :(job.error||(job.status==='failed'?localText("Run failed", "执行失败"):job.status==='interrupted'?localText("Run interrupted", "执行中断"):undefined))
 const redundantErrorAnswer=!running&&(job.status==='failed'||job.status==='cancelled')&&!blocks.some(block=>block.kind==='text')
  &&Boolean(rawFinalText&&(rawFinalText===job.error||rawFinalText==='执行未完成。'||rawFinalText==='执行已停止。'||(job.status==='cancelled'&&rawFinalText.startsWith(localText("Stopped.", "已停止。")))))
 const finalText=redundantErrorAnswer?undefined:rawFinalText
 if(finalText&&!blocks.some(block=>block.kind==='text'))blocks.push({kind:'text',text:finalText})
 const startup=job.progress.startup,queue=roomJobQueueState(job)
 const phase:AgentProgress['phase']=startup?.phase==='device'?'device':startup?.phase==='waiting'?'waiting':startup?.phase==='active'?'working':'preparing'
 const since=Date.parse(startup?.since||job.started_at||job.created_at)
 const progress:AgentProgress={phase,since:Number.isFinite(since)?since:Date.now(),...(queue?{label:queue.label}:job.status==='retry_wait'?{label:localText("Waiting to retry", "等待重试")}:job.status==='cancel_requested'?{label:localText("Stopping", "正在停止")}:{})}
 const startedAt=Date.parse(job.created_at||job.started_at||''),endedAt=Date.parse(job.completed_at||'')
 const mr=job.progress.model_requests
 const modelRetry=running&&mr?.retrying?{attempt:mr.attempts,status:mr.last_status,error:mr.last_error}:undefined
 return {blocks,running,progress,finalText,failure,modelRetry,retryable:false,
  startedAt:Number.isFinite(startedAt)?startedAt:undefined,
  durationMs:!running&&Number.isFinite(endedAt)&&Number.isFinite(startedAt)?Math.max(0,endedAt-startedAt):undefined}
}
