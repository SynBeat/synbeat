import {createHash,randomUUID} from 'node:crypto'
import type {PoolClient} from 'pg'
import {PostgresDatabase,type TenantScope} from './client.js'
import {ExecutionStoreError} from './executions.js'
import {workflowFileName,workflowFileLimits,type WorkflowFileReceipt} from './workflowFiles.js'
import type {WorkspaceFileContext} from './workspaceFiles.js'

type Row=Record<string,any>
export interface WorkChangeSetInput {request_id:string;summary:string;files:Array<{delivery_file_id:string|null;target_path:string}>}
export interface ChangeSetBase {path:string;ref:string;sha256:string;size:number}
export interface ChangeSetFile {id:string;path:string;deliveryId:string|null;base:WorkflowFileReceipt|null;proposed:WorkflowFileReceipt|null}
export interface ChangeSetView {
  id:string;work_item_id:string;workspace_id:string;run_id:string;status:string;version:number;summary:string;can_review:boolean;
  created_at:string;updated_at:string;reviewed_by:string|null;review_reason:string|null;rollback_reason:string|null;
  files:Array<{id:string;target_path:string;delivery_file_id:string|null;change:'add'|'update'|'delete';base_sha256:string|null;sha256:string|null;size:number}>;
}
const missing=()=>new ExecutionStoreError(404,'工作或交付变更集不存在，或已无权访问。')
const conflict=(message='变更集已变化，请刷新后重试。')=>new ExecutionStoreError(409,message)
const invalid=()=>new ExecutionStoreError(422,'交付变更参数无效。')
export function changeSetPath(value:string){
  const path=workflowFileName(value)
  if(path.split('/').length>32||path.split('/').some(p=>['.git','.synbeat','.synbeat-task-space.json'].includes(p.toLowerCase())))throw invalid()
  return path
}
function normalized(input:WorkChangeSetInput){
  if(!input||!/^[a-zA-Z0-9_-]{16,100}$/.test(input.request_id)||typeof input.summary!=='string'||input.summary.length>4000||input.summary.includes('\0')||!Array.isArray(input.files)||!input.files.length||input.files.length>100)throw invalid()
  const files=input.files.map(f=>{
    if(!f||f.delivery_file_id!==null&&(typeof f.delivery_file_id!=='string'||!f.delivery_file_id||f.delivery_file_id.length>200))throw invalid()
    return {delivery_file_id:f.delivery_file_id,target_path:changeSetPath(f.target_path)}
  }).sort((a,b)=>a.target_path<b.target_path?-1:1)
  const names=new Set(files.map(f=>f.target_path.toLowerCase()))
  if(names.size!==files.length||files.some(f=>f.target_path.split('/').slice(0,-1).some((_,i)=>names.has(f.target_path.split('/').slice(0,i+1).join('/').toLowerCase()))))throw invalid()
  return {...input,summary:input.summary.trim(),files}
}
const digest=(input:WorkChangeSetInput)=>createHash('sha256').update(JSON.stringify([input.summary,input.files])).digest('hex')
const fileSelection=`SELECT f.*,d.name,d.blob_ref,d.sha256,d.size FROM public.work_change_set_files f
  LEFT JOIN public.workflow_delivery_files d ON d.id=f.delivery_file_id`
const fileRows=fileSelection+' WHERE f.change_set_id=$1 ORDER BY f.ordinal'
const receipts=(rows:Row[]):ChangeSetFile[]=>rows.map(f=>({id:f.id,path:f.target_path,deliveryId:f.delivery_file_id,
  base:f.base_ref?{name:f.target_path,ref:f.base_ref,sha256:f.base_sha256,size:f.base_size}:null,
  proposed:f.delivery_file_id?{name:f.target_path,ref:f.blob_ref,sha256:f.sha256,size:f.size}:null}))

/** SQL owns the manifest, review and recovery intent. Byte IO is supplied only
 * by the trusted service, with external blob IO outside transactions. */
export class PostgresWorkChangeSetStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope})}
  private async access(c:PoolClient,work:string,write:boolean){
    await c.query('SELECT public.synbeat_lock_collaboration_users($1::integer[])',[[this.scope.userId]])
    const read=()=>c.query(`SELECT i.id AS work_item_id,w.id AS workflow_id,w.workspace_id,w.room_id,s.user_id,s.name,s.status,m.version AS membership_version,
      public.synbeat_workspace_access(w.workspace_id,'write') AS writable FROM public.work_items i
      JOIN public.workflow_runs w ON w.id=i.workflow_id JOIN public.team_rooms r ON r.id=w.room_id JOIN public.workspaces s ON s.id=w.workspace_id
      JOIN public.workspace_members m ON m.workspace_id=s.id AND m.user_id=$2 AND m.status='active' WHERE i.id=$1`,[work,this.scope.userId])
    let row=(await read()).rows[0];if(!row)throw missing()
    await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1937337955))',[this.scope.organizationId+':'+row.workspace_id])
    row=(await read()).rows[0];if(!row)throw missing()
    if(write&&(!row.writable||row.status!=='active'))throw conflict('需要未归档群空间的写入权限。')
    return row
  }
  private context(run:Row):WorkspaceFileContext{return {organizationId:this.scope.organizationId,workspaceId:run.workspace_id,ownerUserId:run.user_id,visibility:'members',name:run.name,archived:run.status!=='active'}}
  private async fence(c:PoolClient,run:Row,except:string|null=null){
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337959))',[this.scope.organizationId+':workspace:'+run.workspace_id])
    if((await c.query('SELECT public.synbeat_change_set_fence_busy($1,$2) AS busy',[run.workspace_id,except])).rows[0].busy)
      throw conflict('群目录正在被执行环境占用，或有尚未完成的文件合入；请先停止执行或恢复该合入。')
  }
  private sync<T>(work:()=>T):T {const value=work();if(value&&typeof(value as any).then==='function')throw new Error('Change-set filesystem work must be synchronous and bounded.');return value}
  private async view(c:PoolClient,row:Row,run:Row,storedFiles?:ChangeSetFile[],reviewerName?:string|null):Promise<ChangeSetView>{
    const files=storedFiles??receipts((await c.query(fileRows,[row.id])).rows)
    const reviewer=reviewerName!==undefined?reviewerName:row.reviewed_by?(await c.query('SELECT username FROM public.users WHERE id=$1',[row.reviewed_by])).rows[0]?.username??null:null
    return {id:row.id,work_item_id:run.work_item_id,workspace_id:row.workspace_id,run_id:row.workflow_id,status:row.status,version:row.version,summary:row.summary,
      can_review:run.writable&&run.status==='active',created_at:row.created_at.toISOString(),updated_at:row.updated_at.toISOString(),reviewed_by:reviewer,review_reason:row.review_reason,rollback_reason:row.rollback_reason,
      files:files.map(f=>({id:f.id,target_path:f.path,delivery_file_id:f.deliveryId,change:!f.proposed?'delete':f.base?'update':'add',base_sha256:f.base?.sha256??null,sha256:f.proposed?.sha256??null,size:f.proposed?.size??0}))}
  }
  private forSet<T>(id:string,write:boolean,work:(c:PoolClient,row:Row,run:Row)=>Promise<T>){
    return this.database.withScope(this.scope,async c=>{
      const link=(await c.query('SELECT i.id FROM public.work_change_sets s JOIN public.work_items i ON i.workflow_id=s.workflow_id WHERE s.id=$1',[id])).rows[0]
      if(!link)throw missing()
      const run=await this.access(c,link.id,write),row=(await c.query('SELECT * FROM public.work_change_sets WHERE id=$1',[id])).rows[0]
      if(!row)throw missing();return work(c,row,run)
    })
  }
  async list(work:string,before?:string){return this.database.withScope(this.scope,async c=>{
    const run=await this.access(c,work,false)
    let cursor:Row|undefined
    if(before){cursor=(await c.query('SELECT created_at,id FROM public.work_change_sets WHERE workflow_id=$1 AND id=$2',[run.workflow_id,before])).rows[0];if(!cursor)throw missing()}
    // Compare the database timestamp itself: JavaScript Date truncates microseconds.
    const rows=(await c.query(`SELECT s.*,u.username AS reviewer_name FROM public.work_change_sets s LEFT JOIN public.users u ON u.id=s.reviewed_by
      WHERE s.workflow_id=$1 AND ($2::text IS NULL OR
      (s.created_at,s.id)<(SELECT created_at,id FROM public.work_change_sets WHERE workflow_id=$1 AND id=$2))
      ORDER BY s.created_at DESC,s.id DESC LIMIT 21`,[run.workflow_id,cursor?.id??null])).rows
    const selected=rows.slice(0,20),files=selected.length?(await c.query(fileSelection+' WHERE f.change_set_id=ANY($1::text[]) ORDER BY f.change_set_id,f.ordinal',[selected.map(r=>r.id)])).rows:[]
    const items:ChangeSetView[]=[];for(const row of selected)items.push(await this.view(c,row,run,receipts(files.filter(f=>f.change_set_id===row.id)),row.reviewer_name))
    return {items,can_review:run.writable&&run.status==='active',next_before:rows.length>20?items.at(-1)!.id:null}
  })}
  get(id:string){return this.forSet(id,false,(c,row,run)=>this.view(c,row,run))}
  files(id:string){return this.forSet(id,false,async(c,row,run)=>({workspaceId:run.workspace_id,files:receipts((await c.query(fileRows,[id])).rows),view:await this.view(c,row,run)}))}
  async prepare(work:string,raw:WorkChangeSetInput){
    const input=normalized(raw),hash=digest(input)
    return this.database.withScope(this.scope,async c=>{
      const run=await this.access(c,work,true)
      const old=(await c.query('SELECT * FROM public.work_change_sets WHERE workflow_id=$1 AND user_id=$2 AND request_id=$3',[run.workflow_id,this.scope.userId,input.request_id])).rows[0]
      if(old){if(old.payload_hash!==hash)throw conflict('同一次收集请求不能更换文件或说明。');return {input,existing:await this.view(c,old,run),workspaceId:run.workspace_id as string,membershipVersion:run.membership_version as number}}
      const ids=input.files.flatMap(f=>f.delivery_file_id?[f.delivery_file_id]:[])
      const found=(await c.query('SELECT id,size FROM public.workflow_delivery_files WHERE workflow_id=$1 AND id=ANY($2::text[])',[run.workflow_id,ids])).rows
      if(ids.some(id=>!found.some(f=>f.id===id)))throw missing()
      if(input.files.reduce((n,f)=>n+(found.find(row=>row.id===f.delivery_file_id)?.size??0),0)>workflowFileLimits.total)throw invalid()
      return {input,existing:null,workspaceId:run.workspace_id as string,membershipVersion:run.membership_version as number}
    })
  }
  capture<T>(work:string,membershipVersion:number,read:(context:WorkspaceFileContext)=>T){return this.database.withScope(this.scope,async c=>{
    const run=await this.access(c,work,true);if(run.membership_version!==membershipVersion)throw conflict('成员权限已变化，请重新收集。')
    await this.fence(c,run);return this.sync(()=>read(this.context(run)))
  })}
  async create(work:string,raw:WorkChangeSetInput,bases:ChangeSetBase[],membershipVersion:number){
    const input=normalized(raw),hash=digest(input)
    if(bases.length>100||new Set(bases.map(b=>b.path)).size!==bases.length||bases.reduce((n,b)=>n+b.size,0)>workflowFileLimits.total||bases.some(b=>!input.files.some(f=>f.target_path===b.path)||!/^work-changeset\/[a-f0-9]{24,64}[.]bin$/.test(b.ref)||!/^[a-f0-9]{64}$/.test(b.sha256)||!Number.isSafeInteger(b.size)||b.size<0||b.size>workflowFileLimits.file))throw invalid()
    return this.database.withScope(this.scope,async c=>{
      const run=await this.access(c,work,true)
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337967))',[this.scope.organizationId+':'+run.workflow_id+':'+this.scope.userId+':'+input.request_id])
      const prior=(await c.query('SELECT * FROM public.work_change_sets WHERE workflow_id=$1 AND user_id=$2 AND request_id=$3',[run.workflow_id,this.scope.userId,input.request_id])).rows[0]
      if(prior){if(prior.payload_hash!==hash)throw conflict();return this.view(c,prior,run)}
      if(run.membership_version!==membershipVersion)throw conflict('成员权限已变化，请重新收集。')
      const sources=(await c.query('SELECT * FROM public.workflow_delivery_files WHERE workflow_id=$1 AND id=ANY($2::text[])',[run.workflow_id,input.files.flatMap(f=>f.delivery_file_id?[f.delivery_file_id]:[])])).rows
      if(input.files.some(f=>f.delivery_file_id&&!sources.some(s=>s.id===f.delivery_file_id)))throw missing()
      const selected=input.files.filter(f=>{const base=bases.find(b=>b.path===f.target_path),source=sources.find(s=>s.id===f.delivery_file_id);return source?source.sha256!==base?.sha256:Boolean(base)})
      if(!selected.length)throw conflict('所选文件与群目录一致，没有需要合入的变化。')
      const id=randomUUID()
      await c.query('INSERT INTO public.work_change_sets(id,organization_id,workspace_id,workflow_id,user_id,request_id,payload_hash,summary) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[id,this.scope.organizationId,run.workspace_id,run.workflow_id,this.scope.userId,input.request_id,hash,input.summary])
      for(const [ordinal,f] of selected.entries()){
        const base=bases.find(b=>b.path===f.target_path)
        await c.query(`INSERT INTO public.work_change_set_files(id,organization_id,workspace_id,workflow_id,change_set_id,ordinal,target_path,delivery_file_id,base_ref,base_sha256,base_size)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[randomUUID(),this.scope.organizationId,run.workspace_id,run.workflow_id,id,ordinal,f.target_path,f.delivery_file_id,base?.ref??null,base?.sha256??null,base?.size??null])
      }
      const row=(await c.query("UPDATE public.work_change_sets SET status='pending_review' WHERE id=$1 RETURNING *",[id])).rows[0]
      return this.view(c,row,run)
    })
  }
  reject(id:string,version:number,reason:string){
    if(!reason.trim()||reason.length>4000)throw invalid()
    return this.forSet(id,true,async(c,row,run)=>{
      row=(await c.query('SELECT * FROM public.work_change_sets WHERE id=$1 FOR UPDATE',[id])).rows[0]
      if(row.status==='rejected'&&row.review_reason===reason.trim())return this.view(c,row,run)
      if(row.status!=='pending_review'||row.version!==version)throw conflict()
      row=(await c.query("UPDATE public.work_change_sets SET status='rejected',review_reason=$2 WHERE id=$1 RETURNING *",[id,reason.trim()])).rows[0]
      return this.view(c,row,run)
    })
  }
  /** First commit the intent without touching bytes; ordinary file access is
   * fenced even if this process dies before apply() or loses COMMIT's response. */
  begin(id:string,action:'merge'|'rollback',version:number,reason:string,check:(context:WorkspaceFileContext,files:ChangeSetFile[])=>void){
    if(reason.length>4000||action==='rollback'&&!reason.trim())throw invalid()
    const initial=action==='merge'?'pending_review':'merged',active=action==='merge'?'applying':'rolling_back',done=action==='merge'?'merged':'rolled_back'
    return this.forSet(id,true,async(c,row,run)=>{
      await this.fence(c,run,id)
      row=(await c.query('SELECT * FROM public.work_change_sets WHERE id=$1 FOR UPDATE',[id])).rows[0]
      if(row.status===done||row.status===active)return this.view(c,row,run)
      if(row.status!==initial||row.version!==version)throw conflict()
      const files=receipts((await c.query(fileRows,[id])).rows)
      this.sync(()=>check(this.context(run),files))
      row=(await c.query(`UPDATE public.work_change_sets SET status=$2,${action==='merge'?'review_reason':'rollback_reason'}=$3 WHERE id=$1 RETURNING *`,[id,active,reason.trim()])).rows[0]
      return this.view(c,row,run)
    })
  }
  /** Bounded sync disk writes share the existing SQL resource lock with human
   * IO and sandbox admission. A failed tx leaves the previously committed intent. */
  apply(id:string,action:'merge'|'rollback',write:(context:WorkspaceFileContext,files:ChangeSetFile[])=>void){
    const active=action==='merge'?'applying':'rolling_back',done=action==='merge'?'merged':'rolled_back'
    return this.forSet(id,true,async(c,row,run)=>{
      await this.fence(c,run,id)
      row=(await c.query('SELECT * FROM public.work_change_sets WHERE id=$1 FOR UPDATE',[id])).rows[0]
      if(row.status===done)return this.view(c,row,run)
      if(row.status!==active)throw conflict()
      const files=receipts((await c.query(fileRows,[id])).rows)
      this.sync(()=>write(this.context(run),files))
      row=(await c.query('UPDATE public.work_change_sets SET status=$2 WHERE id=$1 RETURNING *',[id,done])).rows[0]
      return this.view(c,row,run)
    })
  }
}
