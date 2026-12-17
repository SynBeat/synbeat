import {createHash} from 'node:crypto'
import {Hono,type MiddlewareHandler} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {CatalogStoreError,PostgresCatalogStore,type PostgresDatabase,type CatalogPublishInput} from '@synbeat/core/postgres'
import type {BlobBackend} from '../storage/blobStore.js'
import {catalogLimits,CatalogArchiveError,readCatalogArchive,readCatalogFolder,packCatalogFolder,catalogSkillCard} from '../storage/catalogArchive.js'
import {requireAuth} from './auth.js'

const id=z.string().min(1).max(200),revision=z.number().int().positive().max(2147483646)
const grant=z.object({revision,grant_id:z.string().uuid()}).strict()
const publication=z.object({scope:z.enum(['organization','workspace','public']).default('organization'),workspace_id:id.optional(),item_id:id.optional(),expected_revision:revision.optional()}).strict()
function parse<T>(schema:z.ZodType<T,z.ZodTypeDef,unknown>,value:unknown):T {
  const result=schema.safeParse(value);if(!result.success)throw new CatalogStoreError(422,'目录参数或版本无效。');return result.data
}
const number=(value:string|undefined,fallback:number)=>value===undefined?fallback:/^\d+$/.test(value)?Number(value):NaN
const repository=(database:PostgresDatabase,user:AuthUserRow)=>new PostgresCatalogStore(database,{userId:user.id,organizationId:(user as any).__membership.organizationId})
// Internal blob locations and numeric account identifiers are never public API paths.
function publicVersion(row:Record<string,any>){
  const {blob_ref:_blob,published_by_user_id:_publisher,reviewed_by_user_id:_reviewer,...visible}=row
  return visible
}
function publicItem(row:Record<string,any>){const {owner_user_id:_owner,published_by_user_id:_publisher,...visible}=row;return visible}
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex')
const body=bodyLimit({maxSize:256*1024,onError:c=>c.json({detail:'目录请求过大。'},413)})
function transferLimit(max:number):MiddlewareHandler {
  let active=0
  return async(c,next)=>{
    if(active>=max){c.header('Retry-After','2');return c.json({detail:'技能文件传输繁忙，请稍后重试。'},429)}
    active++;try{await next()}finally{active--}
  }
}

