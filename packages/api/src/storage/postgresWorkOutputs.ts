import {createHash} from 'node:crypto'
import {ExecutionStoreError,PostgresExecutionStore,normalizedWorkflowFiles,workflowFileLimits,workingCopySelection,saveWorkingCopy,type ChangeSetBase,type ExecutionLease,type PostgresDatabase,type TenantScope,type PostgresRuntimePreparationSnapshot,type WorkflowFileReceipt} from '@synbeat/core/postgres'
import type {RuntimeTurnResult} from '@synbeat/types'
import type {PostgresRuntimePreparation} from '../services/postgresExecutionRunner.js'
import type {BlobBackend} from './blobStore.js'
import type {PostgresWorkspaceFiles} from './postgresWorkspaceFiles.js'

const digest=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex')
const outputPath=(job:string,attempt:number)=>'deliveries/'+digest(JSON.stringify([job,attempt]))
const denied=()=>new ExecutionStoreError(409,'文件交付的任务或运行环境已变化。')
type ScopedClient=Parameters<Parameters<PostgresDatabase['withScope']>[1]>[0]
/** An explicitly assigned workflow gets one output directory per leased attempt.
 * Drafts and other workspace files never become deliveries merely by changing. */
export class PostgresWorkOutputs {
  constructor(private readonly database:PostgresDatabase,private readonly files:PostgresWorkspaceFiles,private readonly blobs:BlobBackend,
    private readonly releaseIdle?:(organizationId:string,workspaceId:string)=>Promise<void>){}
  private async assertStopped(c:ScopedClient,context:PostgresRuntimePreparationSnapshot['context']) {
    const resource='working:'+context.workspaceId+':'+context.systemSessionId
    await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1937337959))',[context.organizationId+':'+resource])
    // The function sees durable fences across requesters and workers. An RLS
    // query of this actor's jobs would miss another member's retained writer.
    if((await c.query("SELECT public.synbeat_workspace_fence_busy($1,'read') AS busy",[resource])).rows[0].busy)throw denied()
  }
  async prepare(snapshot:PostgresRuntimePreparationSnapshot,lease:ExecutionLease) {
    if(!snapshot.workflowNode)return ''
    const context=snapshot.context,path=outputPath(context.jobId,context.attempt)
    // A text-only turn may never open tools. Stop earlier retained writers
    // before creating a directory that they could still see in this mount.
    await this.releaseIdle?.(context.organizationId,context.workspaceId)
    const repo=new PostgresExecutionStore(this.database,{organizationId:context.organizationId,userId:context.userId})
    const captured=await repo.withAuthorizedAttempt(lease,async(c,current)=>{
      if(current.jobId!==context.jobId||current.attempt!==context.attempt)throw denied()
      const selection=await workingCopySelection(c,current)
      if(current.environment?.readOnly)return null
      // Same order as sandbox admission: working directory, then shared group.
      await this.assertStopped(c,current)
      if(!selection)return {selection:null,seeds:[]}
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337959))',[context.organizationId+':workspace:'+context.workspaceId])
      if((await c.query("SELECT public.synbeat_workspace_fence_busy($1,'read') AS busy",['workspace:'+context.workspaceId])).rows[0].busy)throw denied()
      let total=0
      const seeds=selection.paths.flatMap(name=>{
        const bytes=this.files.changeSetRead(selection.context,name)
        if(bytes===null)return []
        total+=bytes.length;if(total>workflowFileLimits.total)throw new ExecutionStoreError(422,'工作副本原稿合计不能超过 100 MiB。')
        return [{name,bytes}]
      })
      return {selection,seeds}
    })
    if(!captured)return ''
    const bases:ChangeSetBase[]=[]
    for(const seed of captured.seeds){
      const saved=await this.blobs.put('work-changeset','file.bin',seed.bytes)
      if(saved.size!==seed.bytes.length||saved.sha256!==digest(seed.bytes))throw new Error('Working-copy blob changed during storage.')
      bases.push({path:seed.name,ref:saved.ref,sha256:saved.sha256,size:saved.size})
    }
    await repo.withAuthorizedAttempt(lease,async(c,current)=>{
      const selection=await workingCopySelection(c,current)
      if(JSON.stringify(selection?.paths)!==JSON.stringify(captured.selection?.paths))throw denied()
      await this.assertStopped(c,current)
      if(selection)await saveWorkingCopy(c,current,selection,bases)
      this.files.prepareRoomDelivery(current,path,captured.seeds)
    })
    const editing=captured.selection?` The following group-relative paths are assigned for editing: ${JSON.stringify(captured.selection.paths)}. Existing originals have been copied into this output directory. Edit them here, NEVER in /team. Keep unchanged files in place. Deleting a selected existing file here proposes its deletion; creating a selected missing file proposes an addition. After successful completion the host automatically submits changed selected files for human review against the saved originals; it does not merge them automatically. Other files in this directory are delivered but not automatically proposed for merging. Handoff agents have separate output directories and do not inherit this editable copy.`:''
    return `This is an assigned workflow node. Put only your final deliverable files in /workspace/${path}/, using relative subdirectories as needed. The host snapshots that directory after this turn finishes successfully and publishes it with the node result. Files elsewhere are not delivered. Maximum 100 files, 20 MiB per file, 100 MiB total, including all agents in a handoff chain. Do not copy credentials, caches or unrelated private files. Text-only work does not require a file. Downstream nodes are scheduled by the host.${editing}`
  }
  async collect(scope:TenantScope,input:PostgresRuntimePreparation,reported?:RuntimeTurnResult['workFiles']):Promise<WorkflowFileReceipt[]> {
    input.signal.throwIfAborted()
    if(!input.job.room_id){if(reported?.length)throw denied();return []}
    const context=await new PostgresExecutionStore(this.database,scope).withAuthorizedAttempt(input.lease,async(c,context)=>{
      const node=(await c.query(`SELECT n.state,w.state AS workflow_state,n.deadline_at IS NULL OR n.deadline_at>clock_timestamp() AS live FROM public.workflow_nodes n
        JOIN public.workflow_runs w ON w.id=n.workflow_id WHERE n.job_id=$1
        OR n.job_id=(SELECT root_job_id FROM public.room_relay_calls WHERE child_job_id=$1)`,[context.jobId])).rows[0]
      if(!node){if(reported?.length)throw denied();return null}
      if(node.state!=='running'||!['running','paused'].includes(node.workflow_state)||!node.live)throw denied()
      const selection=await workingCopySelection(c,context)
      if(selection){
        if(reported?.length||!(await c.query("SELECT 1 FROM public.execution_working_copies WHERE job_id=$1 AND attempt=$2 AND status='ready'",[context.jobId,context.attempt])).rowCount)throw denied()
      }
      // Retained/uncertain environments are not proof that background writers
      // stopped. Workflow runs destroy their environment before collecting.
      if(!context.environment?.readOnly)await this.assertStopped(c,context)
      return context
    })
    if(!context)return []
    if(context.environment?.readOnly){if(reported?.length)throw denied();return []}
    // All external IO is outside the SQL transaction. Publication checks the
    // same lease, roster epochs and workflow again after every blob has settled.
    const contents=reported?.length?decodeWorkFiles(reported):this.files.collectRoomDelivery(context,outputPath(context.jobId,context.attempt))
    const proposed=normalizedWorkflowFiles(contents.map(file=>{
      const sha256=digest(file.bytes);return {name:file.name,ref:'work-delivery/'+sha256+'.bin',sha256,size:file.bytes.length}
    }))
    const byName=new Map(contents.map(file=>[file.name.normalize('NFC'),file.bytes])),receipts:WorkflowFileReceipt[]=[]
    for(const file of proposed){
      input.signal.throwIfAborted()
      const stored=await this.blobs.put('work-delivery','file.bin',byName.get(file.name)!)
      if(stored.size!==file.size||stored.sha256!==file.sha256)throw new Error('Delivery blob changed during storage.')
      receipts.push({...file,ref:stored.ref})
    }
    input.signal.throwIfAborted()
    return normalizedWorkflowFiles(receipts)
  }
}
/** Strict bounded legacy transport; Buffer.from alone accepts malformed base64. */
export function decodeWorkFiles(files:NonNullable<RuntimeTurnResult['workFiles']>) {
  if(!Array.isArray(files)||files.length>workflowFileLimits.count)throw denied()
  let total=0
  return files.map(file=>{
    if(!file||!Number.isSafeInteger(file.size)||file.size<0||file.size>workflowFileLimits.file
      ||(total+=file.size)>workflowFileLimits.total||typeof file.data!=='string'
      ||file.data.length!==4*Math.ceil(file.size/3))throw denied()
    const bytes=Buffer.from(file.data,'base64')
    if(bytes.length!==file.size||bytes.toString('base64')!==file.data||digest(bytes)!==file.sha256)throw denied()
    return {name:file.path,bytes}
  })
}
