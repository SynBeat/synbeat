import {createHash,randomUUID} from 'node:crypto'
import type {PoolClient} from 'pg'
import {scheduleOperation,followupOperation,type ScheduleAction,type FollowupAction} from '@synbeat/types'
import {followupPreference} from './followupPreference.js'
import {PostgresDatabase,type TenantScope} from './client.js'
import {ExecutionStoreError,PostgresExecutionStore,type ExecutionAuthorizationRef,type ExecutionTarget} from './executions.js'
import {DeviceStoreError,type DeviceCredential} from './devices.js'
import {isRoutineExecution} from './routineLineage.js'

type Row=Record<string,any>
export type ScheduleTiming=(cron:string,timezone:string,endsAt:string|null,now:Date)=>Date|null
const missing=()=>new ExecutionStoreError(404,'计划不存在或无权操作。')
const conflict=(message='计划已变化，请刷新后重试。')=>new ExecutionStoreError(409,message)
const iso=(d:Date|null|undefined)=>d?.toISOString()??null
const target=(row:Row):ExecutionTarget=>row.session_id?{sessionId:row.session_id}:{roomId:row.room_id,agentId:row.agent_id}
const same=(a:unknown,b:unknown)=>JSON.stringify(Object.entries(a as object).sort())===JSON.stringify(Object.entries(b as object).sort())
const ownTarget=(row:Row,t:ExecutionTarget)=>'sessionId' in t?row.session_id===t.sessionId:row.room_id===t.roomId&&row.agent_id===t.agentId
const followupDue=(value:string,now:Date,expires:Date)=>{
  const due=new Date(value)
  if(!/(Z|[+-]\d\d:\d\d)$/.test(value)||!Number.isFinite(due.getTime())||due<=now||due>expires)throw new ExecutionStoreError(422,'跟进时间须包含时区，且在未来及原有 30 天有效期内。')
  return due
}
export function scheduleRecord(row:Row,userId:number) {
  return {id:row.id,storage_backend:'postgres' as const,name:row.name,description:row.reason,cron_expression:row.cron,timezone:row.timezone,enabled:row.enabled,
    agent_id:row.agent_id,room_id:row.room_id,session_id:row.session_id,prompt:row.instructions,version:row.version,
    expires_at:iso(row.ends_at),cancelled_at:iso(row.cancelled_at),notification_mode:row.notification,
    source_message_id:row.source_message_id,source_run_id:row.source_job_id,created_by_agent:row.source_job_id?(row.agent_name??'智能体'):null,
    last_run_at:iso(row.last_run_at),next_run_at:iso(row.next_run_at),created_at:iso(row.created_at),can_manage:row.user_id===userId,
    blocked_reason:row.blocked_reason,latest_run:row.latest_status?{status:row.latest_status,queued_at:iso(row.latest_queued_at)}:null}
}
/** Timing is a trusted host dependency, never a worker-supplied timestamp. */
export class PostgresScheduleStore {
  private readonly scope:TenantScope
  private readonly jobs:PostgresExecutionStore
  constructor(private readonly database:PostgresDatabase,scope:TenantScope,private readonly timing:ScheduleTiming,private readonly deviceCredential?:DeviceCredential) {
    this.scope=Object.freeze({...scope});this.deviceCredential=deviceCredential?Object.freeze({...deviceCredential}):undefined
    this.jobs=new PostgresExecutionStore(database,this.scope,this.deviceCredential)
  }
  private validate(input:unknown) {
    try{return scheduleOperation(input)}catch{throw new ExecutionStoreError(422,'定时工具参数无效。')}
  }
  async list(filter:{roomId?:string;agentId?:string;sessionId?:string}={}) {
    return this.database.withScope(this.scope,async c=>(await c.query(`SELECT s.*,a.display_name AS agent_name,
      r.item->>'status' AS latest_status,(r.item->>'queued_at')::timestamptz AS latest_queued_at FROM public.execution_schedules s
      LEFT JOIN public.team_room_agents a ON a.room_id=s.room_id AND a.agent_id=s.agent_id
      LEFT JOIN LATERAL (SELECT item FROM public.synbeat_schedule_history(s.id) item LIMIT 1) r ON true
      WHERE s.kind='recurring' AND ($1::text IS NULL AND s.user_id=$4 OR s.room_id=$1) AND ($2::text IS NULL OR (s.agent_id=$2 AND ($1::text IS NOT NULL OR s.room_id IS NULL)))
        AND ($3::text IS NULL OR s.session_id=$3) ORDER BY s.created_at DESC,s.id LIMIT 200`,
    [filter.roomId??null,filter.agentId??null,filter.sessionId??null,this.scope.userId])).rows.map(r=>scheduleRecord(r,this.scope.userId)))
  }
  async get(id:string) {return this.database.withScope(this.scope,async c=>{const r=(await c.query("SELECT * FROM public.execution_schedules WHERE id=$1 AND kind='recurring'",[id])).rows[0];if(!r)throw missing();return scheduleRecord(r,this.scope.userId)})}
  async runs(id:string) {
    await this.get(id)
    return this.database.withScope(this.scope,async c=>(await c.query('SELECT public.synbeat_schedule_history($1) AS item',[id])).rows.map(r=>r.item))
  }
  async create(t:ExecutionTarget,input:ScheduleAction,options:{expectedConsent?:string;expectedAgent?:string;enabled?:boolean}={}) {
    const op=this.validate(input);if(op.action!=='create')throw conflict()
    return this.jobs.withScheduleTarget(t,async(c,a)=>{
      if(!a?.snapshot.environmentConsent||options.expectedConsent&&a.snapshot.environmentConsent!==options.expectedConsent)throw conflict('请先为当前会话启用执行授权。')
      if(options.expectedAgent&&a.agentId!==options.expectedAgent)throw new ExecutionStoreError(422,'智能体与会话不匹配。')
      const row=await this.createIn(c,t,op,{agentId:a.agentId,owner:a.agentOwner,workspace:a.workspaceId,epoch:a.epoch,snapshot:a.snapshot})
      if(options.enabled===false){
        const saved=(await c.query('UPDATE public.execution_schedules SET enabled=false,next_run_at=NULL WHERE id=$1 RETURNING *',[row.id])).rows[0]
        return {status:'created',...scheduleRecord(saved,this.scope.userId)}
      }
      return row
    })
  }
  async change(id:string,input:ScheduleAction,version?:number) {
    const op=this.validate({...input,id});if(!['update','pause','resume','cancel'].includes(op.action))throw conflict()
    const first=await this.database.withScope(this.scope,async c=>(await c.query('SELECT * FROM public.execution_schedules WHERE id=$1 AND user_id=$2',[id,this.scope.userId])).rows[0])
    if(!first||first.kind!=='recurring')throw missing()
    return this.jobs.withScheduleTarget(target(first),async(c,a)=>{
      const row=(await c.query('SELECT * FROM public.execution_schedules WHERE id=$1 AND user_id=$2 FOR UPDATE',[id,this.scope.userId])).rows[0]
      if(!row)throw missing()
      if(version!==undefined&&row.version!==version)throw conflict()
      // Re-enabling or editing cannot silently adopt a replacement owner/model consent.
      if(!['pause','cancel'].includes(op.action)&&(!a||a.epoch!==row.membership_version||!same(a.snapshot,row.authorization_snapshot)))throw conflict('执行授权已变化，请重新创建计划。')
      return this.changeIn(c,row,op)
    })
  }
  async invoke(ref:ExecutionAuthorizationRef,callId:string,input:ScheduleAction) {
    const op=this.validate(input)
    if(typeof callId!=='string'||!callId||Buffer.byteLength(callId)>256)throw new ExecutionStoreError(422,'工具调用标识无效。')
    const hash=createHash('sha256').update(JSON.stringify(Object.entries(op).sort(([a],[b])=>a.localeCompare(b)))).digest('hex')
    return this.jobs.withScheduleAttempt(ref,async(c,context)=>{
      if(context.device&&!this.deviceCredential)throw new DeviceStoreError(403,'设备工具需要当前设备身份。')
      const source=(await c.query('SELECT * FROM public.execution_jobs WHERE id=$1',[context.jobId])).rows[0]
      if(source.state!=='running'||!context.environment)throw conflict('当前运行不能管理计划。')
      const previous=(await c.query('SELECT * FROM public.execution_schedule_calls WHERE job_id=$1 AND attempt=$2 AND call_id=$3',[context.jobId,context.attempt,callId])).rows[0]
      if(previous){if(previous.payload_hash!==hash)throw conflict('同一次工具调用不能更改参数。');return previous.result as Record<string,unknown>}
      if(context.environment.readOnly&&!['list','complete'].includes(op.action))throw conflict('只读执行不能修改计划。')
      const background=(await c.query(`SELECT r.*,s.kind FROM public.execution_schedule_runs r JOIN public.execution_schedules s ON s.id=r.schedule_id WHERE r.job_id=$1 OR r.job_id=(SELECT root_job_id FROM public.room_relay_calls WHERE child_job_id=$1)`,[context.jobId])).rows[0]
      if(['create','update','resume'].includes(op.action)&&(background||await isRoutineExecution(c,source.id)))
        throw conflict('后台检查及其协作链不能自行创建、延长或恢复计划。')
      let result:Record<string,unknown>
      if(op.action==='list'){
        const rows=(await c.query("SELECT * FROM public.execution_schedules WHERE kind='recurring' AND user_id=$1 AND agent_id=$2 AND session_id IS NOT DISTINCT FROM $3 AND room_id IS NOT DISTINCT FROM $4 ORDER BY created_at DESC LIMIT 200",
          [this.scope.userId,source.agent_id,source.session_id,source.room_id])).rows
        return {items:rows.map(r=>scheduleRecord(r,this.scope.userId))}
      } else if(op.action==='complete') {
        if(background?.job_id!==source.id||background.kind!=='recurring')throw conflict('当前不是可提交结论的定时检查主任务。')
        const saved=await c.query(`INSERT INTO public.execution_schedule_checks(organization_id,user_id,job_id,attempt,notify,summary,message)
          VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(job_id,attempt) DO NOTHING RETURNING job_id`,
        [this.scope.organizationId,this.scope.userId,source.id,context.attempt,op.notify,op.summary,op.notify?op.message:null])
        if(!saved.rowCount)throw conflict('本次检查已经提交结论。')
        result={status:'recorded',message:'结论已记录，成功结束后按通知策略发布。'}
      } else if(op.action==='create') {
        const d=(await c.query('SELECT request_message_id FROM public.execution_dispatch WHERE job_id=$1',[source.id])).rows[0]
        if(!d)throw conflict()
        result=await this.createIn(c,target(source),op,{agentId:source.agent_id,owner:source.agent_owner_user_id,workspace:source.workspace_id,
          epoch:source.membership_version,snapshot:source.authorization_snapshot,source:source.id,message:d.request_message_id})
      } else {
        const row=(await c.query('SELECT * FROM public.execution_schedules WHERE id=$1 AND user_id=$2 FOR UPDATE',[op.id,this.scope.userId])).rows[0]
        if(!row||row.kind!=='recurring'||!ownTarget(row,target(source)))throw missing()
        if(!['pause','cancel'].includes(op.action)&&(row.membership_version!==source.membership_version||!same(row.authorization_snapshot,source.authorization_snapshot)))throw conflict('执行授权已变化，请重新创建计划。')
        result=await this.changeIn(c,row,op)
      }
      await c.query('INSERT INTO public.execution_schedule_calls(organization_id,user_id,job_id,attempt,call_id,payload_hash,result) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)',
        [this.scope.organizationId,this.scope.userId,context.jobId,context.attempt,callId,hash,JSON.stringify(result)])
      return result
    })
  }
  private async limits(c:PoolClient,t:ExecutionTarget,name:string,exclude?:string,kind='recurring') {
    const candidates=(await c.query(`SELECT s.* FROM public.execution_schedules s WHERE s.user_id=$1 AND s.cancelled_at IS NULL AND (s.ends_at IS NULL OR s.ends_at>clock_timestamp())
      AND (s.kind='recurring' OR s.enabled OR EXISTS(SELECT 1 FROM public.execution_schedule_runs r JOIN public.execution_jobs j ON j.id=r.job_id
        LEFT JOIN public.execution_schedule_checks k ON k.job_id=j.id AND k.attempt=j.attempt
        WHERE r.schedule_id=s.id AND (j.state IN ('queued','leased','running','retry_wait','cancel_requested') OR j.state='completed' AND k.outcome='attention')))`,[this.scope.userId])).rows
    const rows:Row[]=[],preferences=new Map<string,Awaited<ReturnType<typeof followupPreference>>>()
    for(const row of candidates){
      if(row.kind==='followup'){
        if(!preferences.has(row.agent_id))preferences.set(row.agent_id,await followupPreference(c,row.agent_id,row.agent_owner_user_id,this.scope.userId))
        const p=preferences.get(row.agent_id)
        if(!p?.enabled||p.version!==row.followups_version)continue
      }
      rows.push(row)
    }
    if(rows.some(r=>r.kind===kind&&r.id!==exclude&&ownTarget(r,t)&&r.name===name))throw conflict('已有同名计划，请先查看并修改。')
    const active=rows.filter(r=>(r.enabled||r.kind==='followup')&&r.id!==exclude)
    if(active.length>=200||active.filter(r=>ownTarget(r,t)).length>=20)throw conflict('当前范围的计划数量已达上限。')
  }
  async followupSettings(agentId:string,enabled?:boolean) {
    return this.database.withScope(this.scope,async c=>{
      await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
      const row=(await c.query(`SELECT a.followups_enabled AS enabled FROM public.agents a
        JOIN public.memberships m ON m.organization_id=a.organization_id AND m.user_id=a.user_id JOIN public.users u ON u.id=m.user_id
        WHERE a.id=$1 AND a.user_id=$2 AND m.status='active' AND u.status='active'`,[agentId,this.scope.userId])).rows[0]
      if(!row)throw missing()
      if(enabled===undefined)return {enabled:row.enabled as boolean}
      await c.query(`UPDATE public.agents SET followups_enabled=$2,followups_version=followups_version+CASE WHEN followups_enabled=$2 THEN 0 ELSE 1 END
        WHERE id=$1 AND user_id=$3`,[agentId,enabled,this.scope.userId])
      return {enabled}
    })
  }
  private async followupRows(c:PoolClient,filter:{roomId?:string;agentId?:string;sessionId?:string}) {
    const rows=(await c.query(`SELECT s.*,h.item,source.published_run_id AS private_source_run,clock_timestamp() AS now,
      CASE WHEN w.id IS NOT NULL THEN jsonb_build_object('id',w.id,'title',w.title,'state',w.state) END AS work FROM public.execution_schedules s
      LEFT JOIN public.workflow_runs w ON w.id=s.workflow_id
      LEFT JOIN public.execution_jobs source ON source.id=s.source_job_id
      LEFT JOIN LATERAL (SELECT item FROM public.synbeat_schedule_history(s.id) item LIMIT 1) h ON true
      WHERE s.kind='followup' AND ($1::text IS NULL AND s.user_id=$4 AND s.room_id IS NULL OR s.room_id=$1)
        AND ($2::text IS NULL OR s.agent_id=$2) AND ($3::text IS NULL OR s.session_id=$3)
      ORDER BY s.created_at DESC,s.id LIMIT 200`,[filter.roomId??null,filter.agentId??null,filter.sessionId??null,this.scope.userId])).rows
    const preferences=new Map<string,Awaited<ReturnType<typeof followupPreference>>>()
    const result=[]
    for(const row of rows){
      if(!preferences.has(row.agent_id))preferences.set(row.agent_id,await followupPreference(c,row.agent_id,row.agent_owner_user_id,this.scope.userId))
      const p=preferences.get(row.agent_id),h=row.item
      let status=h?.status==='running'?'checking':h?.status==='completed'?(h.outcome??'completed'):h?.status==='interrupted'?'failed':h?.status??'pending'
      if(row.cancelled_at)status='cancelled'
      else if(['pending','queued'].includes(status)){
        if(row.ends_at<=row.now)status='expired'
        else if(!p?.enabled||p.version!==row.followups_version)status='cancelled'
      }
      if(row.blocked_reason==='schedule_expired')status='expired'
      if(row.blocked_reason==='followups_disabled')status='cancelled'
      result.push({id:row.id,storage_backend:'postgres' as const,agent_id:row.agent_id,room_id:row.room_id,session_id:row.session_id,title:row.name,instructions:row.instructions,
        due_at:iso(row.due_at),expires_at:iso(row.ends_at),status,result:h?.result_text||row.blocked_reason||h?.error||'',
        source_message_id:row.source_message_id??row.private_source_run??null,source_run_id:row.source_job_id,job_id:h?.job_id??null,work:row.work??null,
        can_manage:row.user_id===this.scope.userId,waiting_reason:row.blocked_reason,version:row.version})
    }
    return result
  }
  async followups(filter:{roomId?:string;agentId?:string;sessionId?:string}) {
    return this.database.withScope(this.scope,async c=>({items:await this.followupRows(c,filter)}))
  }
  async changeFollowup(id:string,input:FollowupAction,filter:{roomId?:string;agentId?:string;sessionId?:string},version?:number) {
    let op:FollowupAction
    try{op=followupOperation({...input,id})}catch{throw new ExecutionStoreError(422,'跟进参数无效。')}
    if(!['update','cancel'].includes(op.action))throw conflict()
    const first=await this.database.withScope(this.scope,async c=>(await c.query("SELECT * FROM public.execution_schedules WHERE id=$1 AND user_id=$2 AND kind='followup'",[id,this.scope.userId])).rows[0])
    if(!first||filter.roomId!==undefined&&first.room_id!==filter.roomId||filter.agentId!==undefined&&first.agent_id!==filter.agentId||filter.sessionId!==undefined&&first.session_id!==filter.sessionId)throw missing()
    return this.jobs.withScheduleTarget(target(first),async(c,a)=>{
      const row=(await c.query('SELECT * FROM public.execution_schedules WHERE id=$1 FOR UPDATE',[id])).rows[0]
      if(!row||row.version!==(version??first.version))throw conflict()
      if(op.action==='update'&&(!a||a.epoch!==row.membership_version||!same(a.snapshot,row.authorization_snapshot)))throw conflict('执行授权已变化。')
      return this.changeFollowupIn(c,row,op)
    })
  }
  private async changeFollowupIn(c:PoolClient,row:Row,op:FollowupAction) {
    const runs=(await c.query('SELECT j.state FROM public.execution_schedule_runs r LEFT JOIN public.execution_jobs j ON j.id=r.job_id WHERE r.schedule_id=$1',[row.id])).rows
    if(op.action==='cancel'){
      if(runs.some(r=>['running','cancel_requested'].includes(r.state)))throw conflict('跟进正在执行，请先停止任务。')
      await this.jobs.withdrawScheduled(c,row.id)
      await c.query("UPDATE public.execution_schedules SET enabled=false,next_run_at=NULL,cancelled_at=coalesce(cancelled_at,clock_timestamp()),version=version+1,updated_at=clock_timestamp() WHERE id=$1",[row.id])
      return {id:row.id,status:'cancelled'}
    }
    if(!row.enabled||row.cancelled_at||runs.length)throw conflict('只能调整尚未排队的跟进。')
    const p=await followupPreference(c,row.agent_id,row.agent_owner_user_id,this.scope.userId)
    if(!p?.enabled||p.version!==row.followups_version)throw conflict('主动跟进设置已变化，请重新安排。')
    const now=(await c.query('SELECT clock_timestamp() AS now')).rows[0].now as Date
    const due=followupDue(op.due_at!,now,row.ends_at),instructions=op.instructions?.trim()??row.instructions
    if(!instructions)throw new ExecutionStoreError(422,'检查条件不能为空。')
    await c.query('UPDATE public.execution_schedules SET due_at=$2,next_run_at=$2,instructions=$3,blocked_reason=NULL,version=version+1,updated_at=clock_timestamp() WHERE id=$1',[row.id,due,instructions])
    return {id:row.id,status:'pending',due_at:iso(due)}
  }
  async invokeFollowup(ref:ExecutionAuthorizationRef,callId:string,input:FollowupAction) {
    let op:FollowupAction
    try{op=followupOperation(input)}catch{throw new ExecutionStoreError(422,'跟进工具参数无效。')}
    if(typeof callId!=='string'||!callId||Buffer.byteLength(callId)>256)throw new ExecutionStoreError(422,'工具调用标识无效。')
    const hash=createHash('sha256').update('followup:'+JSON.stringify(Object.entries(op).sort(([a],[b])=>a.localeCompare(b)))).digest('hex')
    return this.jobs.withScheduleAttempt(ref,async(c,context)=>{
      if(context.device&&!this.deviceCredential)throw new DeviceStoreError(403,'设备工具需要当前设备身份。')
      const source=(await c.query('SELECT * FROM public.execution_jobs WHERE id=$1',[context.jobId])).rows[0]
      if(source.state!=='running'||!context.environment)throw conflict('当前运行不能管理跟进。')
      const previous=(await c.query('SELECT * FROM public.execution_schedule_calls WHERE job_id=$1 AND attempt=$2 AND call_id=$3',[source.id,context.attempt,callId])).rows[0]
      if(previous){if(previous.payload_hash!==hash)throw conflict('同一次工具调用不能更改参数。');return previous.result as Record<string,unknown>}
      const background=(await c.query(`SELECT r.job_id,s.* FROM public.execution_schedule_runs r JOIN public.execution_schedules s ON s.id=r.schedule_id
        WHERE r.job_id=$1 OR r.job_id=(SELECT root_job_id FROM public.room_relay_calls WHERE child_job_id=$1)`,[source.id])).rows[0]
      let result:Record<string,unknown>
      if(op.action==='list')return {items:await this.followupRows(c,{agentId:source.agent_id,sessionId:source.session_id??undefined,roomId:source.room_id??undefined})}
      if(op.action==='complete'){
        const now=(await c.query('SELECT clock_timestamp() AS now')).rows[0].now as Date
        if(background?.kind!=='followup'||background.job_id!==source.id||background.ends_at<=now)throw conflict('当前不是有效的跟进检查主任务。')
        const saved=await c.query(`INSERT INTO public.execution_schedule_checks(organization_id,user_id,job_id,attempt,notify,summary,message,outcome)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(job_id,attempt) DO NOTHING RETURNING job_id`,
        [this.scope.organizationId,this.scope.userId,source.id,context.attempt,op.notify,op.summary,op.notify?op.message:null,op.outcome])
        if(!saved.rowCount)throw conflict('本次检查已经提交结论。')
        result={status:'recorded',message:'结论已记录，成功结束后按通知策略发布。'}
      } else {
        if(context.environment.readOnly)throw conflict('只读执行不能修改跟进。')
        if(background||await isRoutineExecution(c,source.id))throw conflict('后台检查及其协作链不能自行创建、修改或取消跟进。')
        const p=await followupPreference(c,source.agent_id,source.agent_owner_user_id,this.scope.userId)
        if(!p?.enabled)throw conflict('智能体已关闭主动跟进。')
        if(op.action==='create'){
          const existing=(await c.query("SELECT id,due_at FROM public.execution_schedules WHERE kind='followup' AND source_job_id=$1 AND name=$2 ORDER BY created_at LIMIT 1",[source.id,op.title!.trim()])).rows[0]
          if(existing)result={id:existing.id,due_at:iso(existing.due_at),existing:true}
          else {
            const d=(await c.query('SELECT request_message_id FROM public.execution_dispatch WHERE job_id=$1',[source.id])).rows[0]
            if(!d)throw conflict()
            result=await this.createIn(c,target(source),{action:'create',name:op.title,instructions:op.instructions,reason:'用户交办事项的一次性跟进',cron:'@once',timezone:'UTC',notification:'changes'},
              {agentId:source.agent_id,owner:source.agent_owner_user_id,workspace:source.workspace_id,epoch:source.membership_version,snapshot:source.authorization_snapshot,source:source.id,message:d.request_message_id},
              {due:op.due_at!,version:p.version})
          }
        } else {
          const row=(await c.query("SELECT * FROM public.execution_schedules WHERE id=$1 AND user_id=$2 AND kind='followup' FOR UPDATE",[op.id,this.scope.userId])).rows[0]
          if(!row||!ownTarget(row,target(source)))throw missing()
          if(op.action==='update'&&(row.membership_version!==source.membership_version||!same(row.authorization_snapshot,source.authorization_snapshot)))throw conflict('执行授权已变化。')
          result=await this.changeFollowupIn(c,row,op)
        }
      }
      await c.query('INSERT INTO public.execution_schedule_calls(organization_id,user_id,job_id,attempt,call_id,payload_hash,result) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)',
        [this.scope.organizationId,this.scope.userId,source.id,context.attempt,callId,hash,JSON.stringify(result)])
      return result
    })
  }
  private async createIn(c:PoolClient,t:ExecutionTarget,op:ScheduleAction,a:{agentId:string;owner:number;workspace:string;epoch:number;snapshot:Row;source?:string;message?:string},followup?:{due:string;version:number}) {
    const now=(await c.query('SELECT clock_timestamp() AS now')).rows[0].now as Date
    const expires=followup?new Date(now.getTime()+30*86400000):null
    const next=followup?followupDue(followup.due,now,expires!):this.timing(op.cron!,op.timezone!,op.ends_at??null,now)
    if(!next)throw new ExecutionStoreError(422,'截止时间前没有可执行的计划。')
    await this.limits(c,t,op.name!.trim(),undefined,followup?'followup':'recurring')
    const id=randomUUID();let message=a.message??null
    if('roomId' in t&&!message){
      message=randomUUID()
      const sequence=(await c.query('UPDATE public.team_rooms SET last_sequence=last_sequence+1 WHERE id=$1 RETURNING last_sequence',[t.roomId])).rows[0].last_sequence
      await c.query(`INSERT INTO public.team_room_messages(id,organization_id,room_id,sequence,sender_user_id,request_id,payload_hash,body)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[message,this.scope.organizationId,t.roomId,sequence,this.scope.userId,'schedule:'+id,createHash('sha256').update(id).digest('hex'),'已创建定时计划：'+op.name!.trim()])
    }
    const workflow=followup&&a.source?(await c.query(`SELECT w.id FROM public.workflow_nodes n JOIN public.workflow_runs w ON w.id=n.workflow_id
      WHERE w.state IN ('running','paused') AND (n.job_id=$1 OR n.job_id=(SELECT root_job_id FROM public.room_relay_calls WHERE child_job_id=$1))`,[a.source])).rows[0]?.id:null
    const row=(await c.query(`INSERT INTO public.execution_schedules(id,organization_id,user_id,agent_id,agent_owner_user_id,workspace_id,session_id,room_id,
      source_message_id,source_job_id,membership_version,authorization_snapshot,consent_id,name,instructions,reason,cron,timezone,ends_at,notification,next_run_at,kind,due_at,followups_version,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25) RETURNING *`,
    [id,this.scope.organizationId,this.scope.userId,a.agentId,a.owner,a.workspace,'sessionId' in t?t.sessionId:null,'roomId' in t?t.roomId:null,message,a.source??null,
      a.epoch,JSON.stringify(a.snapshot),a.snapshot.environmentConsent,op.name!.trim(),op.instructions!.trim(),op.reason!,op.cron!,op.timezone!,expires??op.ends_at??null,op.notification??'always',next,
      followup?'followup':'recurring',followup?next:null,followup?.version??null,now])).rows[0]
    if(workflow)await c.query('UPDATE public.execution_schedules SET workflow_id=$2 WHERE id=$1',[id,workflow])
    return followup?{id:row.id,status:'pending',due_at:iso(row.due_at)}:{status:'created',...scheduleRecord(row,this.scope.userId)}
  }
  private async changeIn(c:PoolClient,row:Row,op:ScheduleAction) {
    if(row.cancelled_at&&op.action!=='cancel')throw conflict('计划已经取消。')
    const now=(await c.query('SELECT clock_timestamp() AS now')).rows[0].now as Date
    const stopped=['pause','cancel'].includes(op.action),enabled=!stopped&&(op.action==='resume'||row.enabled)
    const updated={...row,name:op.name?.trim()??row.name,instructions:op.instructions?.trim()??row.instructions,reason:op.reason??row.reason,
      cron:op.cron??row.cron,timezone:op.timezone??row.timezone,ends_at:op.ends_at===undefined?iso(row.ends_at):op.ends_at,notification:op.notification??row.notification}
    if(!updated.name||!updated.instructions)throw new ExecutionStoreError(422,'名称和执行说明不能为空。')
    const next=stopped?null:this.timing(updated.cron,updated.timezone,updated.ends_at,now)
    if(!stopped&&!next)throw new ExecutionStoreError(422,'截止时间前没有可执行的计划。')
    if(!stopped)await this.limits(c,target(row),updated.name,row.id)
    const saved=(await c.query(`UPDATE public.execution_schedules SET name=$2,instructions=$3,reason=$4,cron=$5,timezone=$6,ends_at=$7,notification=$8,
      enabled=$9,next_run_at=$10,cancelled_at=$11,version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,
    [row.id,updated.name,updated.instructions,updated.reason,updated.cron,updated.timezone,updated.ends_at,updated.notification,enabled,enabled?next:null,
      op.action==='cancel'?row.cancelled_at??now:row.cancelled_at])).rows[0]
    if(stopped)await this.jobs.withdrawScheduled(c,row.id)
    return {status:op.action==='cancel'?'cancelled':op.action==='pause'?'paused':'updated',...scheduleRecord(saved,this.scope.userId)}
  }
  /** At most one coalesced occurrence per due plan. Enqueue, receipt and cursor
   * advance commit together; a crash cannot lose or duplicate an admitted job. */
  async fireDue(limit=8,cloudAvailable=true) {
    if(!Number.isInteger(limit)||limit<1||limit>32)throw new Error('Invalid schedule batch')
    const rows=await this.database.withScope(this.scope,async c=>(await c.query(`SELECT * FROM public.execution_schedules WHERE user_id=$1 AND enabled
      AND next_run_at<=clock_timestamp() AND ($3::boolean OR authorization_snapshot ? 'deviceNodeId') ORDER BY next_run_at,id LIMIT $2`,[this.scope.userId,limit,cloudAvailable])).rows)
    let fired=0
    for(const first of rows)await this.jobs.withScheduleTarget(target(first),async(c,a)=>{
      const row=(await c.query('SELECT * FROM public.execution_schedules WHERE id=$1 AND enabled AND next_run_at<=clock_timestamp() FOR UPDATE',[first.id])).rows[0]
      if(!row)return
      const now=(await c.query('SELECT clock_timestamp() AS now')).rows[0].now as Date
      let reason:string|null=null,status='queued',jobId:string|null=null
      if(!a||a.epoch!==row.membership_version||!same(a.snapshot,row.authorization_snapshot))reason='authorization_changed'
      else if(row.ends_at&&row.ends_at<=now)reason='schedule_expired'
      if(row.kind==='followup'){
        const preference=await followupPreference(c,row.agent_id,row.agent_owner_user_id,this.scope.userId)
        if(!preference?.enabled||preference.version!==row.followups_version)reason='followups_disabled'
        if(!reason){
          const usage=(await c.query(`SELECT count(*)::int AS count FROM public.execution_schedule_runs r JOIN public.execution_schedules s ON s.id=r.schedule_id
            WHERE s.kind='followup' AND r.job_id IS NOT NULL AND r.queued_at>=(date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
              AND ($1::text IS NOT NULL AND s.room_id=$1 OR $1::text IS NULL AND s.room_id IS NULL AND s.agent_id=$2 AND s.user_id=$3)`,[row.room_id,row.agent_id,this.scope.userId])).rows[0]
          if(usage.count>=20){
            await c.query(`UPDATE public.execution_schedules SET next_run_at=least(ends_at,(date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC')+interval '1 day') AT TIME ZONE 'UTC'),
              blocked_reason='followup_daily_limit',updated_at=clock_timestamp() WHERE id=$1`,[row.id])
            return
          }
        }
      }
      const next=reason||row.kind==='followup'?null:this.timing(row.cron,row.timezone,iso(row.ends_at),now)
      if(reason)status='blocked'
      else {
        await c.query('SAVEPOINT schedule_admission')
        try {
          const job=await this.jobs.enqueueScheduled(c,{target:target(row),requestId:'schedule:'+row.id+':'+row.next_run_at.toISOString(),prompt:row.instructions,
            ...(row.session_id?row.authorization_snapshot.deviceNodeId?{privateDevice:{agentId:row.agent_id,consentId:row.consent_id,
              mode:'cloud_loop'}}: // device_loop is retired; legacy rows dispatch with Hub-hosted tools.
              {privateCloud:{agentId:row.agent_id,consentId:row.consent_id}}:{roomCloud:{consentId:row.consent_id}})},row.source_message_id??undefined)
          jobId=job.id;fired++
        } catch(error) {
          await c.query('ROLLBACK TO SAVEPOINT schedule_admission')
          if(!(error instanceof ExecutionStoreError))throw error
          status='skipped';reason='execution_unavailable'
        }
        await c.query('RELEASE SAVEPOINT schedule_admission')
      }
      if(row.kind==='followup'&&status==='skipped'){
        // Keep the one-shot intention pending while its conversation is busy.
        await c.query("UPDATE public.execution_schedules SET next_run_at=clock_timestamp()+interval '1 minute',blocked_reason=$2,updated_at=clock_timestamp() WHERE id=$1",[row.id,reason])
        return
      }
      await c.query(`INSERT INTO public.execution_schedule_runs(id,organization_id,user_id,schedule_id,scheduled_at,job_id,status,reason,notification)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[randomUUID(),this.scope.organizationId,this.scope.userId,row.id,row.next_run_at,jobId,status,reason,row.notification])
      await c.query(`UPDATE public.execution_schedules SET enabled=$2,next_run_at=$3,last_run_at=$4,blocked_reason=$5,version=version+1,updated_at=clock_timestamp() WHERE id=$1`,
        [row.id,!!next,next,now,status==='blocked'?reason:null])
    })
    return fired
  }
}
