import {createHash} from 'node:crypto'
import {Hono} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import {HttpError,type AuthUserRow,type IdentityStore} from '@synbeat/core'
import {PostgresWorkChangeSetStore,ExecutionStoreError,workflowFileLimits,type ChangeSetBase,type ChangeSetFile,type PostgresDatabase,type WorkflowFileReceipt,type WorkspaceFileContext} from '@synbeat/core/postgres'
import type {BlobBackend} from '../storage/blobStore.js'
import {requireAuth} from './auth.js'
import {workspaceDownloadHeaders,type StoredWorkspaceFilesOptions} from './workspaceFilesStored.js'

const id=z.string().min(1).max(200),version=z.number().int().min(1),reason=z.string().trim().max(4000).default('')
const collection=z.object({request_id:z.string().regex(/^[a-zA-Z0-9_-]{16,100}$/),summary:z.string().max(4000).default(''),
  files:z.array(z.object({delivery_file_id:id.nullable(),target_path:z.string().min(1).max(512)}).strict()).min(1).max(100)}).strict()
const parse=<S extends z.ZodTypeAny>(schema:S,value:unknown):z.output<S>=>{const result=schema.safeParse(value);if(!result.success)throw new ExecutionStoreError(422,'交付变更参数无效。');return result.data}
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex')
async function loadBlob(blobs:BlobBackend,receipt:WorkflowFileReceipt){
  const bytes=await blobs.get(receipt.ref,Math.max(1,receipt.size))
  if(!bytes||bytes.length!==receipt.size||sha(bytes)!==receipt.sha256)throw new HttpError(503,'文件快照暂不可读取，请稍后重试。')
  return bytes
}
/** Uses immutable delivered files, never scans a live agent working directory. */
export function createStoredChangeSetRoutes(identity:IdentityStore,database:PostgresDatabase,blobs:BlobBackend,workspace?:StoredWorkspaceFilesOptions){
  const router=new Hono(),base='/hub/change-sets',work='/hub/work-items/:work/change-sets'
  for(const path of [base+'/*',work,work+'/*']){
    router.use(path,requireAuth(identity));router.use(path,bodyLimit({maxSize:128*1024,onError:c=>c.json({detail:'交付变更请求过大。'},413)}))
    router.use(path,async(c,next)=>{c.header('Cache-Control','private, no-store');await next()})
  }
  const scope=(user:AuthUserRow)=>({organizationId:(user as any).__membership.organizationId,userId:user.id})
  const store=(user:AuthUserRow)=>new PostgresWorkChangeSetStore(database,scope(user))
  const configured=()=>{if(!workspace)throw new HttpError(503,'群文件服务尚未配置。');return workspace}
  router.get(work,async c=>c.json(await store(c.get('user')).list(c.req.param('work')!,c.req.query('before'))))
  router.post(work+'/collect',async c=>{
    const input=parse(collection,await c.req.json()),repo=store(c.get('user')),workId=c.req.param('work')!,prepared=await repo.prepare(workId,input)
    if(prepared.existing)return c.json(prepared.existing)
    const options=configured()
    await options.releaseIdle?.(scope(c.get('user')).organizationId,prepared.workspaceId)
    const captured=await repo.capture(workId,prepared.membershipVersion,context=>{
      let total=0
      return prepared.input.files.flatMap(file=>{
        c.req.raw.signal.throwIfAborted()
        const bytes=options.files.changeSetRead(context,file.target_path)
        if(bytes===null)return []
        total+=bytes.length;if(total>workflowFileLimits.total)throw new HttpError(413,'原文件合计不能超过 100 MiB。')
        return [{path:file.target_path,bytes}]
      })
    })
    const bases:ChangeSetBase[]=[]
    for(const file of captured){
      c.req.raw.signal.throwIfAborted()
      const saved=await blobs.put('work-changeset','file.bin',file.bytes)
      if(saved.size!==file.bytes.length||saved.sha256!==sha(file.bytes))throw new HttpError(503,'原文件快照保存失败，请重试。')
      bases.push({path:file.path,ref:saved.ref,sha256:saved.sha256,size:saved.size})
    }
    c.req.raw.signal.throwIfAborted()
    return c.json(await repo.create(workId,prepared.input,bases,prepared.membershipVersion),201)
  })
  router.get(base+'/:id',async c=>c.json(await store(c.get('user')).get(c.req.param('id')!)))
  router.get(base+'/:id/files/:fileId',async c=>{
    const repo=store(c.get('user')),id=c.req.param('id')!,result=await repo.files(id),file=result.files.find(f=>f.id===c.req.param('fileId'))
    const variant=parse(z.enum(['base','proposed']),c.req.query('variant')??'proposed'),receipt=file?.[variant]
    if(!receipt)throw new ExecutionStoreError(404,'文件快照不存在。')
    const bytes=await loadBlob(blobs,receipt);await repo.get(id);c.req.raw.signal.throwIfAborted()
    return new Response(new Uint8Array(bytes),{headers:{...workspaceDownloadHeaders(file!.path.split('/').at(-1)!),ETag:'"'+receipt.sha256+'"','Content-Length':String(bytes.length)}})
  })
  const perform=async(c:any,action:'merge'|'rollback',version:number,reason:string)=>{
    const repo=store(c.get('user')),id=c.req.param('id'),snapshot=await repo.files(id)
    if(!snapshot.view.can_review)throw new ExecutionStoreError(409,'需要未归档群空间的写入权限。')
    if(snapshot.view.status===(action==='merge'?'merged':'rolled_back'))return snapshot.view
    if(!(action==='merge'?['pending_review','applying']:['merged','rolling_back']).includes(snapshot.view.status))throw new ExecutionStoreError(409,'变更集已变化，请刷新后重试。')
    const options=configured(),bytes=new Map<string,Buffer>()
    // Complete and verify external IO before recording intent or writing any file.
    for(const file of snapshot.files){
      const receipt=action==='merge'?file.proposed:file.base
      if(receipt&&!bytes.has(receipt.ref)){c.req.raw.signal.throwIfAborted();bytes.set(receipt.ref,await loadBlob(blobs,receipt))}
    }
    await options.releaseIdle?.(scope(c.get('user')).organizationId,snapshot.workspaceId)
    const inspect=(context:WorkspaceFileContext,files:ChangeSetFile[],resume:boolean)=>files.map(file=>{
      const from=action==='merge'?file.base:file.proposed,to=action==='merge'?file.proposed:file.base
      const current=options.files.changeSetRead(context,file.path),actual=current===null?null:sha(current),expected=from?.sha256??null,desired=to?.sha256??null
      if(actual!==expected&&!(resume&&actual===desired))throw new ExecutionStoreError(409,resume
        ?`群文件发生额外修改：${file.path}。操作仍在恢复中，请管理员核对并恢复原稿或新稿后重试。`
        :`群文件已变化：${file.path}。请保留当前文件，重新收集并审核。`)
      return {file,to,skip:actual===desired}
    })
    c.req.raw.signal.throwIfAborted()
    const intent=await repo.begin(id,action,version,reason,(context,files)=>{inspect(context,files,false)})
    if(intent.status===(action==='merge'?'merged':'rolled_back'))return intent
    // Once intent is committed, do not cancel midway on HTTP disconnect. If a
    // disk/SQL failure occurs, the durable fence stays until an authorized retry.
    return repo.apply(id,action,(context,files)=>{
      const changes=inspect(context,files,true)
      for(const {file,to,skip} of changes)if(!skip){
        const content=to?bytes.get(to.ref):null
        if(content===undefined)throw new HttpError(503,'合入文件快照尚未就绪。')
        options.files.changeSetWrite(context,file.path,content)
      }
    })
  }
  router.post(base+'/:id/review',async c=>{
    const body=parse(z.object({decision:z.enum(['approve','reject']),version,reason}).strict(),await c.req.json())
    return c.json(body.decision==='reject'?await store(c.get('user')).reject(c.req.param('id')!,body.version,body.reason):await perform(c,'merge',body.version,body.reason))
  })
  router.post(base+'/:id/rollback',async c=>{
    const body=parse(z.object({version,reason:z.string().trim().min(1).max(4000)}).strict(),await c.req.json())
    return c.json(await perform(c,'rollback',body.version,body.reason))
  })
  return router
}
