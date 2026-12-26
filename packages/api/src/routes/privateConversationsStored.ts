import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { AuthUserRow, IdentityStore } from '@synbeat/core'
import { ConversationStoreError, type HistoryCursor, type PrivateAgentRecord, type PrivateConversationStore, type PrivateSessionRecord, type TenantScope } from '@synbeat/core/postgres'
import {PostgresNativeRuntimeStore,PostgresExecutionSettingsStore,PostgresWorkDelegationStore,PostgresConversationStore,PostgresAgentModelStore,type PostgresModelService,type PostgresDatabase} from '@synbeat/core/postgres'
import { runtimeCatalogEntry } from '@synbeat/types'
import { agentPortrait } from '../assets/officialAvatars.js'
import { validateAvatarDataUrl } from '../avatar.js'
import { requireAuth } from './auth.js'

const name = z.string().trim().min(1).max(80), id = z.string().min(1).max(200), version = z.number().int().positive()
const agentFields = { name, runtime_binding:z.object({connection_id:z.string().uuid().nullable(),expected_revision:z.number().int().nonnegative()}).strict(), harness_kind:z.string().max(80), harness_config:z.record(z.unknown()),
  capabilities:z.array(z.string().min(1).max(100)).max(100), llm_provider:z.string().max(200),llm_model:z.string().max(200).nullable(), avatar_data_url:z.string().nullable() }
const createAgent = z.object(agentFields).partial().extend({name}).strict()
const updateAgent = z.object(agentFields).partial().extend({version:version.optional(),expected_revision:version.optional()}).strict()
  .refine(v=>(v.version!==undefined||v.expected_revision!==undefined)&&(!(v.version&&v.expected_revision)||v.version===v.expected_revision))
const createSession = z.object({workspace_id:id.optional(),title:name.optional()}).strict()
const createWorkspace = z.object({name:z.string().trim().min(1).max(120)}).strict()
const updateWorkspace = z.object({version,name:z.string().trim().min(1).max(120).optional(),status:z.enum(['active','archived']).optional()}).strict()
function parse<T>(schema:z.ZodType<T,z.ZodTypeDef,unknown>,value:unknown):T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new ConversationStoreError(422,'请求参数无效，请检查字段和资源版本。')
  return parsed.data
}
const number = (value:string | undefined,fallback:number) => value === undefined ? fallback : /^\d+$/.test(value) ? Number(value) : NaN
function cursor(raw:string | undefined): HistoryCursor | undefined {
  if (raw === undefined) return undefined
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(raw)) throw new ConversationStoreError(422,'历史分页游标无效。')
  try { return parse(z.object({turn:z.number().int().nonnegative().max(2147483647),message:z.number().int().nonnegative().max(2147483647)}).strict(),JSON.parse(Buffer.from(raw,'base64url').toString('utf8'))) }
  catch { throw new ConversationStoreError(422,'历史分页游标无效。') }
}
export const sessionDto = (s:PrivateSessionRecord) => ({ id:s.id,system_session_id:s.id,agent_id:s.agentId,workspace_id:s.workspaceId,
  title:s.title,scope:s.scope,created_at:s.createdAt,closed_at:s.closedAt,version:s.version,
  ...(s.lastSequence>0?{has_managed_history:true}:{}),
  // "shared" means a canonical Hub conversation across the user's clients;
  // it is not a workspace/organization read grant. Private SQL RLS still applies.
  storage:'hub',shared:true,execution_kind:'hub-loop',execution_preference:'cloud_loop',room_id:null,work_item_id:null,task_id:null })
const agentDto = (a:PrivateAgentRecord,user:AuthUserRow,summary=false) => ({...a,...agentPortrait(a.avatarDataUrl,summary),revision:a.version,createdBy:user.username,llmProvider:null,
  ...(summary ? {summary:true,harnessConfigJson:JSON.stringify({permissionMode:JSON.parse(a.harnessConfigJson).permissionMode})} : {}) })
