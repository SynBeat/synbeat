import type {PoolClient} from 'pg'
import {PostgresDatabase,type TenantScope} from './client.js'
import {ExecutionStoreError} from './executions.js'
import {PostgresWorkflowStore} from './workflows.js'
import {PostgresWorkItemStore} from './workItems.js'
import {loadWorkflowReviews,workflowReviewSummary} from './workflowReviews.js'
import {loadWorkflowFiles,type WorkflowFileReceipt} from './workflowFiles.js'
import type {WorkflowDeliveryFile} from '@synbeat/types'

type Row=Record<string,any>
const missing=()=>new ExecutionStoreError(404,'任务不存在或无权访问。')
const invalid=()=>new ExecutionStoreError(422,'任务参数无效。')
const statuses=['pending','running','submitted','acknowledged','rejected','failed','cancelled','skipped']
const statusSql=`CASE WHEN w.state='cancelled' THEN 'cancelled' WHEN n.state='completed' THEN 'acknowledged'
  WHEN n.state='ready' AND s->>'type'='approval_task' THEN 'submitted'
  WHEN n.state IN ('waiting','ready') THEN 'pending' ELSE n.state END`
const selection=`SELECT n.*,coalesce(n.deadline_at>clock_timestamp(),true) AS within_deadline,w.room_id,w.work_item_id,w.state AS run_state,w.title AS run_name,w.version AS run_version,s AS station,
  ${statusSql} AS task_status,public.synbeat_workspace_access(n.workspace_id,'write') AS writable,
  public.synbeat_workflow_reviewer(n.workflow_id,n.station_id,nullif(current_setting('synbeat.user_id',true),'')::integer) AS is_reviewer,
  NOT EXISTS(SELECT 1 FROM public.workflow_nodes newer WHERE newer.workflow_id=n.workflow_id AND newer.station_id=n.station_id AND newer.round>n.round) AS current,
  a.display_name AS agent_name FROM public.workflow_nodes n JOIN public.workflow_runs w ON w.id=n.workflow_id
  CROSS JOIN LATERAL jsonb_array_elements(w.graph->'stations') s
  LEFT JOIN public.team_room_agents a ON a.room_id=w.room_id AND a.agent_id=s->>'actor_agent'
  WHERE s->>'id'=n.station_id AND s->>'type' IN ('agent_task','human_task','approval_task','wait_task')`

