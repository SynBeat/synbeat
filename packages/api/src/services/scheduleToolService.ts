import { createHash, randomUUID } from 'node:crypto'
import { Cron } from 'croner'
import { and, eq, isNull } from 'drizzle-orm'
import { getDatabase, getRawDatabase, HttpError, schedules, teamRoomAgentJobs, teamRoomMessages, users, type Schedule } from '@synbeat/core'
import { scheduleOperation, type RelayTurnContext, type ScheduleAction } from '@synbeat/types'
import { requireRoomPermission } from '../middleware/auth.js'

export function scheduleTiming(cron: string, timezone: string, expires: string | null, now = new Date(), limited = true) {
  let next: Date | null
  try {
    new Intl.DateTimeFormat('en-US',{timeZone:timezone})
    if (limited && cron.trim().split(/\s+/).length!==5) throw new Error('请使用五段 cron 表达式')
    const timer = new Cron(cron,{timezone,paused:true})
    next = timer.nextRun(now)
    if (!next) throw new Error('没有后续执行时间')
    if (limited) {
      const times=timer.nextRuns(100,now)
      if (times.some((time,index)=>index>0 && time.getTime()-times[index-1].getTime()<15*60_000)) throw new Error('执行间隔不能短于 15 分钟')
    }
  } catch(error) { throw new HttpError(422,'定时设置无效：'+(error instanceof Error?error.message:String(error))) }
  if (expires!==null && (!/(Z|[+-]\d\d:\d\d)$/.test(expires) || !Number.isFinite(Date.parse(expires)) || Date.parse(expires)<=now.getTime())) throw new HttpError(422,'截止时间须为带时区的未来时间。')
  if (expires && next.getTime()>Date.parse(expires)) throw new HttpError(422,'截止时间前没有可执行的计划。')
  return {next:next.toISOString(),expires:expires?new Date(expires).toISOString():null}
}

export function scheduleView(row: Schedule) {
  const raw=getRawDatabase()
  const agent=row.createdByAgentId ? raw.prepare('SELECT name FROM agents WHERE id=? AND organization_id=?').get(row.createdByAgentId,row.organizationId) as {name:string}|undefined : undefined
  const source=row.sourceMessageId ? raw.prepare('SELECT body FROM team_room_messages WHERE id=? AND organization_id=? AND room_id=?').get(row.sourceMessageId,row.organizationId,row.roomId) as {body:string}|undefined : undefined
  return {id:row.id,name:row.name,description:row.description||'',cron_expression:row.cronExpression,timezone:row.timezone||'UTC',enabled:row.enabled,
    agent_id:row.agentId,room_id:row.roomId,session_id:row.sessionId,prompt:row.prompt||'',last_run_at:row.lastRunAt,next_run_at:row.nextRunAt,created_at:row.createdAt,
    expires_at:row.expiresAt,cancelled_at:row.cancelledAt,notification_mode:row.notificationMode,created_by_agent:agent?.name||null,
    source_message_id:row.sourceMessageId,source_run_id:row.sourceRunId,source_text:source?.body.slice(0,2000)||(row.sourceRunId ? (raw.prepare("SELECT content FROM messages WHERE organization_id=? AND run_id=? AND role='user' ORDER BY id LIMIT 1").get(row.organizationId,row.sourceRunId) as {content:string}|undefined)?.content.slice(0,2000) : null)||null}
}

