import type {PipelineGraph} from '../../engine/graph.js'
import {activeWorkflowEdge} from './workflowBranching.js'
import type {PoolClient} from 'pg'
import {createHash} from 'node:crypto'
import {normalizedWorkflowFiles} from './workflowFiles.js'
import {ExecutionStoreError} from './executions.js'

/** Resolve only active predecessors. Frozen manifests stop traversal across later rounds. */
export async function workflowInputFiles(c:PoolClient,graph:PipelineGraph,nodes:Map<string,Record<string,any>>,station:string){
  const seen=new Set<string>(),ids=new Set<string>()
  const collect=async(id:string)=>{
    if(seen.has(id))return;seen.add(id)
    const node=nodes.get(id);if(node?.state!=='completed'&&!node?.failure_routed)return
    const files=(await c.query('SELECT id FROM public.workflow_delivery_files WHERE node_id=$1 ORDER BY ordinal',[node.id])).rows
    if(files.length){for(const file of files)ids.add(file.id);return}
    if(node.input_file_ids!==null&&node.input_file_ids!==undefined){for(const file of node.input_file_ids)ids.add(file);return}
    // Legacy completed nodes have no frozen manifest. Resolve their active path once.
    for(const edge of graph.edges.filter(e=>e.to===id&&activeWorkflowEdge(graph,nodes,e)))await collect(edge.from)
  }
  for(const edge of graph.edges.filter(e=>e.to===station&&activeWorkflowEdge(graph,nodes,e)))await collect(edge.from)
  return [...ids].sort()
}
export async function freezeWorkflowInputs(c:PoolClient,node:Record<string,any>,ids:string[]){
  const unique=[...new Set(ids)].sort()
  await workflowFileReceipts(c,unique)
  if((await c.query('UPDATE public.workflow_nodes SET input_file_ids=$2::text[] WHERE id=$1',[node.id,unique])).rowCount!==1)
    throw new ExecutionStoreError(409,'节点状态或输入权限已变化。')
  node.input_file_ids=unique
}
export async function workflowFileReceipts(c:PoolClient,ids:string[]){
  if(ids.length>100)throw new ExecutionStoreError(422,'上游输入文件超过 100 个，请拆分流程。')
  if(!ids.length)return []
  const rows=(await c.query(`SELECT f.id,f.node_id,f.name,f.blob_ref,f.sha256,f.size FROM public.workflow_delivery_files f
    WHERE f.id=ANY($1::text[]) ORDER BY f.id`,[ids])).rows
  if(rows.length!==ids.length)throw new ExecutionStoreError(409,'上游文件快照不可用。')
  // A stable activation prefix disambiguates parallel producers and repeated station names.
  return normalizedWorkflowFiles(rows.map(f=>({name:f.node_id+'/'+f.name,ref:f.blob_ref,sha256:f.sha256,size:f.size})))
}
export async function workflowJobInputs(c:PoolClient,jobId:string){
  const node=(await c.query(`SELECT n.id,n.input_file_ids,EXISTS(SELECT 1 FROM jsonb_array_elements(w.graph->'stations') s WHERE s->>'id'=n.station_id AND s ? 'working_files') AS working_copy FROM public.workflow_nodes n JOIN public.workflow_runs w ON w.id=n.workflow_id WHERE n.job_id=$1
    OR n.job_id=(SELECT root_job_id FROM public.room_relay_calls WHERE child_job_id=$1)`,[jobId])).rows[0]
  const files=await workflowFileReceipts(c,node?.input_file_ids??[])
  return {nodeId:node?.id as string|undefined,workingCopy:Boolean(node?.working_copy),files,digest:files.length?createHash('sha256').update(JSON.stringify([node.id,files])).digest('hex'):undefined}
}

/** Share the same resolved upstream context between agent nodes and private human delegates. */
export function workflowInputText(graph:PipelineGraph,nodes:Map<string,Record<string,any>>,station:string):string {
  const seen=new Set<string>(),parts:string[]=[]
  const collect=(id:string)=>{if(seen.has(id))return;seen.add(id);const s=graph.stations.find(s=>s.id===id)!,n=nodes.get(id)!
    if(n.failure_routed){parts.push(`${s.name}：${n.failure_kind==='timeout'?'超时':'失败'}（${n.failure_code}）`);return}
    if(n.state!=='completed')return
    if(['agent_task','human_task','approval_task'].includes(s.type!)){parts.push(s.name+'：\n'+n.result+(Object.keys(n.form_data??{}).length?'\n表单：'+JSON.stringify(n.form_data):''));return}
    graph.edges.filter(e=>e.to===id&&activeWorkflowEdge(graph,nodes,e)).forEach(e=>collect(e.from))}
  graph.edges.filter(e=>e.to===station&&activeWorkflowEdge(graph,nodes,e)).forEach(e=>collect(e.from))
  return parts.join('\n\n').slice(-16000)
}
