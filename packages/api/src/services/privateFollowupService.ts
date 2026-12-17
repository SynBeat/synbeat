import { privateScheduleCheck, privateScheduleVisibility } from './privateScheduleService.js'
import { followupOperation, FOLLOWUP_TOOL_INSTRUCTIONS } from '@synbeat/types'
import { followupCheckResult, followupToolReceipt, stageFollowupResult } from './followupToolReceipt.js'
import { randomUUID } from 'node:crypto'
import { getDatabase, getRawDatabase, HttpError, users, type AuthUserRow } from '@synbeat/core'
import { eq } from 'drizzle-orm'
import { organizationIdForUser } from '../middleware/auth.js'
import { followupsEnabled, ownedFollowupAgent } from './followupService.js'

type Task = { id: string; organization_id: string; user_id: number; agent_id: string; session_id: string; request_id: string; consent_id: string; message: string; state: string; created_at: string }
export interface PrivateFollowup {
  id: string; organization_id: string; agent_id: string; session_id: string; owner_user_id: number; source_run_id: string
  title: string; instructions: string; due_at: string; expires_at: string; consent_id: string; mode: string
  status: string; run_id: string | null; result: string; visible: number; created_at: string; updated_at: string
}
const raw = () => getRawDatabase()
const active = ['queued','running','cancelling']
const prefix = 'private-followup:'
function taskById(id: string): Task | undefined {
  return (raw().prepare('SELECT * FROM cloud_tool_tasks WHERE id=?').get(id) || raw().prepare('SELECT * FROM private_execution_tasks WHERE id=?').get(id)) as Task | undefined
}
function userFor(row: PrivateFollowup): AuthUserRow {
  const user = getDatabase().select().from(users).where(eq(users.id, row.owner_user_id)).get()
  if (!user || user.status !== 'active') throw new HttpError(403, '授权人不可用。')
  return { ...user, __jwtPayload: { org_id: row.organization_id } } as AuthUserRow
}
function validateSession(user: AuthUserRow, agent: string, sid: string) {
  ownedFollowupAgent(user, agent)
  const row = raw().prepare("SELECT * FROM sessions WHERE id=? AND organization_id=? AND agent_id=? AND user_id=? AND scope='private' AND room_id IS NULL AND closed_at IS NULL").get(sid, organizationIdForUser(user), agent, user.id) as { id: string } | undefined
  if (!row || raw().prepare('SELECT 1 FROM shared_conversation_sessions WHERE session_id=? AND deleted_at IS NOT NULL').get(sid)) throw new HttpError(404, '私人会话不存在或已删除。')
}
function time(value: unknown, expires: string) {
  if (typeof value !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value)) || Date.parse(value) <= Date.now() || Date.parse(value) > Date.parse(expires)) throw new HttpError(422, '请提供未来且不超过有效期的带时区时间。')
  return new Date(value).toISOString()
}
export function privateFollowupPrompt(task: Pick<Task, 'organization_id'|'agent_id'|'session_id'|'request_id'>) {
  if (!followupsEnabled(task.organization_id, task.agent_id)) return '\n主动跟进已关闭，不得创建或延期跟进。'
  return FOLLOWUP_TOOL_INSTRUCTIONS + `Current time: ${new Date().toISOString()}. ` + (task.request_id.startsWith(prefix)
    ? '这是一次后台跟进检查；先核对最新会话，不得创建或延期。用 complete 提交结论；无需通知时 notify=false，需要用户决定时 outcome=attention、notify=true，并提供 message。'
    : '仅安排本会话中用户交办事项；先 list 避免重复，最多 30 天，一次性检查，不自行续期。')
}

