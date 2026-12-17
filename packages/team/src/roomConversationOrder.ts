import type {Room,RoomAgentJob,TaskMessage} from './api'
import { displayTime } from './displayTime'

type ConversationRow={id:string;ts?:string|null;time?:string;execution?:{ts:string;jobs:RoomAgentJob[];replyId?:string}}

/** Teams keep each turn at its start; group replies move to delivery time on completion. */
export function orderRoomConversation<T extends ConversationRow>(rows:T[],jobs:RoomAgentJob[],durable:TaskMessage[],surface:Room['conversation_kind']='collaboration'):T[]{
  const stableStart = surface === 'agent_team'
  const byJob=new Map(jobs.map(job=>[job.id,job]))
  const byRun=new Map(jobs.filter(job=>job.run_id).map(job=>[`${job.agent_id}:${job.run_id}`,job]))
  const byMessage=new Map(durable.flatMap(message=>{
    const meta=message.metadata
    const job=byRun.get(`${meta?.event==='agent_relay'?meta.from_agent_id:message.sender_id}:${meta?.runtime_run_id || meta?.source_run_id}`)
    return message.id&&job?[[message.id,job] as const]:[]
  }))
  for(const job of jobs)if(job.published_message_id)byMessage.set(job.published_message_id,job)
  const position=(row:T)=>{
    const transient=/^room-(?:stream|execution):(.+)$/.exec(row.id)
    const job=byMessage.get(row.id)||(transient?byJob.get(transient[1]):undefined)
    const delivered = job?.postgres ? Boolean(job.completed_at) : !transient && (job?.status === 'completed' || Boolean(row.execution?.replyId))
    const deliveryTime = row.ts || ''
    const completedAt = job?.completed_at || ''
    const anchor = delivered && !stableStart
      ? (completedAt > deliveryTime ? completedAt : deliveryTime)
      // A relay's queue time can precede its sender's reply. Use actual start
      // for live rows, and retain that anchor for completed team turns too.
      : job?.started_at || row.execution?.ts || job?.created_at || deliveryTime
    return {anchor,delivered,jobId:job?.id||row.execution?.jobs[0]?.id}
  }
  return rows.map((row,index)=>({row,index,...position(row)})).sort((a,b)=>
    a.anchor.localeCompare(b.anchor)||Number(Boolean(a.jobId))-Number(Boolean(b.jobId))
      ||(a.jobId&&b.jobId?a.jobId.localeCompare(b.jobId):a.index-b.index)
  ).map(({row,anchor,delivered}) => (stableStart || delivered) && anchor && row.time !== undefined && row.ts !== anchor
    ? { ...row, ts: anchor, time: displayTime(anchor) } : row)
}
