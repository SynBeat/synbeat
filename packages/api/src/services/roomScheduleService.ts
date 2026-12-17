import { randomUUID } from 'node:crypto'
import { and, eq, inArray, max } from 'drizzle-orm'
import { getDatabase, getRawDatabase, schedules, scheduleRuns, teamRoomAgentJobs, teamRoomMessages, users, type Schedule } from '@synbeat/core'
import { requireRoomPermission } from '../middleware/auth.js'
import { roomWorkspaceId, roomHasWorkspace } from './conversationWorkspaceBindings.js'
import { scheduleForChain, scheduleNotification } from './scheduleToolService.js'

/** One durable trigger and one normal room job, committed with the firing ledger. */
export function enqueueRoomSchedule(row: Schedule, executionId: string) {
  const db=getDatabase(),raw=getRawDatabase()
  try { db.transaction(tx=>{
    const firing=tx.select().from(scheduleRuns).where(eq(scheduleRuns.id,executionId)).get()
    if (!firing || firing.roomJobId || firing.status!=='queued') return
    const now=new Date().toISOString()
      const current=tx.select().from(schedules).where(eq(schedules.id,row.id)).get()
      if (!current?.enabled || current.cancelledAt || current.expiresAt && current.expiresAt<=now) throw new Error('计划已停用或到期。')
      const owner=tx.select().from(users).where(eq(users.id,row.userId)).get()
      if (!owner || owner.status!=='active') throw new Error('计划创建者已停用。')
      const {room}=requireRoomPermission({...owner,__jwtPayload:{org_id:row.organizationId}} as any,row.roomId!)
      if (!raw.prepare("SELECT 1 FROM team_room_members WHERE organization_id=? AND room_id=? AND subject_type='agent' AND subject_id=? AND status='active'").get(row.organizationId,row.roomId,row.agentId)) throw new Error('执行智能体已离开本群。')
      const workspaceId=row.workspaceId||roomWorkspaceId(room)
      if (!roomHasWorkspace(room,workspaceId)) throw new Error('计划绑定的工作空间已不可用。')
      const jobId=randomUUID(),messageId=randomUUID(),chainId=`schedule:${executionId}`
      const sequence=(tx.select({value:max(teamRoomMessages.sequence)}).from(teamRoomMessages).where(and(eq(teamRoomMessages.organizationId,row.organizationId),eq(teamRoomMessages.roomId,row.roomId!))).get()?.value||0)+1
      tx.insert(teamRoomMessages).values({id:messageId,organizationId:row.organizationId,roomId:row.roomId!,sequence,senderType:'system',senderId:'scheduler',body:`定时任务：${row.name}`,threadKey:'general',createdAt:now,
        metadataJson:JSON.stringify({event:'schedule_trigger',schedule_id:row.id,schedule_run_id:executionId,content:row.prompt||`执行定时任务：${row.name}`,notification_mode:row.notificationMode,source_message_id:row.sourceMessageId,workspace_id:workspaceId})}).run()
      tx.insert(teamRoomAgentJobs).values({id:jobId,organizationId:row.organizationId,roomId:row.roomId!,workspaceId,agentId:row.agentId!,requestedByUserId:row.userId,messageId,chainId,hop:0,status:'queued',maxAttempts:1,createdAt:now}).run()
      tx.update(scheduleRuns).set({roomJobId:jobId}).where(eq(scheduleRuns.id,executionId)).run()
  }) } catch(error) {
    db.update(scheduleRuns).set({status:'skipped',error:error instanceof Error?error.message:'计划无法执行。',completedAt:new Date().toISOString()}).where(eq(scheduleRuns.id,executionId)).run()
  }
}

export function roomScheduleQuery(chain: string | null, fallback: string, rootJobId: string) {
  const schedule=scheduleForChain(chain)
  if (!schedule) return fallback
  const meta=JSON.parse(schedule.metadata_json)
  const agent=(getRawDatabase().prepare('SELECT agent_id FROM team_room_agent_jobs WHERE id=?').get(rootJobId) as {agent_id:string}|undefined)?.agent_id
  return `这是用户安排的周期任务，本次时间：${new Date().toISOString()}。先查看当前群上下文，再执行下面的工作。不要新建、延长或恢复周期计划。\n${schedule.room_job_id===rootJobId?meta.content:fallback}\n`+
    (agent!==schedule.root_agent_id ? '你是本次计划的协作者，请通过 send_to_agent 把结果交回发起交接的智能体。' :
    (meta.notification_mode==='changes' ? '这是巡检：没有变化或无需用户处理时保持安静。结束前必须调用 manage_schedule(action="complete", summary, notify, message)，notify=true 时提供要发送的完整消息。需要交接时用 send_to_agent；协作者可以交回结果，但最终通知由你提交。' : '这是定期汇报：完成后将结果回复到当前会话。')
    )
}

/** Reconcile the whole relay chain, including downstream work and silent conclusions. */
export function reconcileRoomSchedules() {
  const db=getDatabase(),raw=getRawDatabase()
  for (const firing of db.select().from(scheduleRuns).where(inArray(scheduleRuns.status,['queued','running'])).all()) {
    if (!firing.roomJobId) continue
    const jobs=db.select().from(teamRoomAgentJobs).where(and(eq(teamRoomAgentJobs.organizationId,firing.organizationId),eq(teamRoomAgentJobs.chainId,`schedule:${firing.id}`))).all()
    const root=jobs.find(job=>job.id===firing.roomJobId)
    if (!root) continue
    const active=jobs.some(job=>['queued','retry_wait','running','cancel_requested'].includes(job.status))
    let state: typeof scheduleRuns.$inferSelect.status=active ? jobs.some(job=>job.startedAt)?'running':'queued' : jobs.some(job=>job.status==='failed')?'failed':jobs.some(job=>job.status==='interrupted')?'interrupted':jobs.some(job=>job.status==='cancelled')?'cancelled':'completed'
    const latest=[...jobs].filter(job=>job.runId).sort((a,b)=>String(b.completedAt||b.startedAt).localeCompare(String(a.completedAt||a.startedAt)))[0]||root
    const summary=raw.prepare(`SELECT c.result_json FROM schedule_check_results c JOIN team_room_agent_jobs j ON j.id=c.job_id WHERE j.organization_id=? AND j.chain_id=? AND j.agent_id=? AND j.status='completed' ORDER BY j.completed_at DESC LIMIT 1`).get(root.organizationId,root.chainId,root.agentId) as {result_json:string}|undefined
    const replies=db.select().from(teamRoomMessages).where(and(eq(teamRoomMessages.organizationId,firing.organizationId),eq(teamRoomMessages.roomId,root.roomId),eq(teamRoomMessages.senderType,'agent'))).all()
      .filter(message=>jobs.some(job=>job.runId===JSON.parse(message.metadataJson||'{}').runtime_run_id))
    const quiet=scheduleNotification(root.chainId)==='changes'
    const missingConclusion=quiet && state==='completed' && !summary
    if (missingConclusion) state='failed'
    const result=quiet && summary ? JSON.parse(summary.result_json).summary : replies.sort((a,b)=>a.sequence-b.sequence).map(row=>row.body).join('\n\n')
    db.update(scheduleRuns).set({status:state,sessionId:latest.sessionId,runtimeRunId:latest.runId,startedAt:root.startedAt,completedAt:active?null:new Date().toISOString(),resultText:String(result||'').slice(0,100_000),error:jobs.find(job=>job.error)?.error||(missingConclusion?'巡检协作链没有提交最终检查结论。':null)}).where(eq(scheduleRuns.id,firing.id)).run()
  }
}