function agentInput(body:Partial<z.infer<typeof createAgent>>) {
  if (body.harness_kind !== undefined && !runtimeCatalogEntry(body.harness_kind) && body.harness_kind !== 'custom') throw new ConversationStoreError(422,'无效的运行框架。')
  return { ...(body.name === undefined ? {} : {name:body.name}),
    ...(body.harness_kind === undefined ? {} : {harnessKind:body.harness_kind}),
    ...(body.harness_config === undefined ? {} : {harnessConfig:body.harness_config}),
    ...(body.capabilities === undefined ? {} : {capabilities:body.capabilities}),
    ...(body.llm_model === undefined ? {} : {llmModel:body.llm_model}),
    ...(body.avatar_data_url === undefined ? {} : {avatarDataUrl:validateAvatarDataUrl(body.avatar_data_url)}) }
}

/** Migrated private metadata/history endpoints. No request can inject assistant messages or launch a runtime. */
export function createStoredPrivateConversationRoutes(identity:IdentityStore,repository:(scope:TenantScope)=>PrivateConversationStore,database?:PostgresDatabase,models?:PostgresModelService,networkAvailable:()=>boolean=()=>false) {
  const router = new Hono()
  router.use('*',requireAuth(identity))
  router.use('*',bodyLimit({maxSize:1024 * 1024,onError:c => c.json({detail:'请求过大。'},413)}))
  const store = (user:AuthUserRow) => repository({userId:user.id,organizationId:(user as any).__membership.organizationId})
  const scope=(user:AuthUserRow):TenantScope=>({userId:user.id,organizationId:(user as any).__membership.organizationId})
  type RuntimeBinding={connection_id:string|null;revision:number;harness_kind:string|null}
  type ModelBinding={binding_id:string;version:number;provider_id:string;provider_organization_id:string;model:string}
  type Decorations={runtimes:Map<string,RuntimeBinding>;bindings:Map<string,ModelBinding>}
  const noDecorations=():Decorations=>({runtimes:new Map(),bindings:new Map()})
  // One transaction decorates a whole list. Each Agent no longer opens its own.
  const decorations=async(user:AuthUserRow,ids:string[],db=database):Promise<Decorations>=>{
    if(!db||!ids.length)return noDecorations()
    return db.withScope(scope(user),async c=>{
      const runtime=new Map<string,RuntimeBinding>()
      for(const row of (await c.query<RuntimeBinding&{agent_id:string}>('SELECT b.agent_id,b.connection_id,b.revision,n.harness_kind FROM public.agent_runtime_bindings b LEFT JOIN public.native_runtime_connections n ON n.id=b.connection_id WHERE b.agent_id=ANY($1::text[])',[ids])).rows)runtime.set(row.agent_id,row)
      const binding=new Map<string,ModelBinding>()
      if(models)for(const row of (await c.query<ModelBinding&{agent_id:string}>('SELECT agent_id,binding_id,version,provider_id,provider_organization_id,model FROM public.agent_model_bindings WHERE agent_id=ANY($1::text[])',[ids])).rows)binding.set(row.agent_id,row)
      return {runtimes:runtime,bindings:binding}
    })
  }
  const dto=async(a:PrivateAgentRecord,user:AuthUserRow,summary=false,db=database,known?:Decorations)=>{
    const deco=known??await decorations(user,[a.id],db)
    const binding=db&&models?deco.bindings.get(a.id)??null:null
    const runtime=deco.runtimes.get(a.id)
    return {...agentDto(a,user,summary),nativeRuntimeConnectionId:runtime?.connection_id??null,nativeRuntimeRevision:runtime?.revision??0,nativeHarness:runtime?.harness_kind??null,llmProvider:binding?.provider_id??null,llmModel:binding?.model??a.llmModel}
  }
  const save=async(user:AuthUserRow,body:Partial<z.infer<typeof createAgent>>,agentId?:string,revision?:number)=>{
    const perform=async(repo:PrivateConversationStore,db?:PostgresDatabase)=>{
      const runtime=body.runtime_binding
      if(runtime&&!db)throw new ConversationStoreError(422,'此 Hub 不支持原生运行方式。')
      // Lock identities and the binding before taking an existing agent row lock.
      if(runtime&&db&&agentId)await new PostgresNativeRuntimeStore(db,scope(user)).bind(agentId,runtime.connection_id,runtime.expected_revision)
      const agent=agentId?await repo.updateAgent(agentId,revision!,agentInput(body)):await repo.createAgent({...agentInput(body),name:body.name!,harnessKind:body.harness_kind||'pi'})
      if(runtime&&db&&!agentId)await new PostgresNativeRuntimeStore(db,scope(user)).bind(agent.id,runtime.connection_id,runtime.expected_revision)
      if(body.llm_provider!==undefined){
        if(!db||!models)throw new ConversationStoreError(422,'模型服务尚未配置。')
        const bindings=new PostgresAgentModelStore(db,scope(user),models),previous=await bindings.get(agent.id)
        if(body.llm_provider){
          if(!body.llm_model)throw new ConversationStoreError(422,'请选择该服务的模型。')
          await bindings.bind(agent.id,previous?.version??0,body.llm_provider,body.llm_model)
        }else if(previous)await bindings.remove(agent.id,previous.version)
      }
      return dto(await repo.agent(agent.id),user,false,db)
    }
    return database?database.transaction(scope(user),db=>perform(new PostgresConversationStore(db,scope(user)),db)):perform(store(user))
  }
  const decorate=async(user:AuthUserRow,items:PrivateSessionRecord[],db=database)=>{
    if(!db||!items.length)return items.map(sessionDto)
    const ids=items.map(s=>s.id)
    // A native task's content stays on its device. Only return the owning
    // connection so a different client cannot mistake the empty shell for a new chat.
    const [links,native]=await Promise.all([
      new PostgresWorkDelegationStore(db,scope(user)).forSessions(ids),
      db.withScope(scope(user),async c=>new Map((await c.query<{session_id:string;connection_id:string}>(
        `SELECT DISTINCT ON (session_id) session_id,connection_id FROM public.native_runtime_tasks
         WHERE session_id=ANY($1::text[]) ORDER BY session_id,created_at DESC,id DESC`,[ids]
      )).rows.map(r=>[r.session_id,r.connection_id])))
    ])
    return items.map(s=>({...sessionDto(s),...(native.has(s.id)?{native_connection_id:native.get(s.id)}:{}),
      ...(links.has(s.id)?{work_delegation:links.get(s.id)}:{})}))
  }
  router.get('/agents',async c => {
    const user = c.get('user') as AuthUserRow, limit = number(c.req.query('limit'),100), offset = number(c.req.query('offset'),0)
    // The list and its decorations open one transaction, not one each.
    const {agents,known} = database
      ? await database.transaction(scope(user),async db=>{const agents=await new PostgresConversationStore(db,scope(user)).listAgents(limit,offset);return {agents,known:await decorations(user,agents.map(a=>a.id),db)}})
      : {agents:await store(user).listAgents(limit,offset),known:await decorations(user,[])}
    return c.json({items:await Promise.all(agents.map(a=>dto(a,user,c.req.query('view')==='summary',database,known)))})
  })
  router.post('/agents',async c => {
    const user = c.get('user') as AuthUserRow, body = parse(createAgent,await c.req.json())
    return c.json(await save(user,body),201)
  })
  router.get('/agents/:id',async c => {
    const user = c.get('user') as AuthUserRow
    return c.json(await dto(await store(user).agent(c.req.param('id')),user))
  })
  router.patch('/agents/:id',async c => {
    const user = c.get('user') as AuthUserRow, body = parse(updateAgent,await c.req.json())
    return c.json(await save(user,body,c.req.param('id'),body.version??body.expected_revision))
  })
  router.delete('/agents/:id',async c => { await store(c.get('user')).removeAgent(c.req.param('id')); return c.json({status:'deleted'}) })
  router.get('/hub/organizations/current/workspaces',async c => c.json({items:await store(c.get('user')).workspaces(number(c.req.query('limit'),100),number(c.req.query('offset'),0))}))
  router.post('/hub/organizations/current/workspaces',async c => c.json(await store(c.get('user')).createWorkspace(parse(createWorkspace,await c.req.json()).name),201))
  router.patch('/hub/organizations/current/workspaces/:id',async c => {
    const body = parse(updateWorkspace,await c.req.json())
    return c.json(await store(c.get('user')).updateWorkspace(c.req.param('id'),body.version,body))
  })
  for(const path of ['/conversation-workspaces/agents/:id','/hub/conversation-workspaces/agents/:id'])router.get(path,async c => {
    const repo = store(c.get('user')), agent = await repo.agent(c.req.param('id')!)
    const sessionId = c.req.query('session_id'), session = sessionId ? await repo.session(agent.id,sessionId) : null
    return c.json({current_id:session?.workspaceId || agent.workspaceId,items:(await repo.workspaces()).filter(w => w.status === 'active').map(w => ({id:w.id,name:w.name,storage:'hub'})),can_manage:true})
  })
  if(database)router.post('/agents/:id/sessions/:sid/read',async c=>{
    const body=parse(z.object({through_id:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)}).strict(),await c.req.json())
    await new PostgresConversationStore(database,scope(c.get('user'))).markRead(c.req.param('id'),c.req.param('sid'),body.through_id)
    return c.json({status:'read'})
  })
  router.post('/agents/:id/sessions',async c => {
    const body = parse(createSession,await c.req.json())
    return c.json(sessionDto(await store(c.get('user')).createSession(c.req.param('id'),{workspaceId:body.workspace_id,title:body.title})),201)
  })
  router.post('/agents/:id/conversations',async c=> {
    const body=parse(z.object({request_id:id}).strict(),await c.req.json())
    const user=c.get('user') as AuthUserRow,agent=c.req.param('id')
    const session=database?await database.transaction(scope(user),async db=>{
      const repo=new PostgresConversationStore(db,scope(user))
      const created=await repo.createSession(agent,{requestId:body.request_id})
      await new PostgresExecutionSettingsStore(db,scope(user),models).initializeAgentEnvironment(agent,created.id,networkAvailable())
      return repo.session(agent,created.id)
    }):await store(user).createSession(agent,{requestId:body.request_id})
    return c.json(sessionDto(session),201)
  })
  router.get('/agents/:id/sessions',async c => c.json({items:await decorate(c.get('user'),await store(c.get('user')).sessions(c.req.param('id'),number(c.req.query('limit'),100),number(c.req.query('offset'),0)))}))
  router.get('/agents/:id/conversation',async c => {
    const user=c.get('user') as AuthUserRow, agentId = c.req.param('id')
    // The list, the selected chat, its history and decorations share one
    // transaction instead of re-validating the same Agent five times.
    const read=async(repo:PrivateConversationStore,db?:PostgresDatabase)=>{
      const items=await repo.sessions(agentId)
      const requested = c.req.query('session_id'), current = requested ? await repo.session(agentId,requested) : items[0] || null
      const history = current ? await repo.history(agentId,current.id) : {items:[],revision:'0',next:null}
      const decorated=await decorate(user,items,db),selected=current?decorated.find(s=>s.id===current.id)??(await decorate(user,[current],db))[0]:null
      return {items:decorated,current:selected,messages:{items:history.items,revision:history.revision,next_cursor:history.next ? Buffer.from(JSON.stringify(history.next)).toString('base64url') : null}}
    }
    return c.json(database?await database.transaction(scope(user),db=>read(new PostgresConversationStore(db,scope(user)),db)):await read(store(user)))
  })
  router.get('/agents/:id/sessions/:sid/messages',async c => {
    // `latest=1` answers with the newest whole turns; `after` then pages further back.
    const result = await store(c.get('user')).history(c.req.param('id'),c.req.param('sid'),number(c.req.query('limit'),100),cursor(c.req.query('after')),c.req.query('latest')==='1')
    return c.json({items:result.items,revision:result.revision,next_cursor:result.next ? Buffer.from(JSON.stringify(result.next)).toString('base64url') : null})
  })
  router.patch('/agents/:id/sessions/:sid',async c => {
    const body = parse(z.object({version,title:name}).strict(),await c.req.json())
    return c.json((await decorate(c.get('user'),[await store(c.get('user')).renameSession(c.req.param('id'),c.req.param('sid'),body.version,body.title)]))[0])
  })
  router.post('/agents/:id/sessions/:sid/close',async c => {
    const body = parse(z.object({version}).strict(),await c.req.json())
    return c.json((await decorate(c.get('user'),[await store(c.get('user')).closeSession(c.req.param('id'),c.req.param('sid'),body.version)]))[0])
  })
  router.delete('/agents/:id/sessions/:sid',async c => {
    await store(c.get('user')).removeSession(c.req.param('id'),c.req.param('sid'),number(c.req.query('version'),NaN))
    return c.json({status:'deleted'})
  })
  return router
}
