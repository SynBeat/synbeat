import {createHash,randomUUID} from 'node:crypto'
import type {PoolClient} from 'pg'
import {ExecutionStoreError,type ExecutionAuthorizationContext} from './executions.js'
import {changeSetPath,type ChangeSetBase} from './workChangeSets.js'
import {workflowFileLimits,normalizedWorkflowFiles} from './workflowFiles.js'
import type {WorkspaceFileContext} from './workspaceFiles.js'

interface WorkingCopySelection {node_id:string;workflow_id:string;paths:string[];context:WorkspaceFileContext}

export function workingCopyPaths(value:unknown):string[]{
  if(!Array.isArray(value)||!value.length||value.length>100)throw new ExecutionStoreError(422,'请选择 1–100 个需要编辑的群文件。')
  const paths=value.map(path=>changeSetPath(path)).sort(),names=new Set(paths.map(p=>p.toLowerCase()))
  if(names.size!==paths.length||paths.some(p=>p.split('/').length>30||/[?*\[\]]/.test(p)||p.split('/').some(s=>s.startsWith('.'))||p.split('/').slice(0,-1).some((_,i)=>names.has(p.split('/').slice(0,i+1).join('/').toLowerCase()))))
    throw new ExecutionStoreError(422,'工作副本不能包含隐藏文件、重名路径或文件与目录冲突。')
  return paths
}
/** Read only the direct node's selection; handoff children do not inherit a
 * second mutable copy of the same source or propose competing automatic merges. */
export async function workingCopySelection(c:PoolClient,context:ExecutionAuthorizationContext):Promise<WorkingCopySelection|null>{
  const row=(await c.query(`SELECT n.id AS node_id,n.workflow_id,n.workspace_id,s.user_id AS owner_user_id,s.name,s.status,
    station->'working_files' AS paths FROM public.workflow_nodes n JOIN public.workflow_runs w ON w.id=n.workflow_id
    JOIN public.workspaces s ON s.id=n.workspace_id,LATERAL jsonb_array_elements(w.graph->'stations') station
    WHERE n.job_id=$1 AND station->>'id'=n.station_id AND n.state='running' AND w.state IN('running','paused')
      AND (n.deadline_at IS NULL OR n.deadline_at>clock_timestamp())`,[context.jobId])).rows[0]
  if(!row?.paths)return null
  if(context.environment?.readOnly||row.status!=='active')throw new ExecutionStoreError(409,'编辑群文件需要可写的执行授权。')
  return {node_id:row.node_id,workflow_id:row.workflow_id,paths:workingCopyPaths(row.paths),context:{organizationId:context.organizationId,workspaceId:row.workspace_id as string,
    ownerUserId:row.owner_user_id as number,visibility:'members' as const,name:row.name as string,archived:false}}
}
/** Trusted receipts only. The caller holds the current attempt authorization. */
export async function saveWorkingCopy(c:PoolClient,context:ExecutionAuthorizationContext,selection:NonNullable<Awaited<ReturnType<typeof workingCopySelection>>>,bases:ChangeSetBase[]){
  if(bases.length>100||new Set(bases.map(b=>b.path)).size!==bases.length||bases.reduce((n,b)=>n+b.size,0)>workflowFileLimits.total||bases.some(b=>!selection.paths.includes(b.path)||!/^work-changeset\/[a-f0-9]{24,64}[.]bin$/.test(b.ref)||!/^[a-f0-9]{64}$/.test(b.sha256)||!Number.isSafeInteger(b.size)||b.size<0||b.size>workflowFileLimits.file))throw new ExecutionStoreError(422,'工作副本原稿无效。')
  await c.query(`INSERT INTO public.execution_working_copies(job_id,attempt,organization_id,user_id,workspace_id,workflow_id,node_id)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,[context.jobId,context.attempt,context.organizationId,context.userId,context.workspaceId,selection.workflow_id,selection.node_id])
  for(const [ordinal,path] of selection.paths.entries()){
    const base=bases.find(b=>b.path===path)
    await c.query(`INSERT INTO public.execution_working_copy_files(organization_id,user_id,job_id,attempt,ordinal,path,base_ref,base_sha256,base_size)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[context.organizationId,context.userId,context.jobId,context.attempt,ordinal,path,base?.ref??null,base?.sha256??null,base?.size??null])
  }
  await c.query("UPDATE public.execution_working_copies SET status='ready' WHERE job_id=$1 AND attempt=$2",[context.jobId,context.attempt])
}
/** Same SQL commit as node completion and delivery publication. Only selected
 * paths become proposals; an absent selected file records a deletion. */
export async function publishWorkingCopy(c:PoolClient,node:Record<string,any>,job:Record<string,any>,hasHandoffs:boolean){
  const baseline=(await c.query(`SELECT f.* FROM public.execution_working_copy_files f JOIN public.execution_working_copies b USING(job_id,attempt)
    WHERE f.job_id=$1 AND f.attempt=$2 AND b.status='ready' AND b.node_id=$3 ORDER BY f.ordinal`,[job.id,job.attempt,node.id])).rows
  if(!baseline.length)return
  const outputs=normalizedWorkflowFiles(job.delivery_files),changes=baseline.filter(b=>(outputs.find(f=>f.name===b.path)?.sha256??null)!==b.base_sha256)
  if(!changes.length)return
  const deliveries=(await c.query('SELECT id,name FROM public.workflow_delivery_files WHERE node_id=$1 AND source_job_id=$2',[node.id,job.id])).rows
  const id=randomUUID(),request='working-copy-'+job.id+'-'+job.attempt,hash=createHash('sha256').update(JSON.stringify([baseline,outputs])).digest('hex')
  await c.query(`INSERT INTO public.work_change_sets(id,organization_id,workspace_id,workflow_id,user_id,request_id,payload_hash,summary)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[id,node.organization_id,node.workspace_id,node.workflow_id,node.user_id,request,hash,'智能体工作副本的文件变化，等待审核后合入群目录。'])
  for(const [ordinal,b] of changes.entries()){
    const proposed=outputs.find(f=>f.name===b.path),delivery=proposed?deliveries.find(d=>d.name===(hasHandoffs?'1/':'')+b.path):null
    if(proposed&&!delivery)throw new Error('Working-copy delivery was not recorded.')
    await c.query(`INSERT INTO public.work_change_set_files(id,organization_id,workspace_id,workflow_id,change_set_id,ordinal,target_path,delivery_file_id,base_ref,base_sha256,base_size)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[randomUUID(),node.organization_id,node.workspace_id,node.workflow_id,id,ordinal,b.path,delivery?.id??null,b.base_ref,b.base_sha256,b.base_size])
  }
  await c.query("UPDATE public.work_change_sets SET status='pending_review' WHERE id=$1",[id])
}
