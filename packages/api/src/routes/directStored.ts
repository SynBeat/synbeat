import {Hono} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import type {IdentityStore,AuthUserRow} from '@synbeat/core'
import {PostgresNotificationStore,PostgresDirectMessageStore,type PostgresDatabase,CollaborationStoreError} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'
import {createHash} from 'node:crypto'
import type {BlobBackend} from '../storage/blobStore.js'

export async function readDirectAttachment(repository:PostgresDirectMessageStore,blobs:BlobBackend,messageId:string,index:number,peerId?:string){
  const file=await repository.attachment(messageId,index,peerId),bytes=await blobs.get(file.ref,20*1024*1024)
  if(!bytes||bytes.length!==file.size||createHash('sha256').update(bytes).digest('hex')!==file.sha256)throw new CollaborationStoreError(404,'附件不存在或完整性校验失败。')
  return {file,bytes}
}
export function createStoredDirectRoutes(identity:IdentityStore,database:PostgresDatabase,blobs:BlobBackend){
  const router=new Hono()
  router.use('*',requireAuth(identity))
  router.use('*',bodyLimit({maxSize:21*1024*1024,onError:c=>c.json({detail:'单条消息附件合计不能超过 20MB。'},413)}))
  router.use('*',async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  const store=(user:AuthUserRow)=>new PostgresDirectMessageStore(database,{organizationId:(user as any).__membership.organizationId,userId:user.id})
  const parse=<T>(schema:z.ZodType<T>,value:unknown)=>{const r=schema.safeParse(value);if(!r.success)throw new CollaborationStoreError(422,'私聊参数无效。');return r.data}
  for(const kind of ['conversations','unreads'] as const)router.get('/'+kind,async c=>c.json(await store(c.get('user')).summaries(kind,c.req.query('after'))))
  router.get('/attachments/:message/:index',async c=>{
    const repository=store(c.get('user')),id=c.req.param('message'),index=/^[0-9]$/.test(c.req.param('index'))?Number(c.req.param('index')):-1
    const {file,bytes}=await readDirectAttachment(repository,blobs,id,index)
    c.header('X-Content-Type-Options','nosniff');c.header('Content-Type','application/octet-stream')
    c.header('Content-Disposition',`attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`)
    c.header('Content-Length',String(bytes.length))
    return c.body(new Uint8Array(bytes))
  })
  router.get('/:userId/messages',async c=>{
    const number=(value:string|undefined,fallback?:number)=>value===undefined?fallback:/^\d+$/.test(value)?Number(value):NaN
    return c.json(await store(c.get('user')).messages(c.req.param('userId'),number(c.req.query('limit'),200),number(c.req.query('before'))))
  })
  router.post('/:userId/messages',async c=>{
    const repository=store(c.get('user')),peer=c.req.param('userId')
    // send() verifies the peer, membership and request identity inside its own
    // transaction. Reject only a malformed identifier before reading uploads.
    if(!peer||peer.length>200)throw new CollaborationStoreError(422,'私聊参数无效。')
    let input:unknown,files:File[]=[]
    if(c.req.header('Content-Type')?.includes('multipart/form-data')){
      const form=await c.req.formData()
      if([...form.keys()].some(k=>!['message','request_id','files'].includes(k))||form.getAll('message').length!==1||form.getAll('request_id').length>1)throw new CollaborationStoreError(422,'私聊参数无效。')
      input={message:form.get('message'),...(form.has('request_id')?{request_id:form.get('request_id')}:{})}
      const entries=form.getAll('files');if(entries.some(f=>typeof f==='string'))throw new CollaborationStoreError(422,'附件格式无效。')
      files=entries as File[]
      if(files.length>10||files.reduce((n,f)=>n+f.size,0)>20*1024*1024)return c.json({detail:'最多 10 个附件，合计不超过 20MB。'},413)
    }else if(c.req.header('Content-Type')?.includes('application/json'))input=await c.req.json()
    else return c.json({detail:'请求格式无效。'},415)
    const body=parse(z.object({message:z.string().max(20000),request_id:z.string().regex(/^[a-zA-Z0-9_-]{16,80}$/).optional()}).strict(),input)
    const attachments=await Promise.all(files.map(async file=>{
      const name=(file.name.split(/[\\/]/).pop()||'attachment.bin').replace(/[\x00-\x1f]/g,'_').slice(0,255)
      const bytes=Buffer.from(await file.arrayBuffer()),stored=await blobs.put('direct','attachment.bin',bytes)
      return {name,size:bytes.length,type:file.type||'application/octet-stream',ref:stored.ref,sha256:stored.sha256}
    }))
    const result=await repository.send(peer,body.message,body.request_id,attachments,c.get('user').username)
    return c.json({...result.message,workspace_id:'direct:'+peer},result.created?201:200)
  })
  router.post('/:userId/read',async c=>{
    const body=parse(z.object({message_id:z.string().min(1).max(200)}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).read(c.req.param('userId'),body.message_id))
  })
  return router
}
export function createStoredNotificationRoutes(identity:IdentityStore,database:PostgresDatabase){
  const router=new Hono();router.use('*',requireAuth(identity))
  router.use('*',async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  const store=(user:AuthUserRow)=>new PostgresNotificationStore(database,{organizationId:(user as any).__membership.organizationId,userId:user.id})
  router.get('/',async c=>c.json(await store(c.get('user')).inbox(c.req.query('before'))))
  router.post('/clear',async c=>{const body=await c.req.json();if(!['read','all'].includes(body?.scope))throw new CollaborationStoreError(422,'清除范围无效。');return c.json(await store(c.get('user')).clearNotices(body.scope))})
  router.post('/:id/read',async c=>c.json(await store(c.get('user')).readNotice(c.req.param('id'))))
  router.delete('/:id',async c=>c.json(await store(c.get('user')).clearNotices('all',c.req.param('id'))))
  return router
}
