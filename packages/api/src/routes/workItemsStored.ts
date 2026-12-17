import {Hono} from 'hono'
import {createHash} from 'node:crypto'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import {HttpError,type AuthUserRow,type IdentityStore} from '@synbeat/core'
import {ExecutionStoreError,PostgresWorkItemStore,PostgresWorkDelegationStore,PostgresCollaborationStore,PostgresConversationStore,PostgresWorkspaceFileAccess,
  workflowFileName,workflowFileLimits,type WorkflowFileReceipt,type PostgresDatabase} from '@synbeat/core/postgres'
import {sessionDto} from './privateConversationsStored.js'
import {requireAuth} from './auth.js'
import {workspaceDownloadHeaders,type StoredWorkspaceFilesOptions} from './workspaceFilesStored.js'
import type {BlobBackend} from '../storage/blobStore.js'
import {workflowDeliveryFields,workflowDeliveryMaxBody,readWorkflowDelivery,saveWorkflowDelivery} from './workflowDeliveryStored.js'

const id=z.string().min(1).max(200).refine(v=>!v.includes('\0'))
const version=z.number().int().min(1).max(2147483646)
const create=z.object({create:z.object({title:z.string().trim().min(1).max(160),description:z.string().max(8000).optional(),
  actor_user:id.optional(),actor_agent:id.optional(),request_id:z.string().regex(/^[a-zA-Z0-9_-]{16,100}$/)}).strict()}).strict()
const query=z.object({mine:z.enum(['true','false']).optional(),include_archived:z.enum(['true','false']).optional(),workspace_id:id.optional(),
  limit:z.string().regex(/^\d{1,3}$/).optional(),before:z.string().max(512).optional(),organization_context:id.optional()}).strict()
function parse<S extends z.ZodTypeAny>(schema:S,value:unknown):z.output<S>{const result=schema.safeParse(value);if(!result.success)throw new ExecutionStoreError(422,'工作参数无效。');return result.data}

