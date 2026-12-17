import {createHash} from 'node:crypto'
import {z} from 'zod'
import {HttpError} from '@synbeat/core'
import {ExecutionStoreError,PostgresWorkspaceFileAccess,workflowFileName,workflowFileLimits,normalizedWorkflowFiles,
  type WorkflowFileReceipt,type PostgresDatabase,type TenantScope} from '@synbeat/core/postgres'
import type {StoredWorkspaceFilesOptions} from './workspaceFilesStored.js'
import type {BlobBackend} from '../storage/blobStore.js'

export const workflowDeliveryFields={message:z.string().trim().max(16000),form_data:z.unknown().optional(),
  file_paths:z.array(z.string().min(1).max(2048)).max(workflowFileLimits.count).default([]),
  upload_names:z.array(z.string().min(1).max(512)).max(workflowFileLimits.count).default([])}
export const workflowDeliveryMaxBody=(contentType:string|undefined)=>contentType?.split(';')[0].trim().toLowerCase()==='multipart/form-data'?workflowFileLimits.total+1024*1024:256*1024
const invalid=()=>new ExecutionStoreError(422,'交付文件请求无效。')
export function assertHumanDelivery(task:{type:string;to_user:string;node_state:string;version:number},username:string,version:number){
  if(task.type!=='human_task')throw new ExecutionStoreError(409,'请在人工处理节点提交成果；智能体成果由执行系统提交。')
  if(task.to_user!==username)throw new ExecutionStoreError(404,'任务不存在或无权提交。')
  if(task.version!==version&&!(task.node_state==='completed'&&task.version===version+1))
    throw new ExecutionStoreError(409,'任务状态已变化，请刷新查看结果。')
}

/** Only bytes and selected paths cross HTTP; blob receipts are server-generated. */
export async function readWorkflowDelivery<S extends z.AnyZodObject>(request:Request,schema:S):Promise<{body:z.output<S>;uploads:File[]}>{
  let value:unknown,uploads:File[]=[]
  if(request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()==='multipart/form-data'){
    const form=await request.formData(),payload=form.get('payload')
    if(typeof payload!=='string'||form.getAll('payload').length!==1||[...form.keys()].some(k=>!['payload','files'].includes(k))||form.getAll('files').some(f=>!(f instanceof File)))throw invalid()
    if(Buffer.byteLength(payload)>256*1024)throw new HttpError(413,'交付说明和文件清单过大。')
    value=JSON.parse(payload);uploads=form.getAll('files') as File[]
  }else{
    if(!request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase().endsWith('/json'))throw invalid()
    value=await request.json()
  }
  const result=schema.safeParse(value);if(!result.success)throw invalid()
  return {body:result.data,uploads}
}

export async function saveWorkflowDelivery(request:Request,body:{message:string;file_paths:string[];upload_names:string[]},uploads:File[],blobs:BlobBackend,
  source:{database:PostgresDatabase;scope:TenantScope;workspace?:StoredWorkspaceFilesOptions;workspaceId:string;sessionId?:string}){
  if(uploads.length!==body.upload_names.length||uploads.length+body.file_paths.length>workflowFileLimits.count)throw invalid()
  if(!body.message&&!uploads.length&&!body.file_paths.length)throw new ExecutionStoreError(422,'请填写成果说明或选择交付文件。')
  const names=[...body.file_paths,...body.upload_names].map(workflowFileName)
  // Validate duplicate and ancestor collisions before any filesystem/blob IO.
  normalizedWorkflowFiles(names.map(name=>({name,ref:'work-delivery/'+'0'.repeat(64)+'.bin',sha256:'0'.repeat(64),size:0})))
  let total=uploads.reduce((n,f)=>n+f.size,0)
  if(uploads.some(f=>f.size>workflowFileLimits.file)||total>workflowFileLimits.total)throw new ExecutionStoreError(422,'每个文件不能超过 20 MiB，合计不能超过 100 MiB。')
  const selected:Array<{name:string;bytes:Buffer}>=[]
  if(body.file_paths.length){
    const {workspace,scope,workspaceId,sessionId}=source
    if(!workspace)throw new HttpError(503,'工作区文件服务尚未配置。')
    const access=new PostgresWorkspaceFileAccess(source.database,scope)
    await access.inspect(workspaceId,false,sessionId);await workspace.releaseIdle?.(scope.organizationId,workspaceId)
    try{selected.push(...await access.use(workspaceId,'read',context=>body.file_paths.map((path,index)=>{
      request.signal.throwIfAborted()
      const bytes=workspace.files.read(context,path,Math.min(workflowFileLimits.file,workflowFileLimits.total-total))
      total+=bytes.length;return {name:names[index],bytes}
    }),sessionId))}catch(error){
      if(['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code??''))throw new ExecutionStoreError(404,'选中的成果文件已不存在。')
      throw error
    }
  }
  const receipts:WorkflowFileReceipt[]=[]
  const save=async(name:string,bytes:Buffer)=>{
    request.signal.throwIfAborted()
    const stored=await blobs.put('work-delivery','file.bin',bytes),sha256=createHash('sha256').update(bytes).digest('hex')
    if(stored.sha256!==sha256||stored.size!==bytes.length)throw new HttpError(503,'交付文件保存未完成，请重试。')
    receipts.push({name,ref:stored.ref,sha256,size:bytes.length})
  }
  // Failed final authorization can leave unreferenced immutable blobs, never a download grant.
  for(const file of selected)await save(file.name,file.bytes)
  for(const [index,file] of uploads.entries())await save(names[body.file_paths.length+index],Buffer.from(await file.arrayBuffer()))
  request.signal.throwIfAborted();return normalizedWorkflowFiles(receipts)
}