/** Withdraw only firings which have never started; pause is not an in-flight cancellation. */
export function withdrawQueuedSchedules(id: string) {
  const raw=getRawDatabase(),now=new Date().toISOString()
  raw.prepare(`UPDATE team_room_agent_jobs SET status='cancelled',completed_at=?,error='计划已停用。'
    WHERE id IN (SELECT room_job_id FROM schedule_runs WHERE schedule_id=? AND status='queued') AND status IN ('queued','retry_wait') AND started_at IS NULL`).run(now,id)
  raw.prepare("UPDATE private_execution_tasks SET state='cancelled',ended_at=?,error='计划已停用。' WHERE state='queued' AND request_id IN (SELECT 'schedule:'||id FROM schedule_runs WHERE schedule_id=? AND status IN ('queued','running'))").run(now,id)
  raw.prepare("UPDATE schedule_runs SET status='cancelled',completed_at=?,error='计划已停用。' WHERE schedule_id=? AND status='running' AND EXISTS (SELECT 1 FROM private_execution_tasks t WHERE t.request_id='schedule:'||schedule_runs.id AND t.state='cancelled')").run(now,id)
  raw.prepare(`UPDATE schedule_runs SET status='cancelled',completed_at=?,error='计划已停用。'
    WHERE schedule_id=? AND status='queued' AND (room_job_id IS NULL OR room_job_id IN (SELECT id FROM team_room_agent_jobs WHERE status='cancelled' AND started_at IS NULL))`).run(now,id)
}

export function scheduleForChain(chain: string | null | undefined) {
  if (!chain?.startsWith('schedule:')) return undefined
  return getRawDatabase().prepare(`SELECT r.id,r.room_job_id,j.agent_id AS root_agent_id,s.id AS schedule_id,s.notification_mode,m.metadata_json
    FROM schedule_runs r JOIN schedules s ON s.id=r.schedule_id AND s.organization_id=r.organization_id
    JOIN team_room_agent_jobs j ON j.id=r.room_job_id JOIN team_room_messages m ON m.id=j.message_id
    WHERE r.id=?`).get(chain.slice(9)) as {id:string;room_job_id:string;root_agent_id:string;schedule_id:string;notification_mode:string;metadata_json:string}|undefined
}
export function scheduleNotification(chain: string | null | undefined) {
  const schedule=scheduleForChain(chain)
  return schedule ? JSON.parse(schedule.metadata_json).notification_mode as string : undefined
}
export function scheduledReply(jobId: string, chain: string, fallback: string) {
  const schedule=scheduleForChain(chain)
  if (!schedule || scheduleNotification(chain)!=='changes') return fallback
  const job=getRawDatabase().prepare('SELECT agent_id FROM team_room_agent_jobs WHERE id=?').get(jobId) as {agent_id:string}|undefined
  if (job?.agent_id!==schedule.root_agent_id) return ''
  const receipt=getRawDatabase().prepare('SELECT result_json FROM schedule_check_results WHERE job_id=?').get(jobId) as {result_json:string}|undefined
  if (!receipt) {
    const handedOff=getRawDatabase().prepare("SELECT 1 FROM team_room_messages WHERE json_extract(metadata_json,'$.source_job_id')=? AND json_extract(metadata_json,'$.intent')='request'").get(jobId)
    if (handedOff) return ''
    throw new HttpError(409,'巡检未提交检查结论，请在定时任务记录中核对；没有自动发送消息。')
  }
  const result=JSON.parse(receipt.result_json) as ScheduleAction
  return result.notify ? result.message! : ''
}

