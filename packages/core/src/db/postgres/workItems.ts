import type {PoolClient} from 'pg'
import type {PipelineGraph} from '../../engine/graph.js'
import {PostgresDatabase,type TenantScope} from './client.js'
import {ExecutionStoreError} from './executions.js'
import {PostgresWorkflowStore} from './workflows.js'
import {roomExecutionAccess} from './roomExecutionSettings.js'
import {loadWorkflowReviews,workflowReviewSummary} from './workflowReviews.js'
import {workflowFileView} from './workflowFiles.js'

type Row=Record<string,any>
const missing=()=>new ExecutionStoreError(404,'工作不存在或无权访问。')
const invalid=()=>new ExecutionStoreError(422,'工作参数无效。')
const iso=(value:Date)=>value.toISOString()
const selection=`SELECT i.*,to_char(i.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,w.room_id,w.title,w.description,w.graph,w.state AS run_state,w.version AS workflow_version,
  public.synbeat_workspace_access(i.workspace_id,'write') AS can_participate,
  w.work_source,w.blocked_reason,greatest(i.updated_at,w.updated_at) AS activity_at,u.username AS creator
  FROM public.work_items i JOIN public.workflow_runs w ON w.id=i.workflow_id JOIN public.users u ON u.id=i.user_id`

/** Work is a projection of the authoritative node ledger, never a second executor. */
export class PostgresWorkItemStore {
  private readonly scope:TenantScope
  private readonly flows:PostgresWorkflowStore
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope});this.flows=new PostgresWorkflowStore(database,this.scope)}
  private async project(c:PoolClient,rows:Row[]){
    if(!rows.length)return []
    const nodes=(await c.query(`SELECT DISTINCT ON(workflow_id,station_id) id,workflow_id,station_id,state,version,round,iteration,attempt,loop_entry,job_id,
      deadline_at,retry_at,failure_kind,failure_code,assignee_user_id,wait_until,coalesce(deadline_at>clock_timestamp(),true) AS within_deadline,public.synbeat_workflow_reviewer(workflow_id,station_id,$2) AS is_reviewer FROM public.workflow_nodes
      WHERE workflow_id=ANY($1::text[]) ORDER BY workflow_id,station_id,round DESC`,[rows.map(r=>r.workflow_id),this.scope.userId])).rows
    await loadWorkflowReviews(c,nodes,this.scope.userId)
    const unread=(await c.query(`SELECT m.workflow_id,count(*)::integer AS count FROM public.work_discussion_messages m
      LEFT JOIN public.work_discussion_read_cursors r ON r.workflow_id=m.workflow_id AND r.user_id=$2
      WHERE m.workflow_id=ANY($1::text[]) AND m.sender_user_id<>$2 AND m.sequence>coalesce(r.last_read_sequence,0)
      GROUP BY m.workflow_id`,[rows.map(r=>r.workflow_id),this.scope.userId])).rows
    const agents=(await c.query('SELECT room_id,agent_id,display_name FROM public.team_room_agents WHERE room_id=ANY($1::text[])',[[...new Set(rows.map(r=>r.room_id))]])).rows
    return rows.map(row=>{
      const graph=row.graph as PipelineGraph
      const current=nodes.filter(n=>n.workflow_id===row.workflow_id).flatMap(n=>{
        const station=graph.stations.find(s=>s.id===n.station_id)!
        if(!['agent_task','human_task','approval_task','wait_task'].includes(station.type!))return []
        return [{id:n.id as string,station_id:n.station_id as string,name:station.name!,type:station.type!,state:n.state as string,
          version:n.version as number,round:n.round as number,iteration:n.iteration as number,attempt:n.attempt as number,loop_entry:n.loop_entry as string|null,job_id:n.job_id as string|null,
          deadline_at:n.deadline_at?.toISOString()??null,retry_at:n.retry_at?.toISOString()??null,failure_kind:n.failure_kind as string|null,failure_code:n.failure_code as string|null,
          assignee:station.actor_agent?agents.find(a=>a.room_id===row.room_id&&a.agent_id===station.actor_agent)?.display_name??'已移除的智能体':station.actor_user??'',
          assignee_type:station.actor_agent?'agent' as const:'user' as const,
          wait_until:n.wait_until?iso(n.wait_until):null,
          approval:workflowReviewSummary(station,n),
          can_complete:Boolean(n.within_deadline&&row.can_participate&&row.run_state==='running'&&n.state==='ready'&&(station.type==='approval_task'?n.is_reviewer&&!n.reviewed_by_me:station.type==='human_task'&&n.assignee_user_id===this.scope.userId)),
          can_wake:station.type==='wait_task'&&station.wait_policy?.mode==='manual'&&n.within_deadline&&row.can_participate&&row.run_state==='running'&&n.state==='ready'&&n.assignee_user_id===this.scope.userId}]
      })
      const active=current.filter(n=>['ready','running','failed'].includes(n.state))
      const mine=active.find(n=>n.can_complete&&n.type==='approval_task')??active.find(n=>n.can_complete||n.can_wake)
      const task=mine??active.find(n=>n.type==='approval_task'&&n.state==='ready')??active[0]??current.at(-1)
      const state=row.run_state==='open'?'open':row.run_state==='done'?'completed':row.run_state==='cancelled'?'cancelled':row.run_state==='paused'?'waiting':
        active.some(n=>n.type==='approval_task'&&n.state==='ready')?'review':active.some(n=>n.state==='running')?'active':
        active.some(n=>n.type==='human_task'&&n.state==='ready')?'offered':'waiting'
      return {id:row.id as string,workspace_id:row.workspace_id as string,room_id:row.room_id as string,process_run_id:row.workflow_id as string,
        title:row.title as string,description:row.description as string,source:row.work_source as 'process'|'self_created',state,
        run_status:row.run_state as string,creator:row.creator as string,version:row.version as number,workflow_version:row.workflow_version as number,
        can_manage:row.can_participate&&row.user_id===this.scope.userId,blocked_reason:row.blocked_reason as string|null,
        active_task_id:task?.id??null,active_task_status:task?.state??null,active_assignee:active.length?task?.assignee??null:null,
        active_assignee_type:task?.assignee_type??null,requires_my_action:Boolean(mine),my_action:mine?(mine.type==='approval_task'?'review' as const:'work' as const):null,
        reviewers:[...new Set(active.filter(n=>n.type==='approval_task'&&n.state==='ready').flatMap(n=>n.approval?.reviewers.filter(r=>!r.decision).map(r=>r.name)??[n.assignee]))],unread_count:unread.find(r=>r.workflow_id===row.workflow_id)?.count??0,
        archived_at:row.archived_at?iso(row.archived_at):null,created_at:iso(row.created_at),updated_at:iso(row.activity_at),
        storage_backend:'postgres' as const,current_tasks:current}
    })
  }
  async get(id:string){return this.database.withScope(this.scope,async c=>{
    const rows=(await c.query(selection+' WHERE i.id=$1',[id])).rows;if(!rows.length)throw missing();return (await this.project(c,rows))[0]
  })}
  /** Current room membership is checked again after asynchronous blob reads. */
  async file(work:string,id:string){return this.database.withScope(this.scope,async c=>{
    const row=(await c.query(`SELECT f.* FROM public.workflow_delivery_files f JOIN public.work_items i ON i.workflow_id=f.workflow_id
      WHERE i.id=$1 AND f.id=$2`,[work,id])).rows[0]
    if(!row)throw missing()
    return {file:workflowFileView(row),ref:row.blob_ref as string}
  })}
  async list(input:{roomId?:string;workspaceId?:string;mine?:boolean;includeArchived?:boolean;limit?:number;before?:string}={}){
    const limit=input.limit??50;if(!Number.isInteger(limit)||limit<1||limit>100)throw invalid()
    let cursor:{at:string;id:string}|null=null
    if(input.before){try{
      if(input.before.length>512)throw invalid();const parsed=JSON.parse(Buffer.from(input.before,'base64url').toString('utf8'))
      if(!parsed||typeof parsed.at!=='string'||!/^\d{4}-\d{2}-\d{2}T/.test(parsed.at)||!Number.isFinite(Date.parse(parsed.at))||typeof parsed.id!=='string'||parsed.id.length>200||parsed.id.includes('\0'))throw invalid()
      cursor=parsed
    }catch{throw invalid()}}
    return this.database.withScope(this.scope,async c=>{
      if(input.roomId)await roomExecutionAccess(c,this.scope,input.roomId)
      const rows=(await c.query(selection+` WHERE ($1::text IS NULL OR w.room_id=$1) AND ($2::text IS NULL OR i.workspace_id=$2)
        AND ($3::boolean OR i.archived_at IS NULL) AND (NOT $4::boolean OR i.user_id=$5 OR EXISTS(
          SELECT 1 FROM public.workflow_nodes n WHERE n.workflow_id=w.id AND (n.assignee_user_id=$5 OR public.synbeat_workflow_reviewer(n.workflow_id,n.station_id,$5))))
        AND ($6::timestamptz IS NULL OR (i.created_at,i.id)<($6::timestamptz,$7::text))
        ORDER BY i.created_at DESC,i.id DESC LIMIT $8`,[input.roomId??null,input.workspaceId??null,input.includeArchived??false,input.mine??true,this.scope.userId,cursor?.at??null,cursor?.id??null,limit+1])).rows
      const more=rows.length>limit,selected=rows.slice(0,limit),last=selected.at(-1)
      return {items:await this.project(c,selected),next_cursor:more&&last?Buffer.from(JSON.stringify({at:last.cursor_at,id:last.id})).toString('base64url'):null}
    })
  }
  async create(room:string,input:{title:string;description?:string;actor_user?:string;actor_agent?:string;request_id:string}){
    if(typeof input.title!=='string'||!input.title.trim()||input.title.length>160||input.title.includes('\0')||
      (input.description!==undefined&&(typeof input.description!=='string'||input.description.length>8000||input.description.includes('\0'))))throw invalid()
    const roster=await this.flows.draftRoster(room)
    if(input.actor_agent&&input.actor_user&&input.actor_user!==roster.requester)throw invalid()
    // The overall goal retains the full description; the node hint stays within the DAG limit.
    const graph={stations:[{id:'start',name:'开始',type:'start'},
      {id:'work',name:'完成工作',type:input.actor_agent?'agent_task':'human_task',hint:'完成工作总目标，提交可供验收的成果。',
        ...(input.actor_agent?{actor_agent:input.actor_agent}:{actor_user:input.actor_user||roster.requester})},
      {id:'review',name:'验收成果',type:'approval_task',actor_user:roster.requester,hint:'检查工作成果，确认通过或说明需要修改的内容。'},
      {id:'end',name:'结束',type:'end'}],edges:[{from:'start',to:'work'},{from:'work',to:'review'},{from:'review',to:'end'}]}
    const result=await this.flows.create(room,{title:input.title,description:input.description,graph,request_id:input.request_id},'self_created')
    const item=await this.get(result.work_item_id)
    return {...result,room_id:room,linked_at:item.created_at}
  }
  async cancel(id:string,version:number){const item=await this.get(id);await this.flows.control(item.process_run_id,'cancel',version);return this.get(id)}
  async archive(id:string,action:'archive'|'restore',version:number){const item=await this.get(id);await this.flows.archive(item.process_run_id,action,version);return this.get(id)}
}
export type StoredWorkItem=Awaited<ReturnType<PostgresWorkItemStore['get']>>