/** Compatibility-facing task reads and human actions share the workflow node ledger. */
export class PostgresPipelineTaskStore {
  private readonly scope:TenantScope
  private readonly flows:PostgresWorkflowStore
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope});this.flows=new PostgresWorkflowStore(database,this.scope)}
  private project(row:Row){
    const actionable=Boolean(row.within_deadline&&row.writable&&row.current&&row.run_state==='running'&&row.state==='ready'&&
      (row.station.type==='approval_task'?row.is_reviewer&&!row.reviewed_by_me:row.assignee_user_id===this.scope.userId))
    return {id:row.id as string,run_id:row.workflow_id as string,work_item_id:row.work_item_id as string,workspace_id:row.workspace_id as string,room_id:row.room_id as string,
      run_name:row.run_name as string,run_status:row.run_state as string,run_version:row.run_version as number,
      station_id:row.station_id as string,station_name:row.station.name as string,type:row.station.type as string,round:row.round as number,
      iteration:row.iteration as number,attempt:row.attempt as number,loop_entry:row.loop_entry as string|null,
      deadline_at:row.deadline_at?.toISOString()??null,retry_at:row.retry_at?.toISOString()??null,retry_of_node_id:row.retry_of_node_id as string|null,
      failure_kind:row.failure_kind as string|null,failure_code:row.failure_code as string|null,execution_policy:row.station.execution_policy??null,
      status:row.task_status as string,node_state:row.state as string,version:row.version as number,job_id:row.job_id as string|null,
      to_user:row.station.actor_user??'',to_agent:row.station.actor_agent??'',assignee:row.station.actor_agent?row.agent_name??'已移除的智能体':row.station.actor_user??'',
      message:row.result as string,current:row.current as boolean,can_submit:actionable&&row.station.type==='human_task',can_review:actionable&&row.station.type==='approval_task',
      can_wake:actionable&&row.station.type==='wait_task'&&row.station.wait_policy?.mode==='manual',wait_until:row.wait_until?.toISOString()??null,
      form_schema:row.station.form_schema??[],form_data:row.form_data as Record<string,string|number>,
      approval:workflowReviewSummary(row.station,row),files:(row.files??[]) as WorkflowDeliveryFile[],
      created_at:row.created_at.toISOString() as string,updated_at:row.updated_at.toISOString() as string,storage_backend:'postgres' as const}
  }
  private async row(c:PoolClient,id:string){const row=(await c.query(selection+' AND n.id=$1',[id])).rows[0];if(!row)throw missing();return row}
  async get(id:string){return this.database.withScope(this.scope,async c=>{
    const row=await this.row(c,id);await loadWorkflowReviews(c,[row],this.scope.userId)
    await loadWorkflowFiles(c,[row])
    const decisions=(await c.query('SELECT reviewer_name,decision,message,form_data,created_at FROM public.workflow_reviews WHERE node_id=$1 ORDER BY created_at,reviewer_user_id',[id])).rows
    return {...this.project(row),decisions:decisions.map(r=>({reviewer:r.reviewer_name as string,decision:r.decision as 'approved'|'rejected',message:r.message as string,form_data:r.form_data as Record<string,string|number>,created_at:r.created_at.toISOString() as string}))}
  })}
  async list(input:{mine?:boolean;runId?:string;status?:string;limit?:number;offset?:number}={}){
    const limit=input.limit??50,offset=input.offset??0
    if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(offset)||offset<0||offset>10000||input.status&&!statuses.includes(input.status))throw invalid()
    return this.database.withScope(this.scope,async c=>{
      const rows=(await c.query(selection+` AND ($1::boolean=false OR n.assignee_user_id=$2 OR public.synbeat_workflow_reviewer(n.workflow_id,n.station_id,$2)) AND ($3::text IS NULL OR w.id=$3)
        AND ($4::text IS NULL OR (${statusSql})=$4)
        AND NOT EXISTS(SELECT 1 FROM public.workflow_nodes newer WHERE newer.workflow_id=n.workflow_id AND newer.station_id=n.station_id AND newer.round>n.round)
        ORDER BY n.created_at DESC,n.id LIMIT $5 OFFSET $6`,[input.mine??true,this.scope.userId,input.runId??null,input.status??null,limit+1,offset])).rows
      await loadWorkflowReviews(c,rows,this.scope.userId)
      await loadWorkflowFiles(c,rows)
      return {items:rows.slice(0,limit).map(row=>this.project(row)),next_offset:rows.length>limit?offset+limit:null}
    })
  }
  async act(id:string,action:'submit'|'acknowledge'|'reject'|'wake',input:{version:number;message:string;form_data?:unknown;files?:WorkflowFileReceipt[];delivery_authority?:{memberVersion:number;creatorVersion:number}}){
    if(!['submit','acknowledge','reject','wake'].includes(action)||!Number.isInteger(input.version)||input.version<1)throw invalid()
    const task=await this.get(id)
    if(task.type!==(action==='wake'?'wait_task':action==='submit'?'human_task':'approval_task'))throw new ExecutionStoreError(409,'请在对应的人工处理、等待或验收节点操作；智能体成果由执行系统提交。')
    await this.flows.complete(task.run_id,id,{...input,action:action==='wake'?'wake':action==='reject'?'reject':'complete'})
    return this.get(id)
  }
  async transitions(id:string){return this.database.withScope(this.scope,async c=>{
    const row=await this.row(c,id)
    return {items:(await c.query('SELECT id,kind,node_id,payload,created_at FROM public.workflow_events WHERE workflow_id=$1 AND node_id=$2 ORDER BY sequence DESC LIMIT 200',[row.workflow_id,id])).rows}
  })}
  async runs(input:{workspaceId?:string;definitionId?:string;includeArchived?:boolean;limit?:number;offset?:number}={}){
    const limit=input.limit??50,offset=input.offset??0
    if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(offset)||offset<0||offset>10000)throw invalid()
    return this.database.withScope(this.scope,async c=>{
      const rows=(await c.query(`SELECT w.id,w.work_item_id,w.workspace_id,w.room_id,w.definition_id AS def_id,w.definition_version,w.title AS name,w.state AS status,
        w.version,i.version AS work_item_version,i.archived_at,w.created_at,w.updated_at,u.username AS created_by,
        (w.user_id=$1 AND public.synbeat_workspace_access(w.workspace_id,'write')) AS can_manage
        FROM public.workflow_runs w JOIN public.work_items i ON i.id=w.work_item_id JOIN public.users u ON u.id=w.user_id
        WHERE ($2::text IS NULL OR w.workspace_id=$2) AND ($3::text IS NULL OR w.definition_id=$3) AND ($4::boolean OR i.archived_at IS NULL)
        ORDER BY w.created_at DESC,w.id LIMIT $5 OFFSET $6`,[this.scope.userId,input.workspaceId??null,input.definitionId??null,input.includeArchived??false,limit+1,offset])).rows
      return {items:rows.slice(0,limit),next_offset:rows.length>limit?offset+limit:null}
    })
  }
  async run(id:string){
    const run=await this.flows.get(id)
    // Legacy acyclic detail stays bounded to 240 rows; loops use paginated node history.
    const tasks=await this.database.withScope(this.scope,async c=>{
      const rows=(await c.query(selection+` AND w.id=$1 AND ($2::boolean=false OR NOT EXISTS(SELECT 1 FROM public.workflow_nodes newer
        WHERE newer.workflow_id=n.workflow_id AND newer.station_id=n.station_id AND newer.round>n.round)) ORDER BY n.round,n.station_id`,[id,Boolean(run.graph.loop_policy)])).rows;await loadWorkflowReviews(c,rows,this.scope.userId)
      await loadWorkflowFiles(c,rows)
      return rows.map(row=>this.project(row))
    })
    return {...run,name:run.title,status:run.state,def_id:run.definition_id,snapshot:run.graph,tasks}
  }
  async createSelf(input:{workspace_id:string;title:string;description?:string;actor_user?:string;actor_agent?:string;request_id:string}){
    const room=await this.database.withScope(this.scope,async c=>(await c.query('SELECT id FROM public.team_rooms WHERE workspace_id=$1',[input.workspace_id])).rows[0]?.id as string|undefined)
    if(!room)throw new ExecutionStoreError(404,'请选择已加入的群空间。')
    const item=await new PostgresWorkItemStore(this.database,this.scope).create(room,input)
    const run=await this.run(item.run_id)
    const taskId=run.tasks.find(t=>t.station_id==='work')!.id
    return {...item,id:taskId,task_id:taskId,status:run.state}
  }
}
