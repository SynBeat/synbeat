import {Hono} from 'hono'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {PostgresLegacyContextHistoryStore,ConversationStoreError,type PostgresDatabase} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'
import {createHash} from 'node:crypto'
import type {BlobBackend} from '../storage/blobStore.js'

export function createStoredLegacyContextHistoryRoutes(identity:IdentityStore,database:PostgresDatabase,blobs:BlobBackend){
  const router=new Hono()
  router.use('*',requireAuth(identity))
  const store=(user:AuthUserRow)=>new PostgresLegacyContextHistoryStore(database,{userId:user.id,organizationId:(user as any).__membership.organizationId})
  const number=(value:string|undefined,fallback:number)=>value===undefined?fallback:/^\d+$/.test(value)?Number(value):NaN
  router.get('/archive-index',async c=>c.json(await store(c.get('user')).archiveIndex(c.req.query('kind')||'',c.req.query('space')||'',c.req.query('search')||'',number(c.req.query('offset'),0))))
  router.delete('/:id',async c=>c.json(await store(c.get('user')).deletePrivateSession(c.req.param('id'))))
  router.get('/states',async c=>c.json(await store(c.get('user')).states(number(c.req.query('limit'),50),number(c.req.query('offset'),0))))
  router.get('/states/:table/:id',async c=>c.json(await store(c.get('user')).state(c.req.param('table'),c.req.param('id'))))
  router.get('/artifacts',async c=>c.json(await store(c.get('user')).artifacts(number(c.req.query('limit'),50),number(c.req.query('offset'),0))))
  router.get('/artifacts/:id/download',async c=>{
    const repository=store(c.get('user')),row=await repository.artifact(c.req.param('id'))
    const bytes=await blobs.get(row.blob_ref,100*1024*1024)
    if(!bytes||bytes.length!==row.size||createHash('sha256').update(bytes).digest('hex')!==row.sha256)throw new ConversationStoreError(409,'历史文件内容校验失败。')
    await repository.artifact(c.req.param('id'))
    return new Response(new Uint8Array(bytes),{headers:{'Content-Type':'application/octet-stream','X-Content-Type-Options':'nosniff','Cache-Control':'private, no-store',
      'Content-Disposition':`attachment; filename="download.bin"; filename*=UTF-8''${encodeURIComponent(row.name).replace(/['()*]/g,ch=>'%'+ch.charCodeAt(0).toString(16))}`}})
  })
  router.get('/work',async c=>c.json(await store(c.get('user')).workRuns(number(c.req.query('limit'),50),number(c.req.query('offset'),0))))
  router.get('/work/:id',async c=>c.json(await store(c.get('user')).workRecords(c.req.param('id'),number(c.req.query('limit'),50),number(c.req.query('offset'),0))))
  router.get('/memories',async c=>c.json(await store(c.get('user')).memories(number(c.req.query('limit'),50),number(c.req.query('offset'),0))))
  router.get('/memories/:id',async c=>c.json(await store(c.get('user')).memoryVersions(c.req.param('id'),number(c.req.query('limit'),20),number(c.req.query('before'),2147483647))))
  router.get('/',async c=>c.json(await store(c.get('user')).sessions(number(c.req.query('limit'),50),number(c.req.query('offset'),0),c.req.query('room_id'))))
  router.get('/:id/messages',async c=>{
    const turn=c.req.query('turn'),message=c.req.query('message')
    if((turn===undefined)!==(message===undefined))throw new ConversationStoreError(422,'历史分页参数无效。')
    return c.json(await store(c.get('user')).messages(c.req.param('id'),number(c.req.query('limit'),100),turn===undefined?undefined:{turn:number(turn,0),message:number(message,0)}))
  })
  return router
}
