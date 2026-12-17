import {randomUUID} from 'node:crypto'
import type {PoolClient} from 'pg'
import type {WorkflowDeliveryFile} from '@synbeat/types'
import {ExecutionStoreError} from './executions.js'

/** Trusted blob receipts, never accepted from a JSON request. */
export interface WorkflowFileReceipt {name:string;ref:string;sha256:string;size:number}
export const workflowFileLimits={count:100,file:20*1024*1024,total:100*1024*1024} as const
export function workflowFileName(value:unknown):string {
  if(typeof value!=='string'||!value||value.length>512||/[\\:\u0000-\u001f\u007f]/.test(value)||value.split('/').some(p=>!p||p==='.'||p==='..'||/[. ]$/.test(p)))
    throw new ExecutionStoreError(422,'文件名称或目录无效。')
  return value.normalize('NFC')
}
export function normalizedWorkflowFiles(files:WorkflowFileReceipt[]=[]){
  return normalizeFiles(files,'work-delivery')
}
/** Immutable group inputs share the same bounds, but a separate blob namespace. */
export function normalizedWorkInputs(files:WorkflowFileReceipt[]=[]){
  return normalizeFiles(files,'work-input')
}
function normalizeFiles(files:WorkflowFileReceipt[],kind:'work-delivery'|'work-input'){
  if(!Array.isArray(files)||files.length>workflowFileLimits.count)throw new ExecutionStoreError(422,'最多选择 100 个文件。')
  const result=files.map(f=>{
    if(!f||!new RegExp('^'+kind+'/[a-f0-9]{24,64}[.]bin$').test(f.ref)||!(/^[a-f0-9]{64}$/).test(f.sha256)||!Number.isSafeInteger(f.size)||f.size<0||f.size>workflowFileLimits.file)
      throw new ExecutionStoreError(422,'文件记录无效。')
    return {name:workflowFileName(f.name),sha256:f.sha256,size:f.size,ref:f.ref}
  }).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)
  if(new Set(result.map(f=>f.name.toLowerCase())).size!==result.length)throw new ExecutionStoreError(422,'文件不能重名，请调整名称或目录。')
  const names=new Set(result.map(f=>f.name.toLowerCase()))
  if(result.some(f=>f.name.split('/').slice(0,-1).some((_,i)=>names.has(f.name.split('/').slice(0,i+1).join('/').toLowerCase()))))
    throw new ExecutionStoreError(422,'文件和目录名称冲突。')
  if(result.reduce((n,f)=>n+f.size,0)>workflowFileLimits.total)throw new ExecutionStoreError(422,'文件合计不能超过 100 MiB。')
  return result
}
export function workflowFileView(row:Record<string,any>):WorkflowDeliveryFile {
  return {id:row.id,node_id:row.node_id,name:row.name,sha256:row.sha256,size:row.size,created_at:row.created_at.toISOString()}
}
export async function loadWorkflowFiles(c:PoolClient,nodes:Record<string,any>[]){
  if(!nodes.length)return
  const rows=(await c.query('SELECT * FROM public.workflow_delivery_files WHERE node_id=ANY($1::text[]) ORDER BY node_id,ordinal',[nodes.map(n=>n.id)])).rows
  const byNode=new Map<string,WorkflowDeliveryFile[]>()
  for(const row of rows){const files=byNode.get(row.node_id)??[];files.push(workflowFileView(row));byNode.set(row.node_id,files)}
  for(const node of nodes)node.files=byNode.get(node.id)??[]
}
export async function recordWorkflowFiles(c:PoolClient,node:Record<string,any>,files:WorkflowFileReceipt[],sources?:Map<string,string>){
  for(const [ordinal,file] of files.entries())await c.query(`INSERT INTO public.workflow_delivery_files
    (id,organization_id,workspace_id,workflow_id,node_id,node_version,user_id,ordinal,name,blob_ref,sha256,size,source_job_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,[randomUUID(),node.organization_id,node.workspace_id,node.workflow_id,node.id,node.version,sources?node.user_id:node.assignee_user_id,ordinal,file.name,file.ref,file.sha256,file.size,sources?.get(file.name)??null])
}
