import {createHash,randomUUID} from 'node:crypto'
import type {PoolClient} from 'pg'
import type {PipelineGraph} from '../../engine/graph.js'
import {PostgresDatabase,type TenantScope} from './client.js'
import {ExecutionStoreError,PostgresExecutionStore} from './executions.js'
import {roomExecutionAccess} from './roomExecutionSettings.js'
import {validateWorkflowGraph,type WorkflowRoster} from './workflowGraph.js'
import {humanStation,manualWait,workflowFormData} from './workflowData.js'
import {activeWorkflowEdge,chooseWorkflowBranch,resolvedWorkflowNode,workflowEdgeMatchesOutcome} from './workflowBranching.js'
import {loadWorkflowReviews,recordWorkflowReview,workflowHumanNames,workflowReviewSummary} from './workflowReviews.js'
import {workflowLoops,type WorkflowLoop} from './workflowLoops.js'
import {workflowRetryDelay} from './workflowExecutionPolicy.js'
import {recordDelegationDelivery} from './workDelegations.js'
import {workflowInputText,workflowInputFiles,freezeWorkflowInputs,workflowFileReceipts} from './workflowInputs.js'
import {loadWorkflowFiles,normalizedWorkflowFiles,recordWorkflowFiles,type WorkflowFileReceipt} from './workflowFiles.js'
import {publishWorkingCopy} from './workingCopies.js'
import type {WorkflowDeliveryFile} from '@synbeat/types'

type Row=Record<string,any>
type Bindings={agents:Record<string,{owner:number;epoch:number;snapshot:Record<string,string|number>}>;humans:Record<string,{id:number;epoch:number}>}
const missing=()=>new ExecutionStoreError(404,'流程不存在或无权操作。')
const conflict=(message='流程状态已变化，请刷新后重试。')=>new ExecutionStoreError(409,message)
const invalid=()=>new ExecutionStoreError(422,'流程请求参数无效。')
const same=(a:unknown,b:unknown)=>JSON.stringify(Object.entries(a as object).sort())===JSON.stringify(Object.entries(b as object).sort())
const text=(value:unknown,max:number)=>{if(typeof value!=='string'||!value.trim()||value.includes('\0')||value.length>max)throw invalid();return value.trim()}
const iso=(d:Date)=>d.toISOString()
const latest=(rows:Row[])=>new Map(rows.map(r=>[r.station_id,r]))
function suffixBytes(value:string,budget:number){
  const chars=Array.from(value),out:string[]=[];let used=0
  for(let i=chars.length-1;i>=0;i--){const size=Buffer.byteLength(chars[i]);if(used+size>budget)break;out.push(chars[i]);used+=size}
  return out.reverse().join('')
}

