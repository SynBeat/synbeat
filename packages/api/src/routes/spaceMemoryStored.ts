import {Hono} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {MemoryStoreError,PostgresSpaceMemoryStore,type PostgresDatabase} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'

const content=z.string().max(131072),requestId=z.string().min(1).max(200),version=z.number().int().positive().max(2147483645)
const create=z.object({request_id:requestId,proposed_content:content.optional(),expected_content:z.string().max(524288).optional(),expected_workspace_id:z.string().max(200).optional(),source_from_sequence:version.optional()}).strict()
function parse<T>(schema:z.ZodType<T,z.ZodTypeDef,unknown>,value:unknown):T {const result=schema.safeParse(value);if(!result.success)throw new MemoryStoreError(422,'空间记忆内容、版本或请求参数无效。');return result.data}
export function createStoredSpaceMemoryRoutes(identity:IdentityStore,database:PostgresDatabase) {
  const router=new Hono(),auth=requireAuth(identity),limit=bodyLimit({maxSize:1024*1024,onError:c=>c.json({detail:'空间记忆请求过大。'},413)})
  for(const path of ['/workspace/workspaces/:id/memory','/hub/rooms/:id/memory','/hub/rooms/:id/memory-proposals','/hub/rooms/:id/memory-proposals/*']) {
    router.use(path,auth,limit,async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  }
  const store=(user:AuthUserRow)=>new PostgresSpaceMemoryStore(database,{userId:user.id,organizationId:(user as any).__membership.organizationId})
  router.get('/workspace/workspaces/:id/memory',async c=>c.json(await store(c.get('user')).get(c.req.param('id'))))
  router.put('/workspace/workspaces/:id/memory',async c=>{
    const body=parse(z.object({content,expected_version:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).update(c.req.param('id'),body.content,body.expected_version))
  })
  router.get('/hub/rooms/:id/memory',async c=>c.json(await store(c.get('user')).getRoom(c.req.param('id'))))
  router.get('/hub/rooms/:id/memory-proposals',async c=>{
    const integer=(value:string|undefined,fallback:number)=>value===undefined?fallback:/^\d+$/.test(value)?Number(value):NaN
    return c.json({items:await store(c.get('user')).proposals(c.req.param('id'),integer(c.req.query('limit'),20),integer(c.req.query('offset'),0))})
  })
  router.post('/hub/rooms/:id/memory-proposals',async c=>c.json(await store(c.get('user')).createProposal(c.req.param('id'),parse(create,await c.req.json())),201))
  router.patch('/hub/rooms/:id/memory-proposals/:proposal',async c=>{
    const body=parse(z.object({proposed_content:content,version}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).editProposal(c.req.param('id'),c.req.param('proposal'),body.proposed_content,body.version))
  })
  for(const action of ['apply','reject'] as const)router.post('/hub/rooms/:id/memory-proposals/:proposal/'+action,async c=>{
    const body=parse(z.object({version}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).review(c.req.param('id')!,c.req.param('proposal')!,action,body.version))
  })
  router.post('/hub/rooms/:id/memory-proposals/:proposal/rollback',async c=>{
    const body=parse(z.object({request_id:requestId}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).rollback(c.req.param('id'),c.req.param('proposal'),body.request_id),201)
  })
  return router
}
