import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { AuthUserRow, IdentityStore } from '@synbeat/core'
import { modelProviderKinds, ModelStoreError, officialModelPools, type ModelProviderRecord, type ModelProviderStore, type OfficialProviderPoolInfo, type PostgresDatabase, type TenantScope } from '@synbeat/core/postgres'
import { requireAuth } from './auth.js'

const capability=z.object({imageInput:z.boolean().optional(),reasoning:z.boolean().optional(),thinkingRequired:z.boolean().optional(),
  contextWindow:z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),maxOutputTokens:z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional()}).strict()
const fields={name:z.string().trim().min(1).max(120),kind:z.enum(modelProviderKinds),base_url:z.string().max(2048),
  models:z.array(z.string().min(1).max(256)).max(200),model_capabilities:z.record(capability),enabled:z.boolean(),api_key:z.string().max(8192)}
const version=z.number().int().positive().max(2147483646)
const create=z.object(fields).partial().extend({name:fields.name,shared:z.boolean().optional()}).strict()
const update=z.object(fields).partial().extend({version,clear_api_key:z.boolean().optional()}).strict()
function parse<T>(schema:z.ZodType<T,z.ZodTypeDef,unknown>,value:unknown):T {
  const result=schema.safeParse(value)
  if (!result.success) throw new ModelStoreError(422,'模型配置参数无效。')
  return result.data
}
function input(body:Partial<z.infer<typeof create>> & {clear_api_key?:boolean}) {
  return {name:body.name,kind:body.kind,baseUrl:body.base_url,models:body.models,modelCapabilities:body.model_capabilities,
    enabled:body.enabled,apiKey:body.api_key,clearApiKey:body.clear_api_key}
}
/** Explicit safe response allowlist; neither plaintext nor encrypted credential is returned. */
function view(row:ModelProviderRecord,user:AuthUserRow,pools?:Map<string,OfficialProviderPoolInfo>) {
  const pool=pools?.get(`${row.organizationId}:${row.id}`)
  const officialPool=Boolean(pool&&pool.models.length>0)
  const officialModels=officialPool?row.models.filter(model=>pool!.models.includes(model)):undefined
  return {id:row.id,organizationId:row.organizationId,kind:row.kind,name:row.organizationName?`${row.name} · ${row.organizationName}`:row.name,
    baseUrl:row.baseUrl,models:row.models,modelCapabilities:row.modelCapabilities,enabled:row.enabled,
    shared:row.userId===null,can_manage:row.canManage,user_id:row.userId,owner:row.userId===null?'organization':user.username,
    api_key_set:row.apiKeySet,created_at:row.createdAt,updated_at:row.updatedAt,version:row.version,
    ...(officialPool?{official_pool:true,official_models:officialModels,official_default_model:pool!.defaultModel}:{}) }
}
const number=(raw:string|undefined,fallback:number)=>raw===undefined?fallback:/^\d+$/.test(raw)?Number(raw):NaN

export function createStoredModelProviderRoutes(identity:IdentityStore,repository:(scope:TenantScope)=>ModelProviderStore,database?:PostgresDatabase) {
  const router=new Hono()
  router.use('*',requireAuth(identity))
  router.use('*',async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  router.use('*',bodyLimit({maxSize:128*1024,onError:c=>c.json({detail:'模型配置请求过大。'},413)}))
  const scope=(user:AuthUserRow):TenantScope=>({userId:user.id,organizationId:(user as any).__membership.organizationId})
  const store=(user:AuthUserRow)=>repository(scope(user))
  const loadPools=async(user:AuthUserRow)=>{
    if(!database)return undefined
    try{return await officialModelPools(database,scope(user))}
    catch{return undefined}
  }
  router.get('/',async c=> {
    const user=c.get('user') as AuthUserRow
    const [items,pools]=await Promise.all([store(user).list(number(c.req.query('limit'),100),number(c.req.query('offset'),0)),loadPools(user)])
    return c.json({items:items.map(row=>view(row,user,pools))})
  })
  router.get('/:id',async c=> {
    const user=c.get('user') as AuthUserRow
    const [row,pools]=await Promise.all([store(user).get(c.req.param('id')),loadPools(user)])
    return c.json(view(row,user,pools))
  })
  router.post('/',async c=> {
    const user=c.get('user') as AuthUserRow,body=parse(create,await c.req.json())
    return c.json(view(await store(user).create({...input(body),name:body.name,shared:body.shared}),user),201)
  })
  router.patch('/:id',async c=> {
    const user=c.get('user') as AuthUserRow,body=parse(update,await c.req.json())
    const [row,pools]=await Promise.all([store(user).update(c.req.param('id'),body.version,input(body)),loadPools(user)])
    return c.json(view(row,user,pools))
  })
  router.delete('/:id',async c=> {
    const user=c.get('user') as AuthUserRow
    await store(user).remove(c.req.param('id'),parse(version,number(c.req.query('version'),NaN)))
    return c.json({status:'deleted'})
  })
  return router
}