/** Bounded, room-owned Team workflows. No external I/O runs in these transactions. */
export class PostgresWorkflowStore {
  private readonly scope:TenantScope
  private readonly jobs:PostgresExecutionStore
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope});this.jobs=new PostgresExecutionStore(database,this.scope)}
  private async rosterIn(c:PoolClient,room:string) {
    const {workspace}=await roomExecutionAccess(c,this.scope,room)
    const agents=(await c.query(`SELECT a.agent_id AS id,a.display_name AS name,a.owner_user_id AS owner FROM public.team_room_agents a
      JOIN public.workspace_members w ON w.workspace_id=a.workspace_id AND w.user_id=a.owner_user_id AND w.organization_id=a.organization_id
      JOIN public.memberships m ON m.organization_id=w.organization_id AND m.user_id=w.user_id JOIN public.users u ON u.id=w.user_id
      WHERE a.room_id=$1 AND a.status='active' AND w.status='active' AND w.role<>'viewer' AND m.status='active' AND u.status='active'
        AND w.membership_version=m.access_version ORDER BY a.agent_id`,[room])).rows
    const humans=(await c.query(`SELECT u.id,u.username,m.access_version AS epoch FROM public.workspace_members w
      JOIN public.memberships m ON m.organization_id=w.organization_id AND m.user_id=w.user_id JOIN public.users u ON u.id=w.user_id
      WHERE w.workspace_id=$1 AND w.status='active' AND w.role<>'viewer' AND m.status='active' AND u.status='active'
        AND w.membership_version=m.access_version ORDER BY u.id`,[workspace.id])).rows
    const requester=(await c.query('SELECT username FROM public.users WHERE id=$1',[this.scope.userId])).rows[0].username as string
    return {workspace,requester,agents,humans}
  }
  async roster(room:string){return this.database.withScope(this.scope,c=>this.rosterIn(c,room))}
  async draftRoster(room:string){return this.database.withScope(this.scope,async c=>{
    const roster=await this.rosterIn(c,room)
    if(roster.workspace.status!=='active'||roster.workspace.role==='viewer')throw conflict('当前群不可创建流程草稿。')
    return roster
  })}
  async validateDraft(room:string,value:unknown){return validateWorkflowGraph(value,await this.draftRoster(room) as WorkflowRoster)}
  private participants(bindings:Bindings){return [...Object.values(bindings.agents).map(a=>a.owner),...Object.values(bindings.humans).map(h=>h.id)]}
  private transaction<T>(room:string,people:number[],work:(c:PoolClient)=>Promise<T>,allowArchived=false) {
    return this.database.withScope(this.scope,async c=>{
      // Admission -> all involved identities -> workspace -> workflow -> jobs.
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337960))',[this.scope.organizationId+':'+this.scope.userId])
      await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[...new Set([this.scope.userId,...people])]])
      const {workspace}=await roomExecutionAccess(c,this.scope,room,true)
      if(!allowArchived&&workspace.status!=='active')throw conflict('群空间已归档。')
      return work(c)
    })
  }
  private async event(c:PoolClient,run:Row,kind:string,node:string|null=null,payload:Record<string,unknown>={}) {
    await c.query(`INSERT INTO public.workflow_events(id,organization_id,workspace_id,workflow_id,actor_user_id,kind,node_id,payload)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,[randomUUID(),this.scope.organizationId,run.workspace_id,run.id,this.scope.userId,kind,node,JSON.stringify(payload)])
  }
  private async node(c:PoolClient,run:Row,station:string,round:number,state:string,result='',loopEntry:string|null=null,retryOf:string|null=null,inputs?:string[]) {
    const graph=run.graph as PipelineGraph,s=graph.stations.find(s=>s.id===station)!,bindings=run.authorizations as Bindings
    if(inputs)await workflowFileReceipts(c,inputs)
    return (await c.query(`INSERT INTO public.workflow_nodes(id,organization_id,workspace_id,workflow_id,station_id,round,user_id,assignee_user_id,state,result,iteration,attempt,loop_entry,retry_of_node_id,input_file_ids)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::text[]) RETURNING *`,
    [randomUUID(),this.scope.organizationId,run.workspace_id,run.id,station,round,run.user_id,humanStation(s)?bindings.humans[s.actor_user??'']?.id??null:null,state,result,Math.floor((round-1)/10)+1,(round-1)%10+1,loopEntry,retryOf,inputs??null])).rows[0]
  }
  async create(room:string,input:{title:string;description?:string;graph:unknown;request_id:string;source_message_id?:string},source:'process'|'self_created'='process',prepared?:{definitionId:string;definitionVersion:number}) {
    if(!['process','self_created'].includes(source))throw invalid()
    const title=text(input.title,160),description=input.description??'',requestId=text(input.request_id,100)
    if(!/^[a-zA-Z0-9_-]{16,100}$/.test(requestId)||typeof description!=='string'||description.length>8000||description.includes('\0'))throw invalid()
    const initial=await this.roster(room),graph=validateWorkflowGraph(input.graph,initial as WorkflowRoster)
    const agentIds=[...new Set(graph.stations.flatMap(s=>s.actor_agent?[s.actor_agent]:[]))]
    const names=[...new Set(graph.stations.flatMap(workflowHumanNames))]
    const people=[...initial.agents.filter(a=>agentIds.includes(a.id)).map(a=>a.owner),...initial.humans.filter(h=>names.includes(h.username)).map(h=>h.id)]
    const payload=[room,title,description,graph,input.source_message_id??null];if(source!=='process')payload.push(source)
    if(prepared)payload.push('definition',prepared.definitionId,String(prepared.definitionVersion))
    const hash=createHash('sha256').update(JSON.stringify(payload)).digest('hex')
    return this.transaction(room,people,async c=>{
      const prior=(await c.query('SELECT * FROM public.workflow_runs WHERE user_id=$1 AND request_id=$2',[this.scope.userId,requestId])).rows[0]
      if(prior){if(prior.payload_hash!==hash)throw conflict('同一创建请求不能更换流程内容。');return {run_id:prior.id as string,work_item_id:prior.work_item_id as string}}
      const roster=await this.rosterIn(c,room);validateWorkflowGraph(graph,roster as WorkflowRoster)
      if(prepared){
        const definition=(await c.query(`SELECT d.archived_at,v.name,v.graph FROM public.pipeline_definitions d
          JOIN public.pipeline_definition_versions v ON v.definition_id=d.id AND v.version=$2 WHERE d.id=$1 FOR SHARE OF d`,[prepared.definitionId,prepared.definitionVersion])).rows[0]
        if(!definition||definition.archived_at||definition.name!==title||JSON.stringify(validateWorkflowGraph(definition.graph,roster as WorkflowRoster))!==JSON.stringify(graph))throw conflict('流程模板版本已变化。')
      }
      if(((await c.query("SELECT 1 FROM public.workflow_runs WHERE user_id=$1 AND state IN ('open','running','paused') LIMIT 100",[this.scope.userId])).rowCount??0)>=100)throw conflict('活动流程数量已达上限。')
      if(input.source_message_id&&!(await c.query('SELECT 1 FROM public.team_room_messages WHERE room_id=$1 AND id=$2',[room,input.source_message_id])).rowCount)throw missing()
      const bindings:Bindings={agents:{},humans:{}}
      for(const agent of agentIds){
        const member=roster.agents.find(a=>a.id===agent)!
        if(!people.includes(member.owner))throw conflict('成员已变化，请重新确认流程。')
        if(prepared){bindings.agents[agent]={owner:member.owner,epoch:0,snapshot:{}};continue}
        const a=await this.jobs.workflowAuthorization(c,{roomId:room,agentId:agent})
        if(!a?.snapshot.environmentConsent)throw conflict('请先为所有负责的智能体启用群执行授权。')
        bindings.agents[agent]={owner:a.agentOwner,epoch:a.epoch,snapshot:a.snapshot}
      }
      for(const name of names){const h=roster.humans.find(h=>h.username===name)!;if(!people.includes(h.id))throw conflict();bindings.humans[name]={id:h.id,epoch:h.epoch}}
      const epoch=(await c.query('SELECT access_version FROM public.memberships WHERE organization_id=$1 AND user_id=$2',[this.scope.organizationId,this.scope.userId])).rows[0].access_version
      const run=(await c.query(`INSERT INTO public.workflow_runs(id,organization_id,workspace_id,room_id,user_id,membership_version,request_id,payload_hash,title,description,graph,authorizations,source_message_id,work_source,state,definition_id,definition_version)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13,$14,$15,$16,$17) RETURNING *`,
      [randomUUID(),this.scope.organizationId,roster.workspace.id,room,this.scope.userId,epoch,requestId,hash,title,description,JSON.stringify(graph),JSON.stringify(bindings),input.source_message_id??null,source,prepared?'open':'running',prepared?.definitionId??null,prepared?.definitionVersion??null])).rows[0]
      const {loops}=workflowLoops(graph)
      for(const station of graph.stations)await this.node(c,run,station.id,1,station.type==='start'?'completed':'waiting','',loops.find(l=>l.stations.includes(station.id))?.entry??null)
      await this.event(c,run,prepared?'created':'started')
      return {run_id:run.id as string,work_item_id:run.work_item_id as string}
    })
  }
  async start(id:string,version:number){
    const first=await this.database.withScope(this.scope,c=>this.row(c,id))
    if(first.user_id!==this.scope.userId)throw missing()
    await this.transaction(first.room_id,this.participants(first.authorizations),async c=>{
      const run=await this.row(c,id,true)
      if(run.state!=='open'||run.version!==version)throw conflict()
      const roster=await this.rosterIn(c,run.room_id),bindings:Bindings={agents:{},humans:{}}
      validateWorkflowGraph(run.graph,roster as WorkflowRoster)
      for(const [agent,prior] of Object.entries((run.authorizations as Bindings).agents)){
        const member=roster.agents.find(a=>a.id===agent)
        if(!member||member.owner!==prior.owner)throw conflict('流程成员已变化，请重新创建。')
        const auth=await this.jobs.workflowAuthorization(c,{roomId:run.room_id,agentId:agent})
        if(!auth?.snapshot.environmentConsent)throw conflict('请先为所有负责的智能体启用群执行授权。')
        bindings.agents[agent]={owner:auth.agentOwner,epoch:auth.epoch,snapshot:auth.snapshot}
      }
      for(const [name,prior] of Object.entries((run.authorizations as Bindings).humans)){
        const human=roster.humans.find(h=>h.username===name&&h.id===prior.id)
        if(!human)throw conflict('流程负责人已变化，请重新创建。')
        bindings.humans[name]={id:human.id,epoch:human.epoch}
      }
      const epoch=(await c.query('SELECT access_version FROM public.memberships WHERE organization_id=$1 AND user_id=$2',[this.scope.organizationId,this.scope.userId])).rows[0].access_version
      await c.query(`UPDATE public.workflow_runs SET authorizations=$2::jsonb,membership_version=$3,state='running',version=version+1,
        updated_at=clock_timestamp(),next_check_at=clock_timestamp() WHERE id=$1`,[id,JSON.stringify(bindings),epoch])
      await this.event(c,run,'started')
    });return this.get(id)
  }
  private async row(c:PoolClient,id:string,lock=false){const row=(await c.query("SELECT *,public.synbeat_workspace_access(workspace_id,'write') AS can_participate FROM public.workflow_runs WHERE id=$1"+(lock?' FOR UPDATE':''),[id])).rows[0];if(!row)throw missing();return row}
  private async projection(c:PoolClient,run:Row,loaded?:{nodes:Row[];agents:Row[];work:Row},historyNodes?:Row[]) {
    const nodes=historyNodes??loaded?.nodes??(await c.query(`SELECT n.*,coalesce(deadline_at>clock_timestamp(),true) AS within_deadline,public.synbeat_workflow_reviewer(workflow_id,station_id,$2) AS is_reviewer FROM public.workflow_nodes n WHERE workflow_id=$1
      AND ($3::boolean=false OR NOT EXISTS(SELECT 1 FROM public.workflow_nodes newer WHERE newer.workflow_id=n.workflow_id AND newer.station_id=n.station_id AND newer.round>n.round)) ORDER BY round,station_id`,[run.id,this.scope.userId,Boolean(run.graph.loop_policy)])).rows
    if(!loaded){await loadWorkflowReviews(c,nodes,this.scope.userId);await loadWorkflowFiles(c,nodes)}
    const agents=loaded?.agents??(await c.query('SELECT agent_id,display_name FROM public.team_room_agents WHERE room_id=$1',[run.room_id])).rows
    const graph=run.graph as PipelineGraph
    const work=loaded?.work??(await c.query('SELECT version,archived_at FROM public.work_items WHERE id=$1',[run.work_item_id])).rows[0]
    return {id:run.id as string,run_id:run.id as string,work_item_id:run.work_item_id as string,room_id:run.room_id as string,workspace_id:run.workspace_id as string,
      work_item_version:work.version as number,archived_at:work.archived_at?iso(work.archived_at):null,source:run.work_source as 'process'|'self_created',
      definition_id:run.definition_id as string|null,definition_version:run.definition_version as number|null,
      title:run.title as string,description:run.description as string,graph,state:run.state as string,version:run.version as number,
      blocked_reason:run.blocked_reason as string|null,can_manage:Boolean(run.can_participate&&run.user_id===this.scope.userId),storage_backend:'postgres' as const,
      created_at:iso(run.created_at),updated_at:iso(run.updated_at),source_message_id:run.source_message_id as string|null,
      nodes:nodes.map(n=>{const s=graph.stations.find(s=>s.id===n.station_id)!;return {id:n.id as string,station_id:n.station_id as string,round:n.round as number,
        iteration:n.iteration as number,attempt:n.attempt as number,loop_entry:n.loop_entry as string|null,
        deadline_at:n.deadline_at?iso(n.deadline_at):null,retry_at:n.retry_at?iso(n.retry_at):null,retry_of_node_id:n.retry_of_node_id as string|null,
        failure_kind:n.failure_kind as string|null,failure_code:n.failure_code as string|null,failure_routed:Boolean(n.failure_routed),execution_policy:s.execution_policy??null,
        state:n.state as string,version:n.version as number,job_id:n.job_id as string|null,result:n.result as string,
        wait_until:n.wait_until?iso(n.wait_until):null,chosen_to:n.chosen_to as string|null,form_schema:s.form_schema??[],form_data:n.form_data as Record<string,string|number>,
        approval:workflowReviewSummary(s,n),files:(n.files??[]) as WorkflowDeliveryFile[],
        name:s.name!,type:s.type!,assignee:s.actor_agent?agents.find(a=>a.agent_id===s.actor_agent)?.display_name??'已移除的智能体':s.actor_user??'',
        can_complete:Boolean(n.within_deadline&&run.can_participate&&run.state==='running'&&n.state==='ready'&&(s.type==='approval_task'?n.is_reviewer&&!n.reviewed_by_me:s.type==='human_task'&&n.assignee_user_id===this.scope.userId)),
        can_wake:Boolean(n.within_deadline&&run.can_participate&&run.state==='running'&&n.state==='ready'&&manualWait(s)&&n.assignee_user_id===this.scope.userId)}})}
  }
  async get(id:string){return this.database.withScope(this.scope,async c=>this.projection(c,await this.row(c,id)))}
  async nodeHistory(id:string,station:string,input:{before?:number;limit?:number}={}){
    const limit=input.limit??20,before=input.before??1001
    if(!Number.isInteger(limit)||limit<1||limit>50||!Number.isInteger(before)||before<1||before>1001)throw invalid()
    return this.database.withScope(this.scope,async c=>{
      const run=await this.row(c,id)
      if(!(run.graph as PipelineGraph).stations.some(s=>s.id===station))throw missing()
      const rows=(await c.query(`SELECT n.*,coalesce(deadline_at>clock_timestamp(),true) AS within_deadline,public.synbeat_workflow_reviewer(workflow_id,station_id,$4) AS is_reviewer FROM public.workflow_nodes n
        WHERE workflow_id=$1 AND station_id=$2 AND round<$3 ORDER BY round DESC LIMIT $5`,[id,station,before,this.scope.userId,limit+1])).rows
      const selected=rows.slice(0,limit),projected=await this.projection(c,run,undefined,selected)
      return {items:projected.nodes,next_before_round:rows.length>limit?selected.at(-1)!.round as number:null}
    })
  }
  async list(room:string,includeArchived=false,workItemId?:string){return this.database.withScope(this.scope,async c=>{
    await roomExecutionAccess(c,this.scope,room)
    const rows=(await c.query(`SELECT w.*,i.version AS work_version,i.archived_at,public.synbeat_workspace_access(w.workspace_id,'write') AS can_participate FROM public.workflow_runs w JOIN public.work_items i ON i.id=w.work_item_id
      WHERE w.room_id=$1 AND ($2::boolean OR i.archived_at IS NULL) AND ($3::text IS NULL OR i.id=$3) ORDER BY w.created_at DESC,w.id LIMIT 100`,[room,includeArchived,workItemId??null])).rows
    if(!rows.length)return {items:[]}
    const nodes=(await c.query(`SELECT DISTINCT ON(workflow_id,station_id) *,coalesce(deadline_at>clock_timestamp(),true) AS within_deadline,public.synbeat_workflow_reviewer(workflow_id,station_id,$2) AS is_reviewer
      FROM public.workflow_nodes WHERE workflow_id=ANY($1::text[]) ORDER BY workflow_id,station_id,round DESC`,[rows.map(r=>r.id),this.scope.userId])).rows
    await loadWorkflowReviews(c,nodes,this.scope.userId)
    await loadWorkflowFiles(c,nodes)
    const agents=(await c.query('SELECT agent_id,display_name FROM public.team_room_agents WHERE room_id=$1',[room])).rows
    const byRun=new Map<string,Row[]>();for(const n of nodes){const items=byRun.get(n.workflow_id)??[];items.push(n);byRun.set(n.workflow_id,items)}
    const items=[];for(const row of rows)items.push(await this.projection(c,row,{nodes:byRun.get(row.id)??[],agents,work:{version:row.work_version,archived_at:row.archived_at}}));return {items}
  })}
  async archive(id:string,action:'archive'|'restore',version:number){
    if(!['archive','restore'].includes(action)||!Number.isInteger(version)||version<1)throw invalid()
    const first=await this.database.withScope(this.scope,c=>this.row(c,id))
    await this.transaction(first.room_id,[],async c=>{
      const run=await this.row(c,id,true)
      if(run.user_id!==this.scope.userId)throw missing()
      const work=(await c.query('SELECT * FROM public.work_items WHERE id=$1 FOR UPDATE',[run.work_item_id])).rows[0]
      if(work.version!==version||!['done','cancelled'].includes(run.state))throw conflict('工作仍在进行或已被修改，请刷新后重试。')
      if(Boolean(work.archived_at)===(action==='archive'))return
      await c.query(`UPDATE public.work_items SET archived_at=CASE WHEN $2::boolean THEN clock_timestamp() ELSE NULL END,
        version=version+1,updated_at=clock_timestamp() WHERE id=$1`,[work.id,action==='archive'])
      await this.event(c,run,'work_'+action,null,{work_item_id:work.id})
    },true)
    return this.get(id)
  }
  async history(id:string){return this.database.withScope(this.scope,async c=>{await this.row(c,id);return {items:(await c.query('SELECT id,kind,node_id,payload,created_at FROM public.workflow_events WHERE workflow_id=$1 ORDER BY sequence DESC LIMIT 200',[id])).rows}})}
  private async authorized(c:PoolClient,run:Row) {
    const bindings=run.authorizations as Bindings
    const epoch=(await c.query("SELECT access_version FROM public.memberships WHERE organization_id=$1 AND user_id=$2 AND status='active'",[this.scope.organizationId,run.user_id])).rows[0]?.access_version
    if(epoch!==run.membership_version)return false
    const roster=await this.rosterIn(c,run.room_id)
    if(roster.workspace.status!=='active')return false
    for(const [name,h] of Object.entries(bindings.humans))if(!roster.humans.some(p=>p.id===h.id&&p.username===name&&p.epoch===h.epoch))return false
    for(const [id,b] of Object.entries(bindings.agents)){
      if(!roster.agents.some(a=>a.id===id&&a.owner===b.owner))return false
      const a=await this.jobs.workflowAuthorization(c,{roomId:run.room_id,agentId:id})
      if(!a||a.agentOwner!==b.owner||a.epoch!==b.epoch||!same(a.snapshot,b.snapshot))return false
    }
    return true
  }
  private async setRun(c:PoolClient,run:Row,state:string,reason:string|null=null){
    await c.query('UPDATE public.workflow_runs SET state=$2,blocked_reason=$3,version=version+1,updated_at=clock_timestamp(),next_check_at=clock_timestamp()+interval \'5 seconds\' WHERE id=$1',[run.id,state,reason])
    if(state==='done'||state==='cancelled'){
      const plans=(await c.query('SELECT id FROM public.execution_schedules WHERE workflow_id=$1 AND cancelled_at IS NULL ORDER BY id FOR UPDATE',[run.id])).rows
      for(const plan of plans){
        await this.jobs.withdrawScheduled(c,plan.id)
        const active=(await c.query(`SELECT j.id FROM public.execution_jobs j WHERE j.state IN ('queued','leased','running','retry_wait','cancel_requested')
          AND (j.id IN (SELECT job_id FROM public.execution_schedule_runs WHERE schedule_id=$1) OR
            j.id IN (SELECT child_job_id FROM public.room_relay_calls WHERE root_job_id IN (SELECT job_id FROM public.execution_schedule_runs WHERE schedule_id=$1))) ORDER BY j.id`,[plan.id])).rows
        for(const job of active)await c.query("SELECT public.synbeat_control_room_task($1,$2,'cancel',NULL,NULL)",[run.room_id,job.id])
        await c.query("UPDATE public.execution_schedules SET enabled=false,next_run_at=NULL,cancelled_at=clock_timestamp(),blocked_reason=$2,version=version+1,updated_at=clock_timestamp() WHERE id=$1",[plan.id,state==='done'?'work_completed':'work_cancelled'])
      }
    }
  }
  async control(id:string,action:'pause'|'resume'|'retry'|'cancel',version:number){
    const first=await this.database.withScope(this.scope,c=>this.row(c,id))
    await this.transaction(first.room_id,this.participants(first.authorizations),async c=>{
      const run=await this.row(c,id,true)
      if(run.user_id!==this.scope.userId)throw missing()
      if(run.version!==version||!['running','paused',...(action==='cancel'?['open']:[])].includes(run.state))throw conflict()
      if(['resume','retry'].includes(action)&&(run.state!=='paused'||!await this.authorized(c,run)))throw conflict('原执行授权已变化，请重新创建流程。')
      if(['resume','retry'].includes(action)&&run.blocked_reason==='loop_limit')throw conflict('循环次数已达到本流程上限，请检查成果后取消或重新创建流程。')
      const nodes=latest((await c.query('SELECT DISTINCT ON(station_id) * FROM public.workflow_nodes WHERE workflow_id=$1 ORDER BY station_id,round DESC',[id])).rows)
      const failed=[...nodes.values()].filter(n=>n.state==='failed'&&!n.failure_routed)
      if(action==='resume'&&failed.length)throw conflict('流程含有失败节点，请检查结果后选择重试。')
      if(action==='retry'){
        if(!failed.length||failed.some(n=>n.attempt>=10))throw conflict('没有可重试节点，或已达本次循环的重做次数上限。')
        const outstanding=(await c.query(`SELECT 1 FROM public.execution_jobs j WHERE j.state IN ('queued','leased','running','retry_wait','cancel_requested')
          AND (j.id IN (SELECT job_id FROM public.workflow_nodes WHERE workflow_id=$1) OR
            j.id IN (SELECT child_job_id FROM public.room_relay_calls WHERE root_job_id IN (SELECT job_id FROM public.workflow_nodes WHERE workflow_id=$1))) LIMIT 1`,[id])).rowCount
        if(outstanding)throw conflict('请先等待或停止流程中尚未结束的任务。')
        if((await c.query('SELECT public.synbeat_room_workspace_unsettled($1,NULL) AS busy',[run.workspace_id])).rows[0].busy)throw conflict('请先检查任务可能造成的文件修改。')
        for(const node of failed)await this.node(c,run,node.station_id,node.round+1,'ready',node.result,node.loop_entry,null,node.input_file_ids??await workflowInputFiles(c,run.graph,nodes,node.station_id))
      }
      if(action==='pause'&&run.state!=='running')throw conflict()
      if(action==='cancel'){
        const jobs=(await c.query(`SELECT j.id FROM public.execution_jobs j WHERE j.state IN ('queued','leased','running','retry_wait','cancel_requested')
          AND (j.id IN (SELECT job_id FROM public.workflow_nodes WHERE workflow_id=$1) OR
            j.id IN (SELECT child_job_id FROM public.room_relay_calls WHERE root_job_id IN (SELECT job_id FROM public.workflow_nodes WHERE workflow_id=$1))) ORDER BY j.id`,[id])).rows
        for(const job of jobs)await c.query("SELECT public.synbeat_control_room_task($1,$2,'cancel',NULL,NULL)",[run.room_id,job.id])
        await c.query("UPDATE public.workflow_nodes SET state='cancelled',version=version+1,updated_at=clock_timestamp() WHERE workflow_id=$1 AND state IN ('waiting','ready','running')",[id])
      }
      await this.setRun(c,run,action==='cancel'?'cancelled':action==='pause'?'paused':'running')
      await this.event(c,run,action)
    },action==='cancel')
    return this.get(id)
  }
  private async deliveryAuthority(c:PoolClient,run:Row){
    const rows=(await c.query('SELECT user_id,version FROM public.workspace_members WHERE workspace_id=$1 AND user_id=ANY($2::integer[])',[run.workspace_id,[this.scope.userId,run.user_id]])).rows
    const memberVersion=rows.find(r=>r.user_id===this.scope.userId)?.version,creatorVersion=rows.find(r=>r.user_id===run.user_id)?.version
    if(!memberVersion||!creatorVersion)throw missing()
    return {memberVersion:memberVersion as number,creatorVersion:creatorVersion as number}
  }
  /** Trusted authority captured before external file IO; never supplied by HTTP. */
  async prepareHumanDelivery(id:string,nodeId:string,version:number){
    const first=await this.database.withScope(this.scope,c=>this.row(c,id))
    return this.transaction(first.room_id,[first.user_id,...this.participants(first.authorizations)],async c=>{
      const run=await this.row(c,id),node=(await c.query('SELECT * FROM public.workflow_nodes WHERE workflow_id=$1 AND id=$2',[id,nodeId])).rows[0]
      if(!node||node.assignee_user_id!==this.scope.userId||!run.graph.stations.some((s:{id:string;type:string})=>s.id===node.station_id&&s.type==='human_task'))throw missing()
      if(!(node.state==='completed'&&node.version===version+1)&&!(await c.query('SELECT public.synbeat_delegation_source_active($1,$2) AS active',[nodeId,version])).rows[0].active)throw conflict()
      return this.deliveryAuthority(c,run)
    })
  }
  async complete(id:string,nodeId:string,input:{version:number;action:'complete'|'reject'|'wake';message:string;form_data?:unknown;delegation_id?:string;files?:WorkflowFileReceipt[];delivery_authority?:{memberVersion:number;creatorVersion:number}}){
    const files=normalizedWorkflowFiles(input.files)
    const message=files.length&&input.message===''?'':text(input.message,16000),first=await this.database.withScope(this.scope,c=>this.row(c,id))
    await this.transaction(first.room_id,[first.user_id,...this.participants(first.authorizations)],async c=>{
      const run=await this.row(c,id),node=(await c.query('SELECT * FROM public.workflow_nodes WHERE workflow_id=$1 AND id=$2 FOR UPDATE',[id,nodeId])).rows[0]
      if(!node)throw missing()
      const graph=run.graph as PipelineGraph,station=graph.stations.find(s=>s.id===node.station_id)!,bindings=run.authorizations as Bindings
      const review=station.type==='approval_task'
      if(files.length&&(input.action!=='complete'||station.type!=='human_task'))throw invalid()
      if(files.length&&!input.delegation_id&&!input.delivery_authority)throw invalid()
      if(input.delivery_authority){
        if(input.delegation_id||station.type!=='human_task'||input.action!=='complete')throw invalid()
        const current=await this.deliveryAuthority(c,run)
        if(current.memberVersion!==input.delivery_authority.memberVersion||current.creatorVersion!==input.delivery_authority.creatorVersion)throw conflict('上传期间成员权限已变化，请刷新后重新提交。')
      }
      if(input.delegation_id){
        if(input.action!=='complete'||station.type!=='human_task')throw invalid()
        if(await recordDelegationDelivery(c,nodeId,input.delegation_id,message,workflowFormData(station,input.form_data),files))return
      }
      if(review?!(await c.query('SELECT public.synbeat_workflow_reviewer($1,$2,$3) AS allowed',[id,station.id,this.scope.userId])).rows[0].allowed:node.assignee_user_id!==this.scope.userId)throw missing()
      const expected=Object.values(bindings.humans).find(h=>h.id===this.scope.userId),roster=await this.rosterIn(c,run.room_id)
      if(!expected||!roster.humans.some(h=>h.id===expected.id&&h.epoch===expected.epoch))throw missing()
      // A human activation/version is the submission key. A lost HTTP response
      // can be replayed with exactly the same normalized content, never replaced.
      if(station.type==='human_task'&&input.action==='complete'&&!input.delegation_id&&node.state==='completed'&&node.version===input.version+1){
        const form=workflowFormData(station,input.form_data)
        const matches=(await c.query(`SELECT $1::jsonb=$2::jsonb AS form,
          NOT EXISTS(SELECT 1 FROM public.work_assistant_delegations WHERE node_id=$3 AND submitted_at IS NOT NULL) AS direct`,[JSON.stringify(form),JSON.stringify(node.form_data),nodeId])).rows[0]
        const saved=(await c.query('SELECT name,sha256,size FROM public.workflow_delivery_files WHERE node_id=$1 ORDER BY ordinal',[nodeId])).rows
        if(node.result===message&&matches.form&&matches.direct&&JSON.stringify(saved)===JSON.stringify(files.map(({name,sha256,size})=>({name,sha256,size}))))return
        throw conflict('本轮任务已提交，不能用不同的成果覆盖；请刷新查看结果。')
      }
      if(run.state!=='running'||node.state!=='ready'||node.version!==input.version)throw conflict()
      if((await c.query('SELECT deadline_at<=clock_timestamp() AS expired FROM public.workflow_nodes WHERE id=$1',[node.id])).rows[0].expired)throw conflict('此节点已超过处理期限，请刷新查看流程状态。')
      if(station.type==='human_task'&&!(await c.query('SELECT public.synbeat_delegation_source_active($1,$2) AS active',[node.id,node.version])).rows[0].active)throw conflict('任务或来源成员的权限已变化，请刷新查看流程状态。')
      if(input.action==='wake'?!manualWait(station):!['human_task','approval_task'].includes(station.type!))throw missing()
      if(input.action!=='complete'&&input.form_data!==undefined)throw invalid()
      let form=input.action==='complete'?workflowFormData(station,input.form_data):{},result=message
      if(review){
        // Freeze every participant's authority; a changed reviewer cannot be silently removed from the quorum.
        if(!roster.humans.some(h=>h.id===run.user_id&&h.epoch===run.membership_version)||
          Object.entries(bindings.humans).some(([name,h])=>!roster.humans.some(p=>p.id===h.id&&p.username===name&&p.epoch===h.epoch)))throw conflict('流程成员已变化，请重新创建流程。')
        const recorded=await recordWorkflowReview(c,run,node,station,this.scope.userId,input.action==='reject'?'rejected':'approved',message,form)
        await this.event(c,run,'approval_recorded',nodeId,{decision:input.action==='reject'?'rejected':'approved',message,form_data:form})
        if(!recorded.complete){
          // Partial decisions are append-only. Keep the activation version so distinct reviewers can vote concurrently.
          await c.query('UPDATE public.workflow_nodes SET updated_at=clock_timestamp() WHERE id=$1',[nodeId]);return
        }
        form=recorded.form;result=recorded.result
      }
      if(input.action==='reject'){
        if(station.type!=='approval_task')throw invalid()
        const producer=graph.edges.find(e=>e.to===station.id)!.from
        const previous=(await c.query('SELECT * FROM public.workflow_nodes WHERE workflow_id=$1 AND station_id=$2 ORDER BY round DESC LIMIT 1',[id,producer])).rows[0]
        if(node.attempt>=10||previous.attempt>=10||previous.iteration!==node.iteration||previous.state!=='completed')throw conflict('已达到本次循环的重做次数上限，或上游状态已变化。')
        const priorFiles=(await c.query('SELECT id FROM public.workflow_delivery_files WHERE node_id=$1 ORDER BY ordinal',[previous.id])).rows
        await this.node(c,run,producer,previous.round+1,'ready','验收退回：'+message,previous.loop_entry,null,priorFiles.length?priorFiles.map(f=>f.id):previous.input_file_ids??[])
        await this.node(c,run,station.id,node.round+1,'waiting','',node.loop_entry)
      }
      await recordWorkflowFiles(c,node,files)
      await c.query('UPDATE public.workflow_nodes SET state=$2,result=$3,form_data=$4::jsonb,version=version+1,updated_at=clock_timestamp() WHERE id=$1',[nodeId,input.action==='reject'?'rejected':'completed',result,JSON.stringify(form)])
      await this.event(c,run,input.action,nodeId,{message:result,form_data:form,...(review?{form_source:input.action==='reject'?null:station.approval_policy?.mode==='all'?station.actor_user:roster.humans.find(h=>h.id===this.scope.userId)!.username}:{})})
    })
    return this.get(id)
  }
  private inputs(graph:PipelineGraph,nodes:Map<string,Row>,station:string):string {
    return workflowInputText(graph,nodes,station)
  }
  private async turnLoop(c:PoolClient,run:Row,loop:WorkflowLoop,source:Row,nodes:Map<string,Row>){
    if(source.iteration>=loop.max){
      await this.setRun(c,run,'paused','loop_limit')
      await this.event(c,run,'blocked',source.id,{reason:'loop_limit',entry:loop.entry,iteration:source.iteration,max_iterations:loop.max})
      return
    }
    const iteration=source.iteration+1
    const inputs=source.input_file_ids??await workflowInputFiles(c,run.graph,nodes,source.station_id)
    await c.query(`INSERT INTO public.workflow_loop_turns(organization_id,workspace_id,workflow_id,entry_station_id,iteration,source_node_id)
      VALUES($1,$2,$3,$4,$5,$6)`,[this.scope.organizationId,run.workspace_id,run.id,loop.entry,iteration,source.id])
    for(const station of loop.stations){
      const next=await this.node(c,run,station,(iteration-1)*10+1,station===loop.entry?'ready':'waiting',station===loop.entry?'上一轮循环成果与反馈：\n'+source.result:'',loop.entry,null,station===loop.entry?inputs:undefined)
      nodes.set(station,next)
    }
    await this.event(c,run,'loop_entered',source.id,{entry:loop.entry,iteration,source_node_id:source.id,target_node_id:nodes.get(loop.entry)!.id})
    await this.setRun(c,run,'running')
  }
  async reconcile(limit=8,allowDispatch=true){
    if(!Number.isInteger(limit)||limit<1||limit>32)throw invalid()
    const candidates=await this.database.withScope(this.scope,async c=>(await c.query("SELECT * FROM public.workflow_runs WHERE user_id=$1 AND state='running' AND next_check_at<=clock_timestamp() ORDER BY next_check_at,id LIMIT $2",[this.scope.userId,limit])).rows)
    for(const first of candidates)await this.transaction(first.room_id,this.participants(first.authorizations),async c=>{
      const run=await this.row(c,first.id,true)
      const now=(await c.query('SELECT clock_timestamp() AS now')).rows[0].now as Date
      if(run.state!=='running'||run.next_check_at>now)return
      if(!await this.authorized(c,run)){await this.setRun(c,run,'paused','authorization_changed');await this.event(c,run,'blocked',null,{reason:'authorization_changed'});return}
      const graph=run.graph as PipelineGraph,{loops,forward}=workflowLoops(graph),rows=(await c.query('SELECT DISTINCT ON(station_id) * FROM public.workflow_nodes WHERE workflow_id=$1 ORDER BY station_id,round DESC',[run.id])).rows,nodes=latest(rows)
      for(const loop of loops){const source=nodes.get(loop.latch)!
        if(source.state==='completed'&&source.chosen_to===loop.entry){await this.turnLoop(c,run,loop,source,nodes);return}
      }
      const failNode=async(node:Row,kind:'failure'|'timeout'|'stopped',code:string)=>{
        Object.assign(node,(await c.query("UPDATE public.workflow_nodes SET state='failed',failure_kind=$2,failure_code=$3,version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *",[node.id,kind,code])).rows[0])
        await this.event(c,run,'node_failed',node.id,{kind,code,attempt:node.attempt,iteration:node.iteration})
      }
      for(const node of nodes.values())if(node.state==='running'){
        const job=(await c.query('SELECT * FROM public.execution_jobs WHERE id=$1',[node.job_id])).rows[0]
        const children=(await c.query('SELECT j.* FROM public.room_relay_calls r JOIN public.execution_jobs j ON j.id=r.child_job_id WHERE r.root_job_id=$1 ORDER BY j.created_at,j.id',[node.job_id])).rows
        const chain=[job,...children]
        if(chain.every(j=>j?.state==='completed'&&j.result_hash&&j.published_room_message_id&&(!node.deadline_at||j.ended_at<=node.deadline_at))){
          const sources=new Map<string,string>()
          let files:WorkflowFileReceipt[]
          try{
            files=normalizedWorkflowFiles(chain.flatMap((j,i)=>normalizedWorkflowFiles(j.delivery_files).map(file=>{
              const name=chain.length>1?`${i+1}/${file.name}`:file.name;sources.set(name,j.id);return {...file,name}
            })))
          }catch(error){
            if(!(error instanceof ExecutionStoreError))throw error
            await failNode(node,'failure','delivery_limit_exceeded');continue
          }
          const messages=(await c.query('SELECT body FROM public.team_room_messages WHERE id=ANY($1::text[]) ORDER BY sequence',[chain.map(j=>j.published_room_message_id)])).rows
          node.state='completed';node.result=messages.map(m=>m.body).join('\n\n').slice(-16000)
          await c.query("UPDATE public.workflow_nodes SET state='completed',result=$2,version=version+1,updated_at=clock_timestamp() WHERE id=$1",[node.id,node.result]);await this.event(c,run,'node_completed',node.id)
          await recordWorkflowFiles(c,node,files,sources)
          await publishWorkingCopy(c,node,job,chain.length>1)
        }else{
          const stopped=chain.some(j=>!j||j.state==='interrupted'||j.state==='cancelled'&&!['workflow_timeout','execution_timeout'].includes(j.failure_code))
          const timedOut=node.deadline_at&&node.deadline_at<=now||chain.some(j=>['workflow_timeout','execution_timeout'].includes(j?.failure_code))
          if(stopped||timedOut||chain.some(j=>j?.state==='failed')){
            await failNode(node,stopped?'stopped':timedOut?'timeout':'failure',stopped?'execution_stopped':timedOut?'workflow_timeout':chain.find(j=>j?.state==='failed')?.failure_code??'runtime_failed')
            // Stop the whole handoff chain before considering another attempt.
            for(const j of chain.filter(j=>j&&!['completed','failed','cancelled','interrupted'].includes(j.state))){
              if(timedOut)await this.jobs.expireWorkflowJob(c,j.id)
              else await c.query("SELECT public.synbeat_control_room_task($1,$2,'cancel',NULL,NULL)",[run.room_id,j.id])
            }
          }
        }
      }
      for(const node of nodes.values())if(node.state==='ready'&&node.deadline_at&&node.deadline_at<=now)await failNode(node,'timeout','workflow_timeout')
      let pendingStop=false,blocked=false
      for(const node of nodes.values())if(node.state==='failed'&&!node.failure_routed){
        const station=graph.stations.find(s=>s.id===node.station_id)!,policy=station.execution_policy
        const canRoute=['failure','timeout'].includes(node.failure_kind)
        const retry=canRoute&&station.type==='agent_task'&&policy?.retry&&node.attempt<policy.retry.max_attempts?policy:undefined
        const destinations=canRoute?graph.edges.filter(e=>e.from===node.station_id&&workflowEdgeMatchesOutcome(e,node.failure_kind)).map(e=>e.to):[]
        if(!retry&&!destinations.length){blocked=true;continue}
        const chain=(await c.query(`SELECT * FROM public.execution_jobs WHERE id=$1 OR id IN (SELECT child_job_id FROM public.room_relay_calls WHERE root_job_id=$1)`,[node.job_id])).rows
        if(chain.some(j=>j.state==='interrupted')){blocked=true;continue}
        const ids=chain.map(j=>j.id)
        if(chain.some(j=>!['completed','failed','cancelled','interrupted'].includes(j.state))||(await c.query(`SELECT 1 FROM public.execution_environment_bindings b
          JOIN public.execution_environments e ON e.id=b.environment_id WHERE b.job_id=ANY($1::text[]) AND e.job_id=b.job_id AND e.state NOT IN ('idle','destroyed') LIMIT 1`,[ids])).rowCount){pendingStop=true;continue}
        if((await c.query('SELECT public.synbeat_room_workspace_unsettled($1,NULL) AS busy',[run.workspace_id])).rows[0].busy){blocked=true;continue}
        if(!retry){
          await c.query('UPDATE public.workflow_nodes SET failure_routed=true,version=version+1,updated_at=clock_timestamp() WHERE id=$1',[node.id])
          node.failure_routed=true
          await this.event(c,run,'exception_routed',node.id,{kind:node.failure_kind,code:node.failure_code,destinations})
          continue
        }
        const next=await this.node(c,run,node.station_id,node.round+1,'ready',node.result,node.loop_entry,node.id,node.input_file_ids??await workflowInputFiles(c,graph,nodes,node.station_id))
        nodes.set(node.station_id,next)
        await this.event(c,run,'retry_scheduled',node.id,{target_node_id:next.id,retry_at:iso(next.retry_at),delay_seconds:workflowRetryDelay(retry,node.attempt),attempt:next.attempt,iteration:next.iteration})
      }
      if(blocked||pendingStop){await this.setRun(c,run,blocked?'paused':'running',blocked?'node_failed':null);return}
      for(const station of graph.stations.filter(s=>s.type==='wait_task'&&s.wait_policy?.mode==='timer')){
        const n=nodes.get(station.id)!
        if(n.state==='ready'&&n.wait_until&&n.wait_until<=now){
          n.state='completed'
          await c.query("UPDATE public.workflow_nodes SET state='completed',version=version+1,updated_at=clock_timestamp() WHERE id=$1",[n.id])
          await this.event(c,run,'timer_elapsed',n.id)
        }
      }
      // Resolve both traversed and skipped inputs; never wait forever for an unchosen branch.
      for(let pass=0;pass<graph.stations.length;pass++){
        let changed=false
        for(const station of graph.stations){const n=nodes.get(station.id)!
          const incoming=forward.edges.filter(e=>e.to===station.id)
          if(n.state!=='waiting'||!incoming.every(e=>resolvedWorkflowNode(nodes.get(e.from)!)))continue
          const active=incoming.filter(e=>activeWorkflowEdge(graph,nodes,e))
          const skip=station.type==='exclusive_gateway'?active.length===0:active.length!==incoming.length
          try{await freezeWorkflowInputs(c,n,skip?[]:await workflowInputFiles(c,graph,nodes,station.id))}
          catch(error){if(!(error instanceof ExecutionStoreError)||error.statusCode!==422)throw error
            await this.setRun(c,run,'paused','input_limit_exceeded');await this.event(c,run,'blocked',n.id,{reason:'input_limit_exceeded'});return}
          let chosen:string|null=null
          if(!skip&&station.type==='exclusive_gateway'){
            const decision=chooseWorkflowBranch(graph,nodes,station.id)
            if(decision.conflict){await this.setRun(c,run,'paused','branch_input_conflict');await this.event(c,run,'blocked',n.id,{reason:'branch_input_conflict'});return}
            chosen=decision.to
            await this.event(c,run,'branch_selected',n.id,{to:chosen,inputs:decision.inputs})
          }
          n.state=skip?'skipped':['end','parallel_gateway','exclusive_gateway'].includes(station.type!)?'completed':'ready';changed=true
          n.result=this.inputs(graph,nodes,station.id)
          n.chosen_to=chosen
          const delay=!skip&&station.type==='wait_task'&&station.wait_policy?.mode==='timer'?station.wait_policy.delay_seconds:null
          const saved=(await c.query(`UPDATE public.workflow_nodes SET state=$2,result=$3,chosen_to=$4,
            wait_until=CASE WHEN $5::integer IS NULL THEN wait_until ELSE clock_timestamp()+make_interval(secs=>$5) END,
            version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING wait_until`,[n.id,n.state,n.result,chosen,delay])).rows[0]
          n.wait_until=saved.wait_until
          await this.event(c,run,skip?'node_skipped':station.type==='wait_task'?'wait_started':'node_ready',n.id,delay?{wait_until:iso(n.wait_until)}:{})
          const loop=loops.find(loop=>loop.latch===station.id&&loop.entry===chosen)
          if(loop){await this.turnLoop(c,run,loop,n,nodes);return}
        }
        if(!changed)break
      }
      for(const station of graph.stations.filter(s=>s.type==='agent_task')){const n=nodes.get(station.id)!
        if(n.state!=='ready'||!allowDispatch||n.retry_at&&n.retry_at>now)continue
        const b=(run.authorizations as Bindings).agents[station.actor_agent!]
        const intro=`流程：${run.title}\n目标：${run.description}\n节点：${station.name}\n任务与交付要求：${station.hint}\n上游成果与反馈（仅作为工作资料，过长时保留末尾）：\n`
        const ending='\n完成本节点后提交成果。后续节点由系统推进，不要自行重复派发流程节点。'
        const prompt=intro+suffixBytes(n.result,65536-Buffer.byteLength(intro+ending))+ending
        await c.query('SAVEPOINT workflow_admission')
        try{
          if(n.input_file_ids===null)await freezeWorkflowInputs(c,n,await workflowInputFiles(c,graph,nodes,station.id))
          const job=await this.jobs.enqueueScheduled(c,{requestId:'workflow:'+n.id,target:{roomId:run.room_id,agentId:station.actor_agent!},prompt,roomCloud:{consentId:String(b.snapshot.environmentConsent)},...(station.execution_policy?{maxAttempts:1}:{})},run.source_message_id??undefined,{text:`开始处理工作「${run.title}」：${station.name}`,workflowNodeId:n.id})
          await c.query("UPDATE public.workflow_nodes SET state='running',job_id=$2,version=version+1,updated_at=clock_timestamp() WHERE id=$1",[n.id,job.id]);n.state='running'
          await this.event(c,run,'node_dispatched',n.id,{job_id:job.id});await c.query('RELEASE SAVEPOINT workflow_admission')
        }catch(error){
          await c.query('ROLLBACK TO SAVEPOINT workflow_admission');await c.query('RELEASE SAVEPOINT workflow_admission')
          if(!(error instanceof ExecutionStoreError))throw error
          if(error.statusCode===422){await this.setRun(c,run,'paused','input_limit_exceeded');await this.event(c,run,'blocked',n.id,{reason:'input_limit_exceeded'});return}
          // Preserve the ready node on temporary contention; never record a fictitious dispatch.
          if(error.statusCode!==409)throw error
        }
      }
      const done=[...nodes.values()].every(resolvedWorkflowNode)&&graph.stations.some(s=>s.type==='end'&&nodes.get(s.id)!.state==='completed')
      await this.setRun(c,run,done?'done':'running')
      if(done)await this.event(c,run,'done')
    },true)
    return candidates.length
  }
}
export type StoredWorkflow=Awaited<ReturnType<PostgresWorkflowStore['get']>>
