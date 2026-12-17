import type {PoolClient} from 'pg'
import type {Station} from '../../engine/graph.js'
import {ExecutionStoreError} from './executions.js'

type Row=Record<string,any>
export const workflowReviewers=(station:Station):string[]=>station.type==='approval_task'?station.approval_policy?.approvers??[station.actor_user!]:[]
export const workflowHumanNames=(station:Station):string[]=>station.type==='approval_task'?workflowReviewers(station):
  station.type==='human_task'||station.type==='wait_task'&&station.wait_policy?.mode==='manual'?[station.actor_user!]:[]
/** No form/comment bodies in list projections; full decisions are loaded on demand. */
export async function loadWorkflowReviews(c:PoolClient,nodes:Row[],actor:number){
  if(!nodes.length)return
  const rows=(await c.query(`SELECT node_id,reviewer_user_id,reviewer_name,decision,created_at FROM public.workflow_reviews WHERE node_id=ANY($1::text[])`,[nodes.map(n=>n.id)])).rows
  const byNode=new Map<string,Row[]>();for(const row of rows){const group=byNode.get(row.node_id)??[];group.push(row);byNode.set(row.node_id,group)}
  for(const node of nodes){node.reviews=byNode.get(node.id)??[];node.reviewed_by_me=node.reviews.some((r:Row)=>r.reviewer_user_id===actor)}
}
export function workflowReviewSummary(station:Station,node:Row){
  if(station.type!=='approval_task')return null
  const names=workflowReviewers(station),rows:Row[]=node.reviews??[],mode=station.approval_policy?.mode??'any'
  return {mode,required:mode==='all'?names.length:1,approved:rows.filter(r=>r.decision==='approved').length,legacy_completed:node.state==='completed'&&rows.length===0,
    form_source:mode==='all'?station.actor_user!:rows.find(r=>r.decision==='approved')?.reviewer_name??null,
    reviewers:names.map(name=>{const r=rows.find(r=>r.reviewer_name===name);return {name,decision:r?.decision as 'approved'|'rejected'|undefined??null,decided_at:r?.created_at.toISOString()??null}})}
}
export async function recordWorkflowReview(c:PoolClient,run:Row,node:Row,station:Station,actor:number,decision:'approved'|'rejected',message:string,form:Record<string,string|number>){
  if((await c.query('SELECT 1 FROM public.workflow_reviews WHERE node_id=$1 AND reviewer_user_id=$2',[node.id,actor])).rowCount)throw new ExecutionStoreError(409,'你已提交本轮验收意见。')
  const name=(await c.query('SELECT username FROM public.users WHERE id=$1',[actor])).rows[0].username as string
  await c.query(`INSERT INTO public.workflow_reviews(organization_id,workspace_id,workflow_id,node_id,reviewer_user_id,reviewer_name,node_version,decision,message,form_data)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,[run.organization_id,run.workspace_id,run.id,node.id,actor,name,node.version,decision,message,JSON.stringify(form)])
  const rows=(await c.query('SELECT * FROM public.workflow_reviews WHERE node_id=$1',[node.id])).rows
  const names=workflowReviewers(station),all=station.approval_policy?.mode==='all',complete=decision==='rejected'||!all||rows.filter(r=>r.decision==='approved').length===names.length
  const canonical=all?rows.find(r=>r.reviewer_name===station.actor_user):rows.find(r=>r.decision==='approved')
  const result=names.length===1?message:names.map(name=>rows.find(r=>r.reviewer_name===name)).filter(Boolean).map(r=>r!.reviewer_name+'：'+r!.message).join('\n\n').slice(0,16000)
  return {complete,result:decision==='rejected'?message:result,form:decision==='rejected'?{}:canonical?.form_data??{}}
}