export function privateFollowupTool(taskId: string, callId: string, input: unknown) {
  const task = taskById(taskId)
  if (!task || task.state !== 'running') throw new HttpError(409, '跟进工具所属任务已结束。')
  const user = userFor({ organization_id: task.organization_id, owner_user_id: task.user_id } as PrivateFollowup)
  validateSession(user, task.agent_id, task.session_id)
  if (!followupsEnabled(task.organization_id, task.agent_id)) throw new HttpError(403, '智能体已关闭主动跟进。')
  let action: ReturnType<typeof followupOperation>
  try { action = followupOperation(input) }
  catch (error) { throw new HttpError(422, error instanceof Error ? error.message : '无效的跟进操作。') }
  const check = raw().prepare('SELECT * FROM private_followups WHERE run_id=? AND organization_id=? AND agent_id=? AND session_id=?').get(task.id, task.organization_id, task.agent_id, task.session_id) as PrivateFollowup | undefined
  if (action.action === 'list') return { items: new PrivateFollowupService().list(user, task.agent_id, task.session_id).items }
  return followupToolReceipt('private:' + task.id, callId, action, () => {
    if (action.action === 'complete') {
      if (!check || !['queued','checking'].includes(check.status) || Date.parse(check.expires_at) <= Date.now()) throw new HttpError(409, '当前没有有效的到期检查。')
      return stageFollowupResult('private:' + task.id, action)
    }
    if (check || task.request_id.startsWith(prefix) || /^(schedule:|routine:)/.test(task.request_id)) throw new HttpError(403, '到期检查不能自行创建、修改或取消跟进。')
    const request = raw().prepare('SELECT request_json FROM cloud_tool_tasks WHERE id=?').get(task.id) as {request_json:string}|undefined
    if (request && ['explore','dont_ask'].includes(JSON.parse(request.request_json).permission_mode)) throw new HttpError(403, '只读模式不能修改跟进。')
    const now = new Date().toISOString(), expires = new Date(Date.now()+30*86400000).toISOString()
    if (action.action === 'create') {
      const due = time(action.due_at, expires)
      const existing = raw().prepare('SELECT id,status,due_at FROM private_followups WHERE source_run_id=? AND title=?').get(task.id, action.title!.trim()) as {id:string;status:string;due_at:string}|undefined
      if (existing) return { ...existing, existing: true }
      const count = raw().prepare("SELECT COUNT(*) AS n FROM private_followups WHERE organization_id=? AND agent_id=? AND status IN ('pending','queued','checking','attention')").get(task.organization_id,task.agent_id) as {n:number}
      if (count.n >= 20) throw new HttpError(409, '此智能体最多保留 20 项未结束的私人跟进。')
      const id = randomUUID()
      raw().prepare("INSERT INTO private_followups (id,organization_id,agent_id,session_id,owner_user_id,source_run_id,title,instructions,due_at,expires_at,consent_id,mode,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(id,task.organization_id,task.agent_id,task.session_id,task.user_id,task.id,action.title!.trim(),action.instructions!.trim(),due,expires,task.consent_id,task.id.startsWith('cloud-')?'cloud_loop':'device_loop',now,now)
      return {id,status:'pending',due_at:due,message:'已安排跟进，可在工作台查看。'}
    }
    const row = raw().prepare('SELECT * FROM private_followups WHERE id=? AND organization_id=? AND agent_id=? AND session_id=? AND owner_user_id=?').get(action.id!,task.organization_id,task.agent_id,task.session_id,task.user_id) as PrivateFollowup|undefined
    if (!row || row.status !== 'pending') throw new HttpError(409, '跟进不存在或已经开始。')
    if (action.action === 'cancel') raw().prepare("UPDATE private_followups SET status='cancelled',result='已取消',updated_at=? WHERE id=?").run(now,row.id)
    else raw().prepare('UPDATE private_followups SET due_at=?,instructions=?,updated_at=? WHERE id=?').run(time(action.due_at,row.expires_at),action.instructions?.trim() || row.instructions,now,row.id)
    return {id:row.id,status:action.action === 'cancel'?'cancelled':'pending',message:'跟进已更新。'}
  })
}
/** Called only at the trusted completion boundary; receipt makes device reuploads inert. */
export function processPrivateFollowupReply(task: Task, text: string) {
  const receipt = raw().prepare('SELECT result_text FROM private_followup_receipts WHERE run_id=?').get(task.id) as {result_text:string}|undefined
  if (receipt) return receipt.result_text
  return raw().transaction(() => {
    let body = text
    const check = raw().prepare('SELECT * FROM private_followups WHERE organization_id=? AND agent_id=? AND session_id=? AND run_id=?').get(task.organization_id, task.agent_id, task.session_id, task.id) as PrivateFollowup | undefined
    if (check) {
      const result = followupCheckResult('private:' + task.id)
      const valid = Boolean(result)
      body = result?.message || ''
      const newMessage = raw().prepare("SELECT 1 FROM messages m JOIN runs r ON r.id=m.run_id WHERE r.session_id=? AND r.organization_id=? AND r.id<>? AND m.role='user' AND m.created_at>? LIMIT 1").get(task.session_id, task.organization_id, task.id, task.created_at)
      const notify = Boolean(valid && result!.notify && body && !newMessage && followupsEnabled(task.organization_id, task.agent_id) && check.status !== 'cancelled')
      const status = check.status === 'cancelled' ? 'cancelled' : !valid || newMessage ? 'attention' : result!.outcome!
      const summary = newMessage ? '检查期间收到新消息，已暂停通知，请核对最新进展。' : valid ? result!.summary!.slice(0,2000) : '未收到有效检查结论，请核对执行记录。'
      raw().prepare('UPDATE private_followups SET status=?,result=?,visible=?,updated_at=? WHERE id=?').run(status, summary, Number(notify), new Date().toISOString(), check.id)
      body = notify ? body : ''
    } else return text // Ordinary model text never mutates follow-ups.
    raw().prepare('INSERT INTO private_followup_receipts VALUES (?,?)').run(task.id,body)
    return body
  }).immediate()
}
export function privateFollowupTaskFields(id: string) {
  return raw().prepare('SELECT 1 FROM private_followups WHERE run_id=?').get(id) ? { automation: 'followup' as const } : privateScheduleCheck(id)?.notification_mode==='changes' ? {automation:'schedule' as const} : {}
}
export function privateFollowupSnapshot(id: string, snapshot: import('@synbeat/types').PrivateTaskSnapshot) {
  const receipt = raw().prepare('SELECT result_text FROM private_followup_receipts WHERE run_id=?').get(id) as {result_text:string}|undefined
  return receipt ? {...snapshot, final_text: receipt.result_text, output: receipt.result_text} : snapshot
}
export function projectPrivateFollowupHistory<T extends Record<string, any>>(rows:T[]) {
  const runId = (row:T):string => row.run_id || row.runId || ''
  const projections = new Map<string, {check?:{visible:number}; receipt?:{result_text:string}; final:number; assistant:number}>()
  rows.forEach((row,index)=>{
    const id=runId(row)
    let projection=projections.get(id)
    if(!projection){
      projection={check:(raw().prepare('SELECT visible FROM private_followups WHERE run_id=?').get(id) as {visible:number}|undefined)||privateScheduleVisibility(id),receipt:raw().prepare('SELECT result_text FROM private_followup_receipts WHERE run_id=?').get(id) as {result_text:string}|undefined,final:-1,assistant:-1}
      projections.set(id,projection)
    }
    if(row.role==='finalAnswer')projection.final=index
    if(row.role==='assistant')projection.assistant=index
  })
  return rows.flatMap((row,index)=>{
    const {check,receipt,final,assistant}=projections.get(runId(row))!
    if(check && (!check.visible || row.role==='user'))return []
    if(receipt && ['finalAnswer','assistant'].includes(row.role))return index===(final>=0?final:assistant) && receipt.result_text ? [{...row,role:'finalAnswer',content:receipt.result_text}] : []
    return [row]
  })
}
export class PrivateFollowupService {
  list(user:AuthUserRow,agent:string,sid:string) {
    validateSession(user,agent,sid)
    this.reconcile()
    return {enabled:followupsEnabled(organizationIdForUser(user),agent),items:(raw().prepare("SELECT * FROM private_followups WHERE organization_id=? AND agent_id=? AND session_id=? ORDER BY CASE WHEN status IN ('pending','queued','checking','attention') THEN 0 ELSE 1 END,created_at DESC LIMIT 200").all(organizationIdForUser(user),agent,sid) as PrivateFollowup[]).map(row=>({...row,can_manage:true,job_id:row.run_id,source_message_id:row.source_run_id,waiting_reason:JSON.stringify({waiting_reason:row.result})}))}
  }
  async change(user:AuthUserRow,agent:string,sid:string,id:string,input:{action?:string;due_at?:string}) {
    validateSession(user,agent,sid)
    const row=raw().prepare('SELECT * FROM private_followups WHERE id=? AND organization_id=? AND agent_id=? AND session_id=? AND owner_user_id=?').get(id,organizationIdForUser(user),agent,sid,user.id) as PrivateFollowup|undefined
    if(!row)throw new HttpError(404,'跟进不存在。')
    if(input.action==='cancel') {
      if(['completed','cancelled','failed','interrupted','expired'].includes(row.status))return
      if(row.run_id) {
        const task=taskById(row.run_id)
        if(task && active.includes(task.state)) {
          if(row.mode==='cloud_loop'){const {CloudLoopTaskService}=await import('./cloudLoopTaskService.js');await new CloudLoopTaskService().control(user,agent,sid,row.run_id,{type:'cancel',request_id:randomUUID()})}
          else {const {PrivateExecutionControlService}=await import('./privateExecutionControlService.js');new PrivateExecutionControlService().control(user,agent,sid,row.run_id,{type:'cancel',request_id:randomUUID()})}
        }
      }
      raw().prepare("UPDATE private_followups SET status='cancelled',result='已取消',updated_at=? WHERE id=?").run(new Date().toISOString(),id)
    } else {
      if(row.status!=='pending')throw new HttpError(409,'只能调整尚未开始的跟进。')
      raw().prepare('UPDATE private_followups SET due_at=?,updated_at=? WHERE id=?').run(time(input.due_at,row.expires_at),new Date().toISOString(),id)
    }
  }
  reconcile() {
    for(const row of raw().prepare("SELECT * FROM private_followups WHERE status IN ('queued','checking')").all() as PrivateFollowup[]) {
      const task=row.run_id?taskById(row.run_id):undefined
      if(!task)continue
      const status=task.state==='queued'?'queued':task.state==='running'||task.state==='cancelling'?'checking':task.state==='completed'?'attention':task.state
      raw().prepare('UPDATE private_followups SET status=?,updated_at=? WHERE id=?').run(status,new Date().toISOString(),row.id)
    }
  }
  async sweep() {
    this.reconcile()
    const {PrivateExecutionControlService}=await import('./privateExecutionControlService.js')
    const {CloudLoopTaskService}=await import('./cloudLoopTaskService.js')
    // Refresh lease/consent validity even when no client is viewing this conversation.
    for(const row of raw().prepare("SELECT * FROM private_followups WHERE status IN ('queued','checking')").all() as PrivateFollowup[]) {
      try {
        const user=userFor(row), executor=row.mode==='cloud_loop'?new CloudLoopTaskService():new PrivateExecutionControlService()
        executor.view(user,row.agent_id,row.session_id)
        const task=row.run_id?taskById(row.run_id):undefined
        if(task?.state==='queued' && Date.parse(row.expires_at)<=Date.now()) {
          new PrivateExecutionControlService().control(user,row.agent_id,row.session_id,task.id,{type:'cancel',request_id:randomUUID()})
          raw().prepare("UPDATE private_followups SET status='expired',result='等待期间已超过有效期' WHERE id=?").run(row.id)
        }
      }catch(error){raw().prepare("UPDATE private_followups SET status='attention',result=? WHERE id=?").run(error instanceof Error?error.message:'执行授权需要核对',row.id)}
    }
    this.reconcile()
    for(const row of raw().prepare("SELECT * FROM private_followups WHERE status='pending' AND due_at<=? ORDER BY due_at LIMIT 100").all(new Date().toISOString()) as PrivateFollowup[]) {
      try {
        if(!followupsEnabled(row.organization_id,row.agent_id))continue
        if(Date.parse(row.expires_at)<=Date.now()){raw().prepare("UPDATE private_followups SET status='expired' WHERE id=?").run(row.id);continue}
        const user=userFor(row);validateSession(user,row.agent_id,row.session_id)
        const device=new PrivateExecutionControlService(),cloud=new CloudLoopTaskService()
        const view=row.mode==='cloud_loop'?cloud.view(user,row.agent_id,row.session_id):device.view(user,row.agent_id,row.session_id)
        if(!view.binding?.enabled || view.binding.consent_id!==row.consent_id)throw new HttpError(409,'原执行授权已变化，请核对后重新安排跟进。')
        const daily=raw().prepare("SELECT COUNT(*) AS n FROM private_followups WHERE organization_id=? AND agent_id=? AND run_id IS NOT NULL AND updated_at>=?").get(row.organization_id,row.agent_id,new Date().toISOString().slice(0,10)) as {n:number}
        if(daily.n>=20){raw().prepare("UPDATE private_followups SET result='已达到每日 20 次检查上限，等待下一日' WHERE id=?").run(row.id);continue}
        if(!view.binding.online){raw().prepare("UPDATE private_followups SET result='等待设备上线' WHERE id=?").run(row.id);continue}
        if(view.task && (active.includes(view.task.state)||view.task.requires_review)){raw().prepare("UPDATE private_followups SET result='等待会话空闲或核对上次操作' WHERE id=?").run(row.id);continue}
        raw().transaction(()=>{
          if(!raw().prepare("UPDATE private_followups SET status='queued' WHERE id=? AND status='pending'").run(row.id).changes)return
          const message=`到期跟进：${row.title}\n检查条件与约定：${row.instructions}\n先读取本会话最新上下文；如已完成或取消则静默结束。`+privateFollowupPrompt({...row,request_id:prefix+row.id})
          const request={request_id:prefix+row.id,message,expected_consent_id:row.consent_id}
          const task=row.mode==='cloud_loop'?cloud.submit(user,row.agent_id,row.session_id,request):device.submit(user,row.agent_id,row.session_id,request)
          raw().prepare("UPDATE private_followups SET run_id=?,result='',updated_at=? WHERE id=?").run(task.id,new Date().toISOString(),row.id)
        }).immediate()
      }catch(error){raw().prepare("UPDATE private_followups SET status='attention',result=?,updated_at=? WHERE id=? AND status='pending'").run(error instanceof Error?error.message:'检查未能开始',new Date().toISOString(),row.id)}
    }
  }
}
