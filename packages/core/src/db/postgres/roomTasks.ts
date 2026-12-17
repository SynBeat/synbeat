import {roomScheduleRetries} from './roomScheduleRetry.js'
import type {PrivateTaskEvent,PrivateTaskSnapshot} from '@synbeat/types'
import {PostgresDatabase,type TenantScope} from './client.js'
import {ExecutionStoreError,PostgresExecutionStore,executionFailureMessage} from './executions.js'
import {PostgresApprovalStore} from './approvals.js'
import {roomExecutionAccess} from './roomExecutionSettings.js'

const missing=()=>new ExecutionStoreError(404,'群任务不存在或无权操作。')
const terminal=(state:string)=>['completed','failed','cancelled','interrupted'].includes(state)
export class PostgresRoomTaskStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope})}
  async submit(room:string,agent:string,input:{requestId:string;message:string;consentId:string}) {
    const job=await new PostgresExecutionStore(this.database,this.scope).enqueue({target:{roomId:room,agentId:agent},requestId:input.requestId,prompt:input.message,roomCloud:{consentId:input.consentId}})
    return this.get(room,job.id)
  }
  async retry(room:string,id:string,input:{request_id:string;expected_consent_id:string}) {
    const current=await this.get(room,id)
    const job=await new PostgresExecutionStore(this.database,this.scope).enqueue({target:{roomId:room,agentId:current.agent_id,...(current.work_delegation_id?{delegationId:current.work_delegation_id}:{})},
      requestId:input.request_id,prompt:current.message,roomCloud:{consentId:input.expected_consent_id},retryOf:id})
    return this.get(room,job.id)
  }
  private async read(room:string,id?:string,limit=50) {
    if(id!==undefined&&(typeof id!=='string'||!id||id.length>200||id.includes('\0')))throw missing()
    const result=await this.database.withScope(this.scope,async c=>{
      const {workspace}=await roomExecutionAccess(c,this.scope,room)
      const rows=(await c.query('SELECT public.synbeat_room_tasks($1,$2,$3) AS task',[room,id??null,limit])).rows.map(r=>r.task)
      const agents=(await c.query('SELECT agent_id,display_name FROM public.team_room_agents WHERE room_id=$1',[room])).rows
      const ids=rows.map(row=>row.id as string)
      const sources=(await c.query('SELECT public.synbeat_room_retry_source($1,id) AS source FROM unnest($2::text[]) id',[room,ids])).rows.map(r=>r.source).filter(Boolean)
      const delegations=new Map(sources.map(r=>[r.id,r.work_delegation_id]))
      const retryable=new Set(sources.filter(r=>r.retryable).map(r=>r.id))
      for(const run of await roomScheduleRetries(c,room,this.scope.userId,rows.filter(row=>row.state==='failed').map(row=>row.id)))retryable.add(run.id)
      return {rows,role:workspace.role as string,agents,retryable,delegations}
    })
    const approvals=result.rows.some(r=>r.state==='running')?(await new PostgresApprovalStore(this.database,this.scope).pending({roomId:room},{limit:200})).items:[]
    return result.rows.map(row=>{
      const state=row.state==='cancel_requested'?'cancelling':['leased','retry_wait'].includes(row.state)?'queued':row.state
      const rawSnapshot:PrivateTaskSnapshot=row.snapshot??{phase:row.state==='leased'?'preparing':row.state==='retry_wait'?'retrying':state,output:'',approvals:[],events:[]}
      const snapshot:PrivateTaskSnapshot={...rawSnapshot,approvals:[]}
      // Same projection as private tasks: a delivered steer is a boundary event; an
      // unread or undelivered one stays visible so the requester knows it was not applied.
      // Delivery positions index transcript messages, and bounded snapshots may omit
      // older events, so array indexes differ.
      const events:(PrivateTaskEvent & {position?:number})[]=Array.isArray(rawSnapshot.events)?[...rawSnapshot.events as (PrivateTaskEvent & {position?:number})[]]:[]
      for(const command of (row.commands??[]) as Array<{request_id:string;text:string;state:string;position:number|null}>){
        const delivered=command.state==='delivered'
        const event:PrivateTaskEvent=command.state==='failed'||terminal(state)&&!delivered
          ?{kind:'tool',name:'steer',id:'steer:'+command.request_id,input:'',state:'failed'}
          :{kind:'steering',id:command.request_id,text:command.text,delivery:delivered?'delivered':'pending'}
        const at=delivered?events.findIndex(item=>item.position!==undefined&&item.position>=command.position!):-1
        if(at<0) events.push(event)
        else events.splice(at,0,event)
      }
      snapshot.events=events.map(({position:_position,...event})=>event)
      snapshot.approvals=approvals.filter(a=>a.job_id===row.id&&a.attempt===row.attempt).map(a=>({id:a.id,action_digest:a.action_digest,tool_name:a.tool_name,
        tool_input:JSON.stringify(a.tool_input),summary:a.summary,severity:a.severity,created_at:a.created_at,timeout_ms:a.timeout_ms}))
      if(terminal(state)||state==='cancelling')snapshot.phase=state
      else if(row.state==='retry_wait')snapshot.phase='retrying'
      else if(row.state==='leased')snapshot.phase='preparing'
      else if(snapshot.approvals.length)snapshot.phase='waiting-approval'
      return {id:row.id as string,room_id:room,agent_id:row.agent_id as string,agent_name:String(result.agents.find(a=>a.agent_id===row.agent_id)?.display_name??'智能体'),
        work_delegation_id:result.delegations.get(row.id) as string|undefined,state:state as string,message:row.message as string,created_at:new Date(row.created_at).toISOString(),
        ended_at:row.ended_at?new Date(row.ended_at).toISOString():null,
        started_at:row.started_at?new Date(row.started_at).toISOString():null,schedule_notification:row.schedule_notification as string|null,
        request_message_id:row.request_message_id as string,published_room_message_id:row.published_room_message_id as string|null,
        attempt:row.attempt as number,version:row.version as number,snapshot,error:executionFailureMessage(row.failure_code,row.failure_message),
        superseded:row.failure_code==='mention_superseded',
        requires_review:terminal(state)&&row.requires_review===true,
        can_retry:result.role!=='viewer'&&result.retryable.has(row.id)&&!row.requires_review,
        can_control:result.role!=='viewer'&&([row.user_id,row.agent_owner_user_id].includes(this.scope.userId)||['owner','manager'].includes(result.role))}
    })
  }
  list(room:string){return this.read(room)}
  async get(room:string,id:string){const row=(await this.read(room,id,1))[0];if(!row)throw missing();return row}
  async control(room:string,id:string,action:'cancel'|'review',expected?:{version:number;attempt:number}) {
    await this.database.withScope(this.scope,async c=>{
      // Historical tasks remain controllable after the Agent leaves. Human
      // identity and current workspace membership authorize this operation.
      const row=(await c.query('SELECT public.synbeat_room_tasks($1,$2,1) AS task',[room,id])).rows[0]?.task
      if(!row)throw missing()
      const {workspace}=await roomExecutionAccess(c,this.scope,room,true)
      if(![row.user_id,row.agent_owner_user_id].includes(this.scope.userId)&&!['owner','manager'].includes(workspace.role))throw missing()
      const result=await c.query('SELECT public.synbeat_control_room_task($1,$2,$3,$4,$5) AS done',[room,id,action,expected?.version??null,expected?.attempt??null])
      if(!result.rows[0].done)throw new ExecutionStoreError(409,'任务状态已变化，或执行环境尚未确认关闭。')
    })
    return this.get(room,id)
  }
  async decide(room:string,id:string,approvalId:string,digest:string,decision:'approved'|'rejected') {
    const current=await this.get(room,id)
    if(!current.snapshot.approvals.some(a=>a.id===approvalId&&a.action_digest===digest))throw new ExecutionStoreError(409,'审批已结束或变化，请刷新。')
    await new PostgresApprovalStore(this.database,this.scope).decide(approvalId,decision,undefined,{roomId:room})
    return this.get(room,id)
  }
}
export type RoomExecutionTask=Awaited<ReturnType<PostgresRoomTaskStore['get']>>
