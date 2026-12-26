import type {PrivateTask,PrivateTaskEvent,PrivateTaskSnapshot} from '@synbeat/types'
import {PostgresDatabase,type TenantScope} from './client.js'
import {ExecutionStoreError,PostgresExecutionStore,executionFailureMessage,type ExecutionLease,type ModelRequestActivity} from './executions.js'
import {PostgresApprovalStore} from './approvals.js'
import {executionSnapshot} from './executionSnapshot.js'
import type {CompletedTurnInput} from './conversations.js'
import type {DeviceCredential} from './devices.js'

const missing=()=>new ExecutionStoreError(404,'私聊任务不存在或无权访问。')
const validId=(v:string)=>{if(typeof v!=='string'||!v.trim()||v.length>200||v.includes('\0'))throw new ExecutionStoreError(422,'任务参数无效。')}
export class PostgresPrivateTaskStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope) {this.scope=Object.freeze({...scope})}
  async submit(agent:string,session:string,input:{requestId:string;message:string;consentId:string;executionTarget?:'cloud_sandbox'|'device';deviceMode?:'device_loop'|'cloud_loop';purpose?:'compact';retryOf?:string},
    afterCommit?:(id:string,state:string)=>Promise<void>) {
    validId(agent);validId(session)
    const job=await new PostgresExecutionStore(this.database,this.scope).enqueue({target:{sessionId:session},requestId:input.requestId,prompt:input.message,
      purpose:input.purpose,retryOf:input.retryOf,
      ...(input.executionTarget==='device'?{privateDevice:{agentId:agent,consentId:input.consentId,mode:input.deviceMode}}:{privateCloud:{agentId:agent,consentId:input.consentId}})})
    // No database connection or transaction is held during dispatch.
    await afterCommit?.(job.id,job.state)
    return (await this.get(agent,session,job.id)).task
  }
  async writeProgress(lease:ExecutionLease,revision:number,messages:CompletedTurnInput['messages'],phase:'preparing'|'running',deviceCredential?:DeviceCredential,
    modelRequests?:ModelRequestActivity) {
    if(!Number.isSafeInteger(revision)||revision<1||revision>2147483646) throw new ExecutionStoreError(422,'任务进度版本无效。')
    const snapshot=JSON.stringify(executionSnapshot(messages,phase,false,undefined,{modelRequests}))
    return new PostgresExecutionStore(this.database,this.scope,deviceCredential).withAuthorizedAttempt(lease,async(c,context)=> {
      if(!(await c.query('SELECT 1 FROM public.execution_dispatch WHERE job_id=$1',[context.jobId])).rowCount) throw missing()
      const saved=await c.query(`INSERT INTO public.execution_progress(organization_id,user_id,job_id,attempt,revision,snapshot)
        VALUES ($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT(job_id,attempt) DO UPDATE SET revision=EXCLUDED.revision,snapshot=EXCLUDED.snapshot,updated_at=clock_timestamp()
        WHERE execution_progress.revision<EXCLUDED.revision OR (execution_progress.revision=EXCLUDED.revision AND execution_progress.snapshot=EXCLUDED.snapshot) RETURNING revision`,
      [this.scope.organizationId,this.scope.userId,context.jobId,context.attempt,revision,snapshot])
      if(saved.rowCount!==1) throw new ExecutionStoreError(409,'任务进度已变化。')
    })
  }
  async get(agent:string,session:string,id:string) {validId(id);const row=await this.read(agent,session,id);if(!row)throw missing();return row}
  async latest(agent:string,session:string):Promise<PrivateTask|null> {return (await this.read(agent,session))?.task??null}
  private async requireSession(c:Parameters<Parameters<PostgresDatabase['withScope']>[1]>[0],agent:string,session:string){
    if(!(await c.query('SELECT 1 FROM public.sessions WHERE id=$1 AND agent_id=$2',[session,agent])).rowCount)throw missing()
  }
  async runs(agent:string,session:string){
    return this.database.withScope(this.scope,async c=>{
      await this.requireSession(c,agent,session)
      const items=(await c.query(`SELECT * FROM (
        SELECT j.id AS run_id,j.id AS task_id,j.state,j.attempt,j.failure_code,j.dead_letter_reason,
          coalesce(j.dead_letter_reason,j.failure_message) AS failure_message,
          j.retry_of AS parent_run_id,j.policy_deadline_at AS timeout_at,j.created_at AS started_at,j.ended_at
        FROM public.execution_jobs j JOIN public.execution_dispatch d ON d.job_id=j.id
        WHERE j.session_id=$1 AND j.agent_id=$2 AND j.purpose='conversation'
        UNION ALL SELECT r.id,NULL,r.state,1,r.failure_code,NULL,r.failure_message,NULL,NULL,r.started_at,r.ended_at FROM public.runs r
        WHERE r.session_id=$1 AND r.execution_job_id IS NULL
      ) r ORDER BY started_at DESC,run_id DESC LIMIT 200`,[session,agent])).rows
      return {items:items.map(({dead_letter_reason,...row})=>({...row,state:dead_letter_reason?'dead_letter':row.state}))}
    })
  }
  async subagents(agent:string,session:string,runId?:string){
    return this.database.withScope(this.scope,async c=>{
      await this.requireSession(c,agent,session)
      const rows=await c.query(`SELECT j.id AS run_id,j.state,j.ended_at,x.item FROM public.execution_jobs j
        CROSS JOIN LATERAL jsonb_array_elements(j.subagent_activity) x(item)
        WHERE j.session_id=$1 AND j.agent_id=$2 AND ($3::text IS NULL OR $3=j.id OR $3=j.published_run_id)
        ORDER BY j.created_at DESC,x.item->>'started_at' LIMIT 512`,[session,agent,runId||null])
      return {items:rows.rows.map(({item,run_id,state,ended_at})=>{
        const stopped=ended_at&&!['completed','cancelled','failed'].includes(item.status)
        return {...item,run_id,id:run_id+':'+item.subagent_id,control_supported:false,
          ...(stopped?{status:state==='failed'?'failed':'cancelled',ended_at}:{})}
      })}
    })
  }
  async original(agent:string,session:string,id:string){
    validId(id)
    return this.database.withScope(this.scope,async c=>{
      await this.requireSession(c,agent,session)
      const row=(await c.query(`SELECT j.id,j.state,j.prompt,j.dead_letter_reason FROM public.execution_jobs j
        JOIN public.execution_dispatch d ON d.job_id=j.id WHERE j.session_id=$1 AND j.agent_id=$2 AND j.purpose='conversation'
          AND (j.id=$3 OR j.published_run_id=$3)`,[session,agent,id])).rows[0]
      if(row)return row as {id:string;state:string;prompt:string;dead_letter_reason:string|null}
      const turn=(await c.query(`SELECT r.id,r.state,coalesce((SELECT content FROM public.messages WHERE run_id=r.id AND role='user'
          ORDER BY sequence LIMIT 1),'') AS prompt,NULL::text AS dead_letter_reason
        FROM public.runs r WHERE r.id=$1 AND r.session_id=$2 AND r.execution_job_id IS NULL`,[id,session])).rows[0]
      if(!turn)throw missing()
      return turn as {id:string;state:string;prompt:string;dead_letter_reason:string|null}
    })
  }
  async markDeadLetter(agent:string,session:string,id:string,reason:string){
    return this.database.withScope(this.scope,async c=>{
      await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
      const job=(await c.query(`SELECT id,state,dead_letter_reason FROM public.execution_jobs
        WHERE (id=$1 OR published_run_id=$1) AND session_id=$2 AND agent_id=$3 AND purpose='conversation' FOR UPDATE`,[id,session,agent])).rows[0]
      if(!job)throw missing()
      if(job.state!=='failed')throw new ExecutionStoreError(409,'只有失败的任务可以标记为死信。')
      if(!job.dead_letter_reason)await c.query('UPDATE public.execution_jobs SET dead_letter_reason=$2,version=version+1 WHERE id=$1',[job.id,reason])
      return {run_id:job.id,state:'dead_letter',reason:job.dead_letter_reason??reason}
    })
  }
  async steer(agent:string,session:string,id:string,requestId:string,message:string){
    validId(requestId)
    if(!message.trim()||message.includes('\0')||Buffer.byteLength(message)>8192)throw new ExecutionStoreError(422,'追加指令必须为 1–8192 字节。')
    await this.database.withScope(this.scope,async c=>{
      await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
      const row=(await c.query(`SELECT j.id,j.attempt,j.state,j.purpose,j.authorization_snapshot,d.kind,
          j.lease_expires_at>clock_timestamp() AS live FROM public.execution_jobs j
        JOIN public.execution_dispatch d ON d.job_id=j.id WHERE j.id=$1 AND j.session_id=$2 AND j.agent_id=$3 FOR UPDATE OF j`,[id,session,agent])).rows[0]
      if(!row)throw missing()
      const prior=(await c.query('SELECT message FROM public.execution_steering WHERE job_id=$1 AND request_id=$2',[id,requestId])).rows[0]
      if(prior){
        if(prior.message!==message)throw new ExecutionStoreError(409,'追加指令请求已使用。')
        return
      }
      if(row.purpose!=='conversation'||row.state!=='running'||!row.live)
        throw new ExecutionStoreError(409,'当前任务不支持运行中追加指令。')
      const next=(await c.query('SELECT count(*)::int+1 AS ordinal FROM public.execution_steering WHERE job_id=$1',[id])).rows[0].ordinal
      if(next>32)throw new ExecutionStoreError(409,'此轮追加指令已达上限。')
      await c.query(`INSERT INTO public.execution_steering(organization_id,user_id,job_id,attempt,request_id,ordinal,message)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,[this.scope.organizationId,this.scope.userId,id,row.attempt,requestId,next,message])
      await c.query('UPDATE public.execution_jobs SET version=version+1 WHERE id=$1',[id])
    })
    return (await this.get(agent,session,id)).task
  }
  async compaction(agent:string,session:string,id:string){
    validId(id)
    const row=await this.database.withScope(this.scope,async c=>{
      await this.requireSession(c,agent,session)
      return (await c.query(`SELECT state,compaction_summary AS summary,failure_code,failure_message FROM public.execution_jobs
        WHERE id=$1 AND session_id=$2 AND agent_id=$3 AND purpose='compact'`,[id,session,agent])).rows[0]
    })
    if(!row)throw missing()
    return {status:row.state as string,summary:row.summary as string|null,error:executionFailureMessage(row.failure_code,row.failure_message)}
  }
  /** Every task of the member that has not ended, with the approvals waiting in each. */
  async activity(){
    const rows=await this.database.withScope(this.scope,async c=>(await c.query<{id:string;agent_id:string;session_id:string;attempt:number;waiting:boolean}>(`SELECT j.id,j.agent_id,j.session_id,j.attempt,
      EXISTS(SELECT 1 FROM public.execution_approvals p WHERE p.job_id=j.id AND p.attempt=j.attempt AND p.status='pending' AND p.expires_at>clock_timestamp()) AS waiting
      FROM public.execution_jobs j JOIN public.execution_dispatch d ON d.job_id=j.id JOIN public.sessions s ON s.id=j.session_id
      WHERE j.organization_id=$1 AND j.user_id=$2 AND j.room_id IS NULL AND s.scope='private'
        AND j.state IN ('queued','leased','retry_wait','running','cancel_requested')
        AND NOT EXISTS(SELECT 1 FROM public.execution_schedule_runs sr WHERE sr.job_id=j.id AND sr.notification='changes' AND j.published_run_id IS NULL)
      ORDER BY j.created_at,j.id LIMIT 200`,[this.scope.organizationId,this.scope.userId])).rows)
    const items=[],approvals=new PostgresApprovalStore(this.database,this.scope)
    for(const row of rows){
      // The query above only says whether an approval is waiting, from rows this transaction may
      // already read. What is shown still comes from pending(), which locks the attempt and
      // authorizes it again. A task with nothing waiting opens no such transaction.
      const pending=row.waiting?await approvals.pending({agentId:row.agent_id,sessionId:row.session_id},{limit:32}):{items:[]}
      items.push({id:row.id,agent_id:row.agent_id,session_id:row.session_id,approvals:pending.items
        .filter(a=>a.job_id===row.id&&a.attempt===row.attempt).map(a=>({id:a.id,summary:a.summary}))})
    }
    return {items}
  }
  private async read(agent:string,session:string,id?:string) {
    validId(agent);validId(session)
    const row=await this.database.withScope(this.scope,async c=> {
      await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
      if(!(await c.query('SELECT 1 FROM public.sessions WHERE id=$1 AND agent_id=$2 FOR SHARE',[session,agent])).rowCount) throw missing()
      return (await c.query(`SELECT j.*,d.consent_id,p.snapshot,p.revision AS progress_revision,
        (SELECT jsonb_agg(jsonb_build_object('id',q.request_id,'text',q.message,'state',q.state,'position',q.output_position)
          ORDER BY q.output_position NULLS LAST,q.ordinal) FROM public.execution_steering q WHERE q.job_id=j.id AND q.attempt=j.attempt) AS commands,
        (EXISTS(SELECT 1 FROM public.execution_tool_calls t WHERE t.job_id=j.id AND t.modifies
          AND (t.state='dispatched' OR t.result->>'status'='uncertain')
          AND NOT EXISTS(SELECT 1 FROM public.execution_review_acknowledgements a WHERE a.job_id=t.job_id AND a.attempt=t.attempt))
          OR (j.state='interrupted' AND j.authorization_snapshot ? 'deviceNodeId' AND EXISTS(SELECT 1 FROM public.execution_attempts a WHERE a.job_id=j.id AND a.started_at IS NOT NULL
            AND NOT EXISTS(SELECT 1 FROM public.execution_review_acknowledgements r WHERE r.job_id=a.job_id AND r.attempt=a.attempt)))) AS requires_review
        FROM public.execution_jobs j JOIN public.execution_dispatch d ON d.job_id=j.id
        LEFT JOIN public.execution_progress p ON p.job_id=j.id AND p.attempt=j.attempt
        WHERE j.session_id=$1 AND j.agent_id=$2 ${id?'AND j.id=$3':"AND j.purpose='conversation' AND NOT EXISTS(SELECT 1 FROM public.execution_schedule_runs sr WHERE sr.job_id=j.id AND sr.notification='changes' AND j.published_run_id IS NULL)"} ORDER BY j.created_at DESC,j.id DESC LIMIT 1`,id?[session,agent,id]:[session,agent])).rows[0]
    })
    if(!row) return null
    const state:PrivateTask['state']=row.state==='cancel_requested'?'cancelling':['leased','retry_wait'].includes(row.state)?'queued':row.state
    const terminal=['completed','failed','cancelled','interrupted'].includes(state)
    const snapshot:PrivateTaskSnapshot=row.snapshot??{phase:row.state==='leased'?'preparing':row.state==='retry_wait'?'retrying':state,output:'',approvals:[],events:[]}
    if(row.subagent_activity?.length){
      const children=row.subagent_activity.map((child:{subagent_id:string;label:string;task:string;status:string;summary:string;output:string})=>({
        kind:'tool' as const,id:'subagent:'+child.subagent_id,name:child.label?'子智能体 · '+child.label:'子智能体',input:child.task,
        state:child.status==='completed'?'completed':['failed','cancelled'].includes(child.status)||terminal?'failed':'running',
        result:child.output||child.summary||undefined
      }))
      snapshot.events=[...(snapshot.events??[]),...children]
    }
    snapshot.approvals=[]
    if(terminal||state==='cancelling') snapshot.phase=state
    else if(row.state==='retry_wait')snapshot.phase='retrying'
    else if(row.state==='leased')snapshot.phase='preparing'
    if(state==='running') {
      const pending=await new PostgresApprovalStore(this.database,this.scope).pending({agentId:agent,sessionId:session},{limit:32})
      snapshot.approvals=pending.items.filter(a=>a.job_id===row.id&&a.attempt===row.attempt).map(a=>({id:a.id,action_digest:a.action_digest,tool_name:a.tool_name,
        tool_input:JSON.stringify(a.tool_input),summary:a.summary,severity:a.severity,created_at:a.created_at,timeout_ms:a.timeout_ms}))
      if(snapshot.approvals.length) snapshot.phase='waiting-approval'
    }
    const task:PrivateTask={id:row.id,agent_id:agent,session_id:session,node_id:'cloud-sandbox:'+row.workspace_id,consent_id:row.consent_id,
      workspace_ref:row.workspace_id,message:row.prompt,state,created_at:row.created_at.toISOString(),ended_at:row.ended_at?.toISOString()??null,
      error:executionFailureMessage(row.failure_code,row.failure_message),snapshot,execution_mode:'cloud_loop',execution_target:'cloud_sandbox',requires_review:terminal&&row.requires_review}
    if(row.authorization_snapshot.deviceNodeId){
      task.execution_target='device';task.execution_mode=row.authorization_snapshot.deviceMode
      task.node_id=row.authorization_snapshot.deviceNodeId;task.workspace_ref=row.authorization_snapshot.deviceWorkspaceRef
    }
    // Delivery positions count transcript messages. Tool results update an existing
    // event, and bounded snapshots may omit older events, so array indexes differ.
    const events:(PrivateTaskEvent & {position?:number})[]=snapshot.events??[]
    for(const command of row.commands??[]){
      const delivered=command.state==='delivered'
      const event:PrivateTaskEvent=command.state==='failed'||terminal&&!delivered
        ?{kind:'tool',name:'steer',id:'steer:'+command.id,input:'',state:'failed'}
        :{kind:'steering',id:command.id,text:command.text,delivery:delivered?'delivered':'pending'}
      const at=delivered?events.findIndex(item=>item.position!==undefined&&item.position>=command.position):-1
      if(at<0) events.push(event)
      else events.splice(at,0,event)
    }
    snapshot.events=events.map(({position,...event})=>event)
    task.revision=row.attempt+':'+row.version+':'+(row.progress_revision??0)
    return {task,attempt:row.attempt as number,cursor:task.revision}
  }
  async cancel(agent:string,session:string,id:string) {
    await this.get(agent,session,id)
    await new PostgresExecutionStore(this.database,this.scope).cancel(id)
    return (await this.get(agent,session,id)).task
  }
  async decide(agent:string,session:string,id:string,approvalId:string,digest:string,decision:'approved'|'rejected') {
    const current=await this.get(agent,session,id)
    const approval=current.task.snapshot.approvals.find(a=>a.id===approvalId&&a.action_digest===digest)
    if(!approval) throw new ExecutionStoreError(409,'审批已经结束或变化，请刷新后重试。')
    await new PostgresApprovalStore(this.database,this.scope).decide(approvalId,decision,undefined,{agentId:agent,sessionId:session})
    return (await this.get(agent,session,id)).task
  }
}
