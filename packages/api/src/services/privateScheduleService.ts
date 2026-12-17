import { getDatabase, getRawDatabase, HttpError, users, type AuthUserRow } from '@synbeat/core'
import { eq } from 'drizzle-orm'
import { scheduleOperation, SCHEDULE_TOOL_DESCRIPTION } from '@synbeat/types'
import { privateExecutionSession } from './privateExecutionSession.js'
import { applyScheduleOperation } from './scheduleToolService.js'

type Task = {id:string;organization_id:string;user_id:number;agent_id:string;session_id:string;request_id:string;consent_id:string;workspace_ref:string;state:string;created_at:string}
const raw = () => getRawDatabase()
export function privateScheduleCheck(runId:string) {
  return raw().prepare(`SELECT r.id,r.notification_mode,r.prompt_snapshot,t.session_id,t.created_at FROM schedule_runs r
    JOIN schedules s ON s.id=r.schedule_id AND s.organization_id=r.organization_id
    JOIN (SELECT id,organization_id,user_id,agent_id,session_id,request_id,created_at FROM cloud_tool_tasks UNION ALL SELECT id,organization_id,user_id,agent_id,session_id,request_id,created_at FROM private_execution_tasks) t
      ON t.request_id='schedule:'||r.id AND t.organization_id=s.organization_id AND t.user_id=s.user_id AND t.agent_id=s.agent_id
    WHERE t.id=? AND s.room_id IS NULL AND (s.session_id IS NULL OR s.session_id=t.session_id)
      AND (r.runtime_run_id IS NULL OR r.runtime_run_id=t.id)`).get(runId) as {id:string;notification_mode:string;prompt_snapshot:string;session_id:string;created_at:string}|undefined
}
export function privateSchedulePrompt(task:Pick<Task,'id'|'request_id'>) {
  return '\n## Recurring tasks\nUse manage_schedule for recurring tasks explicitly requested in this private conversation. '+SCHEDULE_TOOL_DESCRIPTION+
    '\nCurrent time: '+new Date().toISOString()+'. Confirm the user\'s timezone; do not silently guess an ambiguous time. The host binds plans to this session and its execution authorization. '+
    (/^(schedule:|private-followup:|routine:)/.test(task.request_id) ? 'This is a background check; do not create, update or resume schedules or create/extend one-time follow-ups. ' : '')+
    (privateScheduleCheck(task.id)?.notification_mode==='changes' ? 'This is a changes-only check. Inspect the latest conversation and call manage_schedule(action="complete",summary,notify,message). Remain quiet without actionable changes. A receipt stages the result; publication waits for successful completion.' : '')+'\n'
}
export function privateScheduleTool(taskId:string,callId:string,input:unknown,readOnly=false) {
  const task=(raw().prepare('SELECT * FROM cloud_tool_tasks WHERE id=?').get(taskId)||raw().prepare('SELECT * FROM private_execution_tasks WHERE id=?').get(taskId)) as Task|undefined
  if (!task || task.state!=='running') throw new HttpError(409,'定时工具所属任务已结束。')
  const person=getDatabase().select().from(users).where(eq(users.id,task.user_id)).get()
  if (!person || person.status!=='active') throw new HttpError(403,'计划发起人已不可用。')
  const user={...person,__jwtPayload:{org_id:task.organization_id}} as AuthUserRow
  privateExecutionSession(user,task.agent_id,task.session_id)
  let operation:ReturnType<typeof scheduleOperation>
  try { operation=scheduleOperation(input) } catch(error) { throw new HttpError(422,error instanceof Error?error.message:'定时任务参数无效。') }
  if (readOnly && !['list','complete'].includes(operation.action)) throw new HttpError(403,'只读执行不能修改定时任务。')
  return applyScheduleOperation({organizationId:task.organization_id,userId:task.user_id,agentId:task.agent_id,sessionId:task.session_id,
    workspaceId:task.workspace_ref,consentId:task.consent_id,executionMode:task.id.startsWith('cloud-')?'cloud_loop':'device_loop',sourceRunId:task.id,
    runKey:'private:'+task.id,background:/^(schedule:|private-followup:|routine:)/.test(task.request_id),canComplete:Boolean(privateScheduleCheck(task.id))},operation,callId)
}
/** Reuse the existing private automation projection; raw history remains immutable. */
export function processPrivateScheduleReply(task:Pick<Task,'id'>,text:string) {
  const check=privateScheduleCheck(task.id)
  if (!check || check.notification_mode!=='changes') return text
  const existing=raw().prepare('SELECT result_text FROM private_followup_receipts WHERE run_id=?').get(task.id) as {result_text:string}|undefined
  if (existing) return existing.result_text
  const staged=raw().prepare('SELECT result_json FROM schedule_check_results WHERE job_id=?').get('private:'+task.id) as {result_json:string}|undefined
  const result=staged?JSON.parse(staged.result_json):undefined
  const newer=raw().prepare("SELECT 1 FROM messages m JOIN runs r ON r.id=m.run_id WHERE r.session_id=? AND r.id<>? AND m.role='user' AND m.created_at>? LIMIT 1").get(check.session_id,task.id,check.created_at)
  const body=result?.notify && !newer ? result.message : ''
  raw().prepare('INSERT INTO private_followup_receipts VALUES (?,?)').run(task.id,body)
  raw().prepare('UPDATE schedule_runs SET error=?,result_text=? WHERE id=?').run(!result?'巡检未提交结论，请核对执行记录。':newer?'检查期间收到新消息，已抑制通知，请核对最新进展。':null,result?.summary||'',check.id)
  return body as string
}
export function privateScheduleVisibility(id:string) {
  const receipt=raw().prepare('SELECT result_text FROM private_followup_receipts WHERE run_id=?').get(id) as {result_text:string}|undefined
  if (receipt) return {visible:Number(Boolean(receipt.result_text))}
  return privateScheduleCheck(id)?.notification_mode==='changes' ? {visible:0} : undefined
}

/** Keep quiet terminal checks hidden after the user deletes their schedule history. */
export function preservePrivateScheduleHistory(scheduleId:string) {
  const tasks=raw().prepare(`SELECT t.id FROM (SELECT id,request_id FROM cloud_tool_tasks UNION ALL SELECT id,request_id FROM private_execution_tasks) t
    JOIN schedule_runs r ON t.request_id='schedule:'||r.id WHERE r.schedule_id=?`).all(scheduleId) as {id:string}[]
  const preserve=raw().prepare('INSERT OR IGNORE INTO private_followup_receipts (run_id,result_text) VALUES (?,?)')
  for (const task of tasks) if(privateScheduleCheck(task.id)?.notification_mode==='changes') preserve.run(task.id,'')
}