export class ScheduleToolService {
  action(context: RelayTurnContext, input: ScheduleAction, callId?: string): Record<string,unknown> {
    const operation=scheduleOperation(input),db=getDatabase(),raw=getRawDatabase()
    const user=db.select().from(users).where(eq(users.id,context.requesterUserId)).get()
    if (!user || user.status!=='active') throw new HttpError(403,'计划发起人已不可用。')
    const access=requireRoomPermission({...user,__jwtPayload:{org_id:context.organizationId}} as any,context.roomId)
    if (!raw.prepare("SELECT 1 FROM team_room_members WHERE organization_id=? AND room_id=? AND subject_type='agent' AND subject_id=? AND status='active'").get(context.organizationId,context.roomId,context.fromAgentId)) throw new HttpError(403,'智能体已不在本群。')
    const job=db.select().from(teamRoomAgentJobs).where(and(eq(teamRoomAgentJobs.organizationId,context.organizationId),eq(teamRoomAgentJobs.roomId,context.roomId),eq(teamRoomAgentJobs.agentId,context.fromAgentId),eq(teamRoomAgentJobs.messageId,context.messageId),eq(teamRoomAgentJobs.chainId,context.chainId),eq(teamRoomAgentJobs.requestedByUserId,user.id),eq(teamRoomAgentJobs.status,'running'))).get()
    if (!job) throw new HttpError(403,'定时工具只接受当前执行中的群任务。')
    if (job.runId && !raw.prepare("SELECT 1 FROM runs WHERE id=? AND organization_id=? AND state='running'").get(job.runId,context.organizationId)) throw new HttpError(403,'当前运行已结束。')
    const readOnly=context.readOnly || ['explore','dont_ask'].includes(access.room.permissionMode||'default')
    if (readOnly && !['list','complete'].includes(operation.action)) throw new HttpError(403,'只读执行不能修改定时任务。')
    if (operation.action==='create' && !db.select().from(teamRoomMessages).where(and(eq(teamRoomMessages.id,context.messageId),eq(teamRoomMessages.roomId,context.roomId),eq(teamRoomMessages.organizationId,context.organizationId))).get()) throw new HttpError(404,'来源消息不存在。')
    return applyScheduleOperation({organizationId:context.organizationId,userId:user.id,agentId:context.fromAgentId,roomId:context.roomId,workspaceId:job.workspaceId,sourceMessageId:context.messageId,runKey:job.id,background:/^(schedule|followup):/.test(context.chainId),canComplete:scheduleForChain(context.chainId)?.root_agent_id===context.fromAgentId},operation,callId)
  }
}

