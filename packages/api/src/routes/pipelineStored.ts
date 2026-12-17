import {Hono} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {ExecutionStoreError,PostgresPipelineDefinitionStore,PostgresPipelineTaskStore,PostgresWorkflowStore,PostgresWorkDiscussionStore,type PostgresDatabase} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'
import type {BlobBackend} from '../storage/blobStore.js'
import type {StoredWorkspaceFilesOptions} from './workspaceFilesStored.js'
import {workflowDeliveryFields,workflowDeliveryMaxBody,readWorkflowDelivery,saveWorkflowDelivery,assertHumanDelivery} from './workflowDeliveryStored.js'

const id=z.string().min(1).max(200).refine(v=>!v.includes('\0'))
const version=z.number().int().min(1).max(2147483646)
const requestId=z.string().regex(/^[a-zA-Z0-9_-]{16,100}$/)
const name=z.string().trim().min(1).max(160)
const paging={limit:z.string().regex(/^\d{1,3}$/).optional(),offset:z.string().regex(/^\d{1,5}$/).optional(),organization_context:id.optional()}
const page=(q:{limit?:string;offset?:string})=>({limit:q.limit===undefined?undefined:Number(q.limit),offset:q.offset===undefined?undefined:Number(q.offset)})
function parse<T>(schema:z.ZodType<T>,value:unknown):T{const result=schema.safeParse(value);if(!result.success)throw new ExecutionStoreError(422,'流程或任务参数无效。');return result.data}

