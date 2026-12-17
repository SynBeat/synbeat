import {Hono} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {ExecutionStoreError,PostgresWorkflowStore,PostgresPipelineTaskStore,type PostgresDatabase,type PostgresModelService} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'
import {draftPostgresRoomWorkflow} from '../services/postgresWorkflowDraft.js'
import type {BlobBackend} from '../storage/blobStore.js'
import type {StoredWorkspaceFilesOptions} from './workspaceFilesStored.js'
import {workflowDeliveryFields,workflowDeliveryMaxBody,readWorkflowDelivery,saveWorkflowDelivery,assertHumanDelivery} from './workflowDeliveryStored.js'

const version=z.number().int().min(1).max(2147483646)
const creation=z.object({title:z.string().trim().min(1).max(160),description:z.string().max(8000).optional(),graph:z.unknown(),
  request_id:z.string().regex(/^[a-zA-Z0-9_-]{16,100}$/),source_message_id:z.string().min(1).max(200).optional()}).strict()
const control=z.object({action:z.enum(['pause','resume','retry','cancel']),version}).strict()
const completion=z.object({...workflowDeliveryFields,action:z.enum(['complete','reject','wake']),version}).strict()
const draft=z.object({instruction:z.string().trim().min(1).max(8000)}).strict()
const parse=<T>(schema:z.ZodType<T>,value:unknown)=>{const result=schema.safeParse(value);if(!result.success)throw new ExecutionStoreError(422,'流程参数无效。');return result.data}
export function createStoredRoomWorkflowRoutes(identity:IdentityStore,database:PostgresDatabase,wake:()=>void,models:PostgresModelService,blobs:BlobBackend,workspace?:StoredWorkspaceFilesOptions){
  const router=new Hono(),base='/hub/rooms/:roomId/workflows'
  for(const path of [base,base+'/*']){
    router.use(path,requireAuth(identity));router.use(path,async(c,next)=>bodyLimit({maxSize:/\/nodes\/[^/]+$/.test(c.req.path)?workflowDeliveryMaxBody(c.req.header('Content-Type')):256*1024,onError:c=>c.json({detail:'流程请求过大。'},413)})(c,next))
    router.use(path,async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  }
  const store=(user:AuthUserRow)=>new PostgresWorkflowStore(database,{organizationId:(user as any).__membership.organizationId,userId:user.id})
  const bound=async(repo:PostgresWorkflowStore,room:string,id:string)=>{const run=await repo.get(id);if(run.room_id!==room)throw new ExecutionStoreError(404,'流程不属于本群。');return run}
  const changed=()=>{try{wake()}catch{}}
  router.get(base,async c=>c.json(await store(c.get('user')).list(c.req.param('roomId')!,c.req.query('include_archived')==='true',c.req.query('work_item_id'))))
  router.post(base,async c=>{
    const result=await store(c.get('user')).create(c.req.param('roomId')!,parse(creation,await c.req.json()) as z.infer<typeof creation>&{graph:unknown})
    changed();return c.json(result,201)
  })
  router.post(base+'/draft',async c=>{
    const body=parse(draft,await c.req.json()),user=c.get('user') as AuthUserRow
    return c.json(await draftPostgresRoomWorkflow(database,models,{organizationId:(user as any).__membership.organizationId,userId:user.id},
      c.req.param('roomId')!,body.instruction,{signal:c.req.raw.signal}))
  })
  router.get(base+'/:id',async c=>c.json(await bound(store(c.get('user')),c.req.param('roomId')!,c.req.param('id')!)))
  router.get(base+'/:id/history',async c=>{const repo=store(c.get('user'));await bound(repo,c.req.param('roomId')!,c.req.param('id')!);return c.json(await repo.history(c.req.param('id')!))})
  router.post(base+'/:id/start',async c=>{
    const repo=store(c.get('user'));await bound(repo,c.req.param('roomId')!,c.req.param('id')!)
    const body=parse(z.object({version}).strict(),await c.req.json()),result=await repo.start(c.req.param('id')!,body.version)
    changed();return c.json(result)
  })
  router.post(base+'/:id/control',async c=>{
    const repo=store(c.get('user'));await bound(repo,c.req.param('roomId')!,c.req.param('id')!)
    const body=parse(control,await c.req.json()),result=await repo.control(c.req.param('id')!,body.action,body.version)
    changed();return c.json(result)
  })
  for(const action of ['archive','restore'] as const)router.post(base+'/:id/'+action,async c=>{
    const repo=store(c.get('user'));await bound(repo,c.req.param('roomId')!,c.req.param('id')!)
    const body=parse(z.object({version}).strict(),await c.req.json())
    return c.json(await repo.archive(c.req.param('id')!,action,body.version))
  })
  router.post(base+'/:id/nodes/:nodeId',async c=>{
    const user=c.get('user') as AuthUserRow,repo=store(user),run=await bound(repo,c.req.param('roomId')!,c.req.param('id')!)
    const scope={organizationId:(user as any).__membership.organizationId as string,userId:user.id}
    const task=await new PostgresPipelineTaskStore(database,scope).get(c.req.param('nodeId')!)
    if(task.run_id!==run.id)throw new ExecutionStoreError(404,'节点不属于此流程。')
    const {body,uploads}=await readWorkflowDelivery(c.req.raw,completion)
    let files:Awaited<ReturnType<typeof saveWorkflowDelivery>>=[]
    let delivery_authority:Awaited<ReturnType<PostgresWorkflowStore['prepareHumanDelivery']>>|undefined
    if(body.action==='complete'&&task.type==='human_task'){
      assertHumanDelivery(task,user.username,body.version)
      delivery_authority=await repo.prepareHumanDelivery(run.id,task.id,body.version)
      files=await saveWorkflowDelivery(c.req.raw,body,uploads,blobs,{database,scope,workspace,workspaceId:run.workspace_id})
    }else if(uploads.length||body.file_paths.length||body.upload_names.length)throw new ExecutionStoreError(422,'此操作不接受交付文件。')
    const result=await repo.complete(run.id,task.id,{action:body.action,version:body.version,message:body.message,form_data:body.form_data,files,delivery_authority})
    changed();return c.json(result)
  })
  return router
}