/** Mutations share validation, receipts and schedule records across conversations. */
export function applyScheduleOperation(scope: {
  organizationId:string;userId:number;agentId:string;roomId?:string;sessionId?:string;workspaceId?:string|null;
  sourceMessageId?:string;sourceRunId?:string;consentId?:string;executionMode?:string;
  runKey:string;background:boolean;canComplete:boolean;
}, operation:ScheduleAction, callId?:string):Record<string,unknown> {
    const db=getDatabase(),raw=getRawDatabase()
    const own=and(eq(schedules.organizationId,scope.organizationId),scope.roomId ? eq(schedules.roomId,scope.roomId) : isNull(schedules.roomId), scope.sessionId ? eq(schedules.sessionId,scope.sessionId) : undefined,eq(schedules.agentId,scope.agentId),eq(schedules.userId,scope.userId))
    if (operation.action==='list') return {items:db.select().from(schedules).where(own).all().map(scheduleView)}
    if (!callId || callId.length>256) throw new HttpError(422,'定时工具调用标识无效。')
    if (['create','update','resume'].includes(operation.action) && scope.background) throw new HttpError(403,'后台检查及其协作链不能自行创建、延长或恢复周期计划。')
    const digest=createHash('sha256').update(JSON.stringify(Object.entries(operation).sort(([a],[b])=>a.localeCompare(b)))).digest('hex')
    return raw.transaction(()=>{
      const previous=raw.prepare('SELECT digest,result_json FROM schedule_tool_receipts WHERE run_key=? AND call_id=?').get(scope.runKey,callId) as {digest:string;result_json:string}|undefined
      if (previous) { if (previous.digest!==digest) throw new HttpError(409,'同一次工具调用不能更改参数。'); return JSON.parse(previous.result_json) }
      let result:Record<string,unknown>
      const now=new Date()
      if (operation.action==='complete') {
        if (!scope.canComplete) throw new HttpError(409,'当前没有可提交结论的定时检查。')
        raw.prepare('INSERT INTO schedule_check_results VALUES (?,?) ON CONFLICT(job_id) DO UPDATE SET result_json=excluded.result_json').run(scope.runKey,JSON.stringify(operation))
        result={status:'recorded',message:'检查结论已记录，运行成功后按通知策略发布。'}
      } else if (operation.action==='create') {
        const rows=db.select().from(schedules).where(own).all()
        const duplicate=rows.find(row=>!row.cancelledAt && (!row.expiresAt || row.expiresAt>now.toISOString()) && row.name===operation.name!.trim())
        if (duplicate) throw new HttpError(409,`已有同名计划 ${duplicate.id}，请先 list 再修改。`)
        if (rows.filter(row=>row.enabled && (!row.expiresAt || row.expiresAt>now.toISOString())).length>=20) throw new HttpError(409,'当前范围最多开启 20 项周期计划。')
        const timing=scheduleTiming(operation.cron!,operation.timezone!,operation.ends_at??null,now)
        const id=randomUUID()
        db.insert(schedules).values({id,organizationId:scope.organizationId,userId:scope.userId,agentId:scope.agentId,roomId:scope.roomId,workspaceId:scope.workspaceId,sessionId:scope.sessionId,consentId:scope.consentId,executionMode:scope.executionMode,sourceRunId:scope.sourceRunId,
          name:operation.name!.trim(),prompt:operation.instructions!.trim(),description:operation.reason!,cronExpression:operation.cron!,timezone:operation.timezone!,expiresAt:timing.expires,
          notificationMode:operation.notification||'always',enabled:true,nextRunAt:timing.next,sourceMessageId:scope.sourceMessageId,createdByAgentId:scope.agentId}).run()
        result={status:'created',...scheduleView(db.select().from(schedules).where(eq(schedules.id,id)).get()!)}
      } else {
        const existing=db.select().from(schedules).where(and(own,eq(schedules.id,operation.id!))).get()
        if (!existing) throw new HttpError(404,'计划不存在或不属于当前用户、智能体和会话。')
        if (existing.cancelledAt && operation.action!=='cancel') throw new HttpError(409,'计划已取消，请按用户的新要求重新创建。')
        if (operation.action==='resume' && !existing.enabled && db.select().from(schedules).where(own).all().filter(row=>row.enabled && (!row.expiresAt || row.expiresAt>now.toISOString())).length>=20) throw new HttpError(409,'当前范围最多开启 20 项周期计划。')
        const patch:Partial<typeof schedules.$inferInsert>={}
        if (['pause','cancel'].includes(operation.action)) {
          patch.enabled=false;patch.nextRunAt=null
          if (operation.action==='cancel') patch.cancelledAt=existing.cancelledAt||now.toISOString()
        } else {
          if (operation.action==='resume') patch.enabled=true
          if (operation.name!==undefined) patch.name=operation.name.trim()
          if (operation.instructions!==undefined) patch.prompt=operation.instructions.trim()
          if (patch.name==='' || patch.prompt==='') throw new HttpError(422,'名称和执行说明不能为空。')
          if (operation.reason!==undefined) patch.description=operation.reason
          if (operation.cron!==undefined) patch.cronExpression=operation.cron
          if (operation.timezone!==undefined) patch.timezone=operation.timezone
          if (operation.notification!==undefined) patch.notificationMode=operation.notification
          const timing=scheduleTiming(patch.cronExpression??existing.cronExpression,patch.timezone??existing.timezone??'UTC',operation.ends_at===undefined?existing.expiresAt:operation.ends_at,now)
          patch.expiresAt=timing.expires;patch.nextRunAt=(patch.enabled??existing.enabled)?timing.next:null
        }
        db.update(schedules).set(patch).where(eq(schedules.id,existing.id)).run()
        if (patch.enabled===false) withdrawQueuedSchedules(existing.id)
        result={status:operation.action==='cancel'?'cancelled':operation.action==='pause'?'paused':'updated',...scheduleView({...existing,...patch} as Schedule)}
      }
      raw.prepare('INSERT INTO schedule_tool_receipts VALUES (?,?,?,?)').run(scope.runKey,callId,digest,JSON.stringify(result))
      return result
    }).immediate()
}