export function createStoredPipelineRoutes(identity:IdentityStore,database:PostgresDatabase,wake:()=>void,blobs:BlobBackend,workspace?:StoredWorkspaceFilesOptions){
  const router=new Hono(),base='/hub/pipeline',tasks='/hub/tasks'
  for(const path of [base,base+'/*',tasks,tasks+'/*']){
    router.use(path,requireAuth(identity));router.use(path,async(c,next)=>bodyLimit({maxSize:c.req.path.endsWith('/submit')?workflowDeliveryMaxBody(c.req.header('Content-Type')):160*1024,onError:c=>c.json({detail:'流程请求过大。'},413)})(c,next))
    router.use(path,async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  }
  const scope=(user:AuthUserRow)=>({organizationId:(user as any).__membership.organizationId as string,userId:user.id})
  const definitions=(user:AuthUserRow)=>new PostgresPipelineDefinitionStore(database,scope(user))
  const work=(user:AuthUserRow)=>new PostgresPipelineTaskStore(database,scope(user))
  const flows=(user:AuthUserRow)=>new PostgresWorkflowStore(database,scope(user))
  const discussion=(user:AuthUserRow)=>new PostgresWorkDiscussionStore(database,scope(user))
  const changed=()=>{try{wake()}catch{}}
  router.get(base+'/defs',async c=>{
    const q=parse(z.object({...paging,name:z.string().max(160).optional(),include_archived:z.enum(['true','false']).optional()}).strict(),c.req.query())
    return c.json(await definitions(c.get('user')).list({...page(q),name:q.name,includeArchived:q.include_archived==='true'}))
  })
  router.post(base+'/defs',async c=>{
    const body=parse(z.object({name,stations_graph:z.unknown(),request_id:requestId}).strict(),await c.req.json())
    return c.json(await definitions(c.get('user')).create({...body,stations_graph:body.stations_graph}),201)
  })
  router.get(base+'/defs/:id',async c=>{
    const q=parse(z.object({version:z.string().regex(/^\d{1,3}$/).optional(),organization_context:id.optional()}).strict(),c.req.query())
    return c.json(await definitions(c.get('user')).get(c.req.param('id')!,q.version===undefined?undefined:Number(q.version)))
  })
  router.patch(base+'/defs/:id',async c=>{
    const body=parse(z.object({revision:version,name,stations_graph:z.unknown()}).strict(),await c.req.json())
    return c.json(await definitions(c.get('user')).update(c.req.param('id')!,{...body,stations_graph:body.stations_graph}))
  })
  router.delete(base+'/defs/:id',async c=>{
    const body=parse(z.object({revision:version}).strict(),await c.req.json())
    return c.json(await definitions(c.get('user')).retire(c.req.param('id')!,body.revision))
  })
  router.post(base+'/defs/:id/restore',async c=>{
    const body=parse(z.object({revision:version}).strict(),await c.req.json())
    return c.json(await definitions(c.get('user')).retire(c.req.param('id')!,body.revision,true))
  })
  router.get(base+'/defs/:id/history',async c=>c.json(await definitions(c.get('user')).history(c.req.param('id')!)))
  router.post(base+'/defs/:id/runs',async c=>{
    const body=parse(z.object({def_id:id.optional(),definition_version:version.max(200),workspace_id:id,request_id:requestId}).strict(),await c.req.json())
    if(body.def_id&&body.def_id!==c.req.param('id'))throw new ExecutionStoreError(422,'流程模板标识不一致。')
    const result=await definitions(c.get('user')).createRun(c.req.param('id')!,body)
    return c.json(await work(c.get('user')).run(result.run_id),201)
  })
  router.get(base+'/runs',async c=>{
    const q=parse(z.object({...paging,workspace_id:id.optional(),def_id:id.optional(),include_archived:z.enum(['true','false']).optional()}).strict(),c.req.query())
    return c.json(await work(c.get('user')).runs({...page(q),workspaceId:q.workspace_id,definitionId:q.def_id,includeArchived:q.include_archived==='true'}))
  })
  router.get(base+'/runs/:id',async c=>c.json(await work(c.get('user')).run(c.req.param('id')!)))
  router.get(base+'/runs/:id/messages',async c=>{
    const cursor=z.string().regex(/^\d{1,10}$/).optional()
    const q=parse(z.object({limit:z.string().regex(/^\d{1,3}$/).optional(),before:cursor,after:cursor,thread_key:id.optional(),organization_context:id.optional()}).strict(),c.req.query())
    return c.json(await discussion(c.get('user')).list(c.req.param('id')!,{limit:q.limit===undefined?undefined:Number(q.limit),before:q.before===undefined?undefined:Number(q.before),after:q.after===undefined?undefined:Number(q.after),thread_key:q.thread_key}))
  })
  router.post(base+'/runs/:id/messages',async c=>{
    const body=parse(z.object({request_id:requestId,message:z.string().trim().min(1).max(2000),thread_key:z.string().trim().min(1).max(100).optional(),reply_to_message_id:id.optional()}).strict(),await c.req.json())
    return c.json(await discussion(c.get('user')).post(c.req.param('id')!,body),201)
  })
  router.post(base+'/runs/:id/messages/read',async c=>{
    const body=parse(z.object({sequence:z.number().int().min(0).max(2147483647)}).strict(),await c.req.json())
    return c.json(await discussion(c.get('user')).markRead(c.req.param('id')!,body.sequence))
  })
  router.get(base+'/runs/:id/history',async c=>c.json(await flows(c.get('user')).history(c.req.param('id')!)))
  router.get(base+'/runs/:id/nodes/:station/history',async c=>{
    const q=parse(z.object({limit:z.string().regex(/^\d{1,2}$/).optional(),before_round:z.string().regex(/^\d{1,4}$/).optional(),organization_context:id.optional()}).strict(),c.req.query())
    return c.json(await flows(c.get('user')).nodeHistory(c.req.param('id')!,c.req.param('station')!,{limit:q.limit===undefined?undefined:Number(q.limit),before:q.before_round===undefined?undefined:Number(q.before_round)}))
  })
  router.post(base+'/runs/:id/start',async c=>{
    const body=parse(z.object({version}).strict(),await c.req.json())
    await flows(c.get('user')).start(c.req.param('id')!,body.version);changed()
    return c.json(await work(c.get('user')).run(c.req.param('id')!))
  })
  router.post(base+'/runs/:id/status',async c=>{
    const body=parse(z.object({version,status:z.enum(['paused','running','cancelled'])}).strict(),await c.req.json())
    await flows(c.get('user')).control(c.req.param('id')!,body.status==='paused'?'pause':body.status==='running'?'resume':'cancel',body.version);changed()
    return c.json(await work(c.get('user')).run(c.req.param('id')!))
  })
  for(const action of ['archive','restore'] as const)router.post(base+'/runs/:id/'+action,async c=>{
    const body=parse(z.object({version}).strict(),await c.req.json())
    await flows(c.get('user')).archive(c.req.param('id')!,action,body.version)
    return c.json(await work(c.get('user')).run(c.req.param('id')!))
  })
  router.get(tasks,async c=>{
    const q=parse(z.object({...paging,mine:z.enum(['true','false']).optional(),run_id:id.optional(),status:id.optional()}).strict(),c.req.query())
    return c.json(await work(c.get('user')).list({...page(q),mine:q.mine!=='false',runId:q.run_id,status:q.status}))
  })
  router.post(tasks+'/self',async c=>{
    const body=parse(z.object({workspace_id:id,title:name,description:z.string().max(8000).optional(),actor_user:id.optional(),actor_agent:id.optional(),request_id:requestId}).strict(),await c.req.json())
    const result=await work(c.get('user')).createSelf(body);changed();return c.json(result,201)
  })
  router.get(tasks+'/:id',async c=>c.json(await work(c.get('user')).get(c.req.param('id')!)))
  router.get(tasks+'/:id/transitions',async c=>c.json(await work(c.get('user')).transitions(c.req.param('id')!)))
  for(const action of ['submit','acknowledge','reject','wake'] as const)router.post(tasks+'/:id/'+action,async c=>{
    if(action==='submit'){
      const user=c.get('user') as AuthUserRow,repo=work(user),task=await repo.get(c.req.param('id')!)
      const {body,uploads}=await readWorkflowDelivery(c.req.raw,z.object({...workflowDeliveryFields,version}).strict())
      assertHumanDelivery(task,user.username,body.version)
      const delivery_authority=await flows(user).prepareHumanDelivery(task.run_id,task.id,body.version)
      const files=await saveWorkflowDelivery(c.req.raw,body,uploads,blobs,{database,scope:scope(user),workspace,workspaceId:task.workspace_id})
      const result=await repo.act(task.id,action,{version:body.version,message:body.message,form_data:body.form_data,files,delivery_authority});changed();return c.json(result)
    }
    if(!c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase().endsWith('/json'))throw new ExecutionStoreError(422,'验收和等待节点需要 JSON 格式的结论与表单。')
    const body=parse(z.object({version,message:action==='acknowledge'||action==='wake'?z.string().trim().min(1).max(16000).default(action==='wake'?'继续执行':'验收通过'):z.string().trim().min(1).max(16000),
      form_data:z.unknown().optional()}).strict(),await c.req.json())
    const result=await work(c.get('user')).act(c.req.param('id')!,action,{version:body.version,message:body.message??'验收通过',...(body.form_data!==undefined?{form_data:body.form_data}:{})});changed();return c.json(result)
  })
  return router
}