export function createStoredCatalogRoutes(identity:IdentityStore,database:PostgresDatabase,blobs:BlobBackend){
  const router=new Hono()
  router.use('*',requireAuth(identity),async(c,next)=>{c.header('Cache-Control','private, no-store');await next()})
  const store=(user:AuthUserRow)=>repository(database,user)
  router.get('/status',async c=>c.json(await store(c.get('user')).status()))
  for(const [path,kind,mode] of [['/skills','skill','visible'],['/mcps','mcp','visible'],['/items',undefined,'visible'],['/me/items',undefined,'mine'],['/admin/items',undefined,'organization'],['/admin/public-items',undefined,'public_review']] as const){
    router.get(path,async c=>{
      const result=await store(c.get('user')).list({kind,mode,limit:number(c.req.query('limit'),50),offset:number(c.req.query('offset'),0)})
      return c.json({...result,items:result.items.map(publicItem)})
    })
  }
  router.get('/items/:id',async c=>c.json(publicItem(await store(c.get('user')).get(c.req.param('id')))))
  router.get('/mcps/:id',async c=>{
    const item=await store(c.get('user')).get(c.req.param('id'));if(item.kind!=='mcp')throw new CatalogStoreError(404,'MCP 不存在。')
    return c.json(publicItem(item))
  })
  router.get('/mcps/:id/runtime',async c=>{
    const query=parse(z.object({version_id:id}).strict(),c.req.query())
    return c.json(await store(c.get('user')).mcpConfiguration(c.req.param('id'),query.version_id))
  })
  router.post('/mcps/publish',body,async c=>{
    const value=parse(publication.extend({id,name:id,version:z.string().min(1).max(128),url:z.string().min(1).max(4096),
      transport:z.enum(['http','sse']).default('http'),description:z.string().max(8000).optional(),readme:z.string().max(64000).optional(),
      dependencies:z.array(z.object({id,version:z.string().min(1).max(128).optional()}).strict()).max(32).optional()}).strict(),await c.req.json())
    if(value.item_id!==undefined&&value.item_id!==value.id)throw new CatalogStoreError(422,'MCP ID 与选定的资源不一致。')
    const result=await store(c.get('user')).publish({id:value.id,kind:'mcp',name:value.name,version:value.version,description:value.description,
      scope:value.scope,workspaceId:value.workspace_id,expectedRevision:value.expected_revision,dependencies:value.dependencies,
      metadata:{url:value.url,transport:value.transport,readme:value.readme??''}})
    return c.json({item:publicItem(result.item),version:publicVersion(result.version)},201)
  })
  router.get('/skills/:id',async c=>{
    const item=await store(c.get('user')).get(c.req.param('id'));if(item.kind!=='skill')throw new CatalogStoreError(404,'技能不存在。')
    return c.json(publicItem(item))
  })
  router.get('/items/:id/versions',async c=>{
    const result=await store(c.get('user')).versions(c.req.param('id'),number(c.req.query('limit'),50),number(c.req.query('offset'),0))
    return c.json({...result,items:result.items.map(publicVersion)})
  })
  router.post('/items/:id/versions/:version/review',body,async c=>{
    const value=parse(z.object({status:z.enum(['approved','rejected','revoked']),item_revision:revision,review_revision:revision,reason:z.string().max(1000).optional()}).strict(),await c.req.json())
    return c.json(publicVersion(await store(c.get('user')).review(c.req.param('id'),c.req.param('version'),value.status,value.item_revision,value.review_revision,value.reason)))
  })
  router.patch('/items/:id',body,async c=>{
    const value=parse(z.object({lifecycle_status:z.enum(['active','unlisted','suspended','deleted']),expected_revision:revision,reason:z.string().max(1000).optional()}).strict(),await c.req.json())
    return c.json(publicItem(await store(c.get('user')).lifecycle(c.req.param('id'),value.lifecycle_status,value.expected_revision,value.reason)))
  })
  router.post('/skills/publish',transferLimit(2),bodyLimit({maxSize:catalogLimits.archive+1024*1024,onError:c=>c.json({detail:'上传内容不能超过 51 MiB。'},413)}),async c=>{
    const form=await c.req.formData().catch(()=>{throw new CatalogStoreError(422,'技能上传表单无效。')}),mode=form.get('mode')
    const allowed=new Set(['mode','archive','files','manifest','scope','workspace_id','item_id','expected_revision'])
    if([...form.keys()].some(key=>!allowed.has(key))||[...allowed].some(key=>key!=='files'&&form.getAll(key).length>1))throw new CatalogStoreError(422,'技能上传参数无效。')
    const options=parse(publication,{
      ...(form.has('scope')?{scope:form.get('scope')}:{}),...(form.has('workspace_id')?{workspace_id:form.get('workspace_id')}:{}),
      ...(form.has('item_id')?{item_id:form.get('item_id')}:{}),
      ...(form.has('expected_revision')?{expected_revision:number(String(form.get('expected_revision')),NaN)}:{}),
    })
    let bytes:Buffer,entries:Map<string,Buffer>
    if(mode==='zip'){
      const file=form.get('archive');if(!(file instanceof File)||form.has('files')||form.has('manifest'))throw new CatalogStoreError(422,'请选择一个 ZIP 技能包。')
      if(file.size>catalogLimits.archive)throw new CatalogArchiveError(413,'技能包不能超过 50 MiB。')
      bytes=Buffer.from(await file.arrayBuffer());entries=await readCatalogArchive(bytes)
    }else if(mode==='folder'){
      if(form.has('archive')||typeof form.get('manifest')!=='string')throw new CatalogStoreError(422,'文件夹上传需要文件清单。')
      const manifest=parse(z.object({files:z.array(z.object({path:z.string().min(1).max(1024)}).strict()).max(catalogLimits.entries)}).strict(),JSON.parse(String(form.get('manifest'))))
      entries=await readCatalogFolder(manifest.files,form.getAll('files') as File[]);bytes=packCatalogFolder(entries)
    }else throw new CatalogStoreError(422,'上传模式无效。')
    const card=catalogSkillCard(entries),input:CatalogPublishInput={...card,kind:'skill',scope:options.scope,workspaceId:options.workspace_id,expectedRevision:options.expected_revision}
    if(options.item_id!==undefined&&card.id!==options.item_id)throw new CatalogStoreError(422,'技能包 ID 与选定的技能不一致。')
    const repo=store(c.get('user'));await repo.authorizePublication(input)
    const sha256=digest(bytes),blob=await blobs.put('catalog','skill.zip',bytes)
    if(blob.size!==bytes.length||blob.sha256!==sha256||!/^catalog\/[a-f0-9]{24,64}\.zip$/.test(blob.ref))throw new Error('Invalid catalog blob receipt')
    const persisted=await blobs.get(blob.ref,catalogLimits.archive)
    if(!persisted||persisted.length!==bytes.length||digest(persisted)!==sha256)throw new Error('Catalog blob verification failed')
    const result=await repo.publish({...input,blob:{ref:blob.ref,sha256,size:bytes.length}})
    return c.json({item:publicItem(result.item),version:publicVersion(result.version)},201)
  })
  router.get('/skills/:id/download',transferLimit(4),async c=>{
    const repo=store(c.get('user')),item=c.req.param('id'),requested=c.req.query('version_id'),first=await repo.downloadArtifact(item,requested)
    if(first.kind!=='skill'||!first.blob_ref||!first.sha256)throw new CatalogStoreError(404,'技能包不存在。')
    const bytes=await blobs.get(first.blob_ref,catalogLimits.archive)
    // Read the same immutable version again; a new current version must not
    // accidentally authorize bytes from a now-revoked previous version.
    const current=await repo.downloadArtifact(item,first.id)
    if(current.review_revision!==first.review_revision||current.catalog_epoch!==first.catalog_epoch||current.lifecycle_status!==first.lifecycle_status)throw new CatalogStoreError(409,'技能审核或访问权限已变化，请重新下载。')
    if(!bytes)throw new CatalogStoreError(404,'技能包不存在。')
    if(bytes.length!==first.size||digest(bytes)!==first.sha256)throw new Error('Catalog artifact integrity failure')
    return new Response(new Uint8Array(bytes),{headers:{'Content-Type':'application/zip','Content-Disposition':'attachment; filename="skill.zip"','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}})
  })
  router.get('/installs',async c=>c.json(await store(c.get('user')).installs(parse(id.optional(),c.req.query('workspace_id')),number(c.req.query('limit'),100),number(c.req.query('offset'),0))))
  router.post('/items/:id/install',body,async c=>{
    const value=parse(z.object({workspace_id:id,version_id:id.optional(),expected:grant.optional()}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).install(value.workspace_id,c.req.param('id'),value.version_id,value.expected),201)
  })
  router.delete('/items/:id/install',body,async c=>{
    const value=parse(z.object({workspace_id:id,expected:grant}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).uninstall(value.workspace_id,c.req.param('id'),value.expected))
  })
  return router
}

export function createStoredAgentCatalogRoutes(identity:IdentityStore,database:PostgresDatabase){
  const router=new Hono(),auth=requireAuth(identity)
  for(const path of ['/agents/:id/portable-skills','/agents/:id/portable-skills/*','/agents/:id/catalog-bindings','/agents/:id/catalog-bindings/*'])router.use(path,auth,body,async(c,next)=>{c.header('Cache-Control','private, no-store');await next()})
  const store=(user:AuthUserRow)=>repository(database,user)
  router.get('/agents/:id/portable-skills',async c=>c.json(await store(c.get('user')).portableSkills(c.req.param('id'),number(c.req.query('limit'),100),number(c.req.query('offset'),0),parse(z.enum(['true','false']).optional(),c.req.query('include_disabled'))==='true')))
  router.post('/agents/:id/portable-skills',async c=>{
    const value=parse(z.object({catalog_item_id:id,version_id:id.optional(),expected:grant.optional()}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).attach(c.req.param('id'),value.catalog_item_id,value.version_id,value.expected),201)
  })
  router.delete('/agents/:id/portable-skills/:binding',async c=>{
    const value=parse(z.object({expected:grant}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).detach(c.req.param('id'),c.req.param('binding'),value.expected))
  })
  router.get('/agents/:id/catalog-bindings',async c=>c.json(await store(c.get('user')).bindings(c.req.param('id'),parse(id,c.req.query('workspace_id')),number(c.req.query('limit'),100),number(c.req.query('offset'),0))))
  router.post('/agents/:id/catalog-bindings',async c=>{
    const value=parse(z.object({workspace_id:id,catalog_item_id:id,expected:grant.optional()}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).bind(c.req.param('id'),value.workspace_id,value.catalog_item_id,value.expected),201)
  })
  router.delete('/agents/:id/catalog-bindings/:binding',async c=>{
    const value=parse(z.object({workspace_id:id,expected:grant}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).unbind(c.req.param('id'),value.workspace_id,c.req.param('binding'),value.expected,true))
  })
  return router
}