const delivery=z.object(workflowDeliveryFields).strict()
export function createStoredWorkItemRoutes(identity:IdentityStore,database:PostgresDatabase,wake:()=>void,blobs:BlobBackend,workspace?:StoredWorkspaceFilesOptions){
  const router=new Hono(),base='/hub/work-items',room='/hub/rooms/:roomId/work-items',team='/hub/rooms/:roomId/assistant-delegations'
  for(const path of [base,base+'/*',room,team]){
    router.use(path,requireAuth(identity));router.use(path,async(c,next)=>bodyLimit({
      maxSize:c.req.path.endsWith('/deliver')?workflowDeliveryMaxBody(c.req.header('Content-Type')):c.req.path.endsWith('/assistant-delegations')?256*1024:64*1024,onError:c=>c.json({detail:'工作请求或交付文件过大。'},413)})(c,next))
    router.use(path,async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  }
  const store=(user:AuthUserRow)=>new PostgresWorkItemStore(database,{organizationId:(user as any).__membership.organizationId,userId:user.id})
  const filters=(value:Record<string,string>)=>{const q=parse(query,value);return {mine:q.mine!=='false',includeArchived:q.include_archived==='true',workspaceId:q.workspace_id,limit:q.limit===undefined?undefined:Number(q.limit),before:q.before}}
  const changed=()=>{try{wake()}catch{}}
  const scope=(user:AuthUserRow)=>({organizationId:(user as any).__membership.organizationId,userId:user.id})
  const delegations=(user:AuthUserRow)=>new PostgresWorkDelegationStore(database,scope(user))
  router.get(team,async c=>c.json(await delegations(c.get('user')).forTeam(c.req.param('roomId')!)))
  router.get(base+'/:id/assistant-delegations',async c=>c.json(await delegations(c.get('user')).list(c.req.param('id')!)))
  router.post(base+'/:id/assistant-delegations',async c=>{
    const body=parse(z.object({task_id:id,room_id:id,agent_id:z.string().max(200),team_id:id.optional(),node_version:version,request_id:z.string().regex(/^[a-zA-Z0-9_-]{16,100}$/),
      execution_kind:z.enum(['hub-private','hub-team']),file_paths:z.array(z.string().min(1).max(512)).max(workflowFileLimits.count).default([])}).strict().refine(v=>v.execution_kind==='hub-team'?Boolean(v.team_id)&&!v.agent_id:!v.team_id&&Boolean(v.agent_id)),await c.req.json())
    body.file_paths=body.file_paths.map(workflowFileName).sort()
    const repo=delegations(c.get('user')),work=c.req.param('id')!,prepared=await repo.prepare(work,body)
    let result:{delegation:import('@synbeat/types').WorkAssistantDelegation;created:boolean}
    if(prepared.delegation)result={delegation:prepared.delegation,created:false}
    else{
      const captured={...prepared.source!,files:[] as WorkflowFileReceipt[]}
      if(body.file_paths.length){
        if(!workspace)throw new HttpError(503,'工作区文件服务尚未配置。')
        const access=new PostgresWorkspaceFileAccess(database,scope(c.get('user')))
        await access.inspect(captured.workspaceId,false)
        await workspace.releaseIdle?.(scope(c.get('user')).organizationId,captured.workspaceId)
        let selected:Array<{name:string;bytes:Buffer}>
        try{selected=await access.use(captured.workspaceId,'read',context=>{
          let total=0
          return body.file_paths.map(name=>{
            c.req.raw.signal.throwIfAborted()
            const bytes=workspace.files.read(context,name,Math.min(workflowFileLimits.file,workflowFileLimits.total-total))
            total+=bytes.length;return {name,bytes}
          })
        })}catch(error){
          if(['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code??''))throw new ExecutionStoreError(404,'选中的群资料已不存在。')
          throw error
        }
        for(const {name,bytes} of selected){
          c.req.raw.signal.throwIfAborted()
          const stored=await blobs.put('work-input','file.bin',bytes),sha256=createHash('sha256').update(bytes).digest('hex')
          if(stored.sha256!==sha256||stored.size!==bytes.length)throw new HttpError(503,'资料快照保存未完成，请重试。')
          captured.files.push({name,ref:stored.ref,sha256,size:bytes.length})
        }
      }
      c.req.raw.signal.throwIfAborted()
      result=await repo.create(work,body,captured)
    }
    if(result.delegation.execution_kind==='hub-team'){changed();return c.json({...result,session:null},result.created?201:200)}
    const session=await new PostgresConversationStore(database,scope(c.get('user'))).session(result.delegation.agent_id,result.delegation.session_id!)
    return c.json({...result,session:{...sessionDto(session),work_delegation:result.delegation}},result.created?201:200)
  })
  router.get(base+'/:id/assistant-delegations/:delegationId',async c=>c.json(await delegations(c.get('user')).get(c.req.param('id')!,c.req.param('delegationId')!)))
  router.get(base+'/:id/assistant-delegations/:delegationId/active',async c=>{
    const link=await delegations(c.get('user')).get(c.req.param('id')!,c.req.param('delegationId')!)
    if(!link.active)throw new ExecutionStoreError(409,'来源工作已变化，此会话不能继续执行或提交。')
    return c.json({active:true})
  })
  router.post(base+'/:id/assistant-delegations/:delegationId/deliver',async c=>{
    const user=c.get('user') as AuthUserRow,repo=delegations(user),work=c.req.param('id')!,id=c.req.param('delegationId')!
    const link=await repo.get(work,id)
    // This display projection may overlap another committing delivery. Only
    // the locked receipt in repo.deliver decides replay vs inactive source.
    const {body,uploads}=await readWorkflowDelivery(c.req.raw,delivery)
    const workspaceId=link.target_team_id?(await new PostgresCollaborationStore(database,scope(user)).getRoom(link.target_team_id)).workspace_id:body.file_paths.length?(await new PostgresConversationStore(database,scope(user)).session(link.agent_id,link.session_id!)).workspaceId:''
    const files=await saveWorkflowDelivery(c.req.raw,body,uploads,blobs,{database,scope:scope(user),workspace,workspaceId,sessionId:link.session_id??undefined})
    const result=await repo.deliver(work,id,{message:body.message,form_data:body.form_data,files})
    changed();return c.json(result)
  })
  router.get(base+'/:id/files/:fileId',async c=>{
    const repo=store(c.get('user')),work=c.req.param('id')!,id=c.req.param('fileId')!,receipt=await repo.file(work,id)
    const bytes=await blobs.get(receipt.ref,Math.max(1,receipt.file.size))
    if(!bytes||bytes.length!==receipt.file.size||createHash('sha256').update(bytes).digest('hex')!==receipt.file.sha256)
      throw new HttpError(503,'交付文件暂不可读取，请稍后重试。')
    await repo.file(work,id);c.req.raw.signal.throwIfAborted()
    return new Response(new Uint8Array(bytes),{headers:{...workspaceDownloadHeaders(receipt.file.name.split('/').at(-1)!),
      'Content-Length':String(bytes.length),ETag:'"'+receipt.file.sha256+'"'}})
  })
  router.get(base,async c=>c.json(await store(c.get('user')).list(filters(c.req.query()))))
  router.get(base+'/:id',async c=>c.json(await store(c.get('user')).get(c.req.param('id')!)))
  router.post(base+'/:id/cancel',async c=>{
    const body=parse(z.object({version}).strict(),await c.req.json()),result=await store(c.get('user')).cancel(c.req.param('id')!,body.version)
    changed();return c.json(result)
  })
  for(const action of ['archive','restore'] as const)router.post(base+'/:id/'+action,async c=>{
    const body=parse(z.object({version}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).archive(c.req.param('id')!,action,body.version))
  })
  router.get(room,async c=>c.json(await store(c.get('user')).list({...filters(c.req.query()),roomId:c.req.param('roomId')!})))
  router.post(room,async c=>{
    const body=parse(create,await c.req.json()),result=await store(c.get('user')).create(c.req.param('roomId')!,body.create)
    changed();return c.json(result,201)
  })
  return router
}
