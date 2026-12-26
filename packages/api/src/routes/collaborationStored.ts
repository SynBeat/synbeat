import { agentPortrait } from '../assets/officialAvatars.js'
import { Hono } from 'hono'
import { createHash } from 'node:crypto'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { AuthUserRow,IdentityStore } from '@synbeat/core'
import { CollaborationStoreError,type SharedCollaborationStore,type TenantScope,type PostgresRoomInvitationStore } from '@synbeat/core/postgres'
import { requireAuth } from './auth.js'
import type {StoredWorkspaceFilesOptions} from './workspaceFilesStored.js'
import {WorkspaceFilesError,workspaceRelativePath} from '../storage/postgresWorkspaceFiles.js'

function roomPortraits(room:Awaited<ReturnType<SharedCollaborationStore['getRoom']>>,summary=false) {
  return {...room,avatar_members:room.avatar_members.map(member=>{
    if(member.kind!=='agent')return member
    const {avatarDataUrl,avatarAsset}=agentPortrait(member.avatar_data_url,summary)
    return {...member,avatar_data_url:avatarDataUrl,avatar_asset:avatarAsset}
  })}
}

const id=z.string().min(1).max(200),name=z.string().trim().min(1).max(120),version=z.number().int().positive().max(2147483646)
const role=z.enum(['owner','manager','member','viewer']),userId=z.number().int().positive().max(2147483647)
const joinConsent=z.boolean()
const createRoom=z.object({name,description:z.string().max(4000).optional(),workspace_id:id.optional(),user_ids:z.array(z.union([userId,id])).max(100).optional(),
  agent_ids:z.array(id).max(64).optional(),conversation_kind:z.enum(['collaboration','agent_team']).optional(),steward_agent_id:id.optional(),
  authorize_agent_execution:joinConsent.optional()}).strict()
const updateSpace=z.object({version,name:name.optional(),status:z.enum(['active','archived']).optional()}).strict()
const changeMember=z.object({version,role}).strict()
const skillGrant=z.object({binding_id:id,item_id:id,version_id:id,grant_id:z.string().uuid(),revision:version}).strict()
const skillFields={portable_skill_ids:z.array(id).max(64).optional(),portable_skill_grants:z.array(skillGrant).max(64).optional()}
function selectedSkills(body:{portable_skill_ids?:string[];portable_skill_grants?:z.infer<typeof skillGrant>[]}) {
  const grants=body.portable_skill_grants??[],ids=body.portable_skill_ids??[]
  if(ids.length!==grants.length||new Set(ids).size!==ids.length||grants.some(g=>!ids.includes(g.item_id)))throw new CollaborationStoreError(422,'请重新读取技能及其授权版本。')
  return grants
}
const number=(v:string|undefined,fallback:number)=>v===undefined?fallback:/^\d+$/.test(v)?Number(v):NaN
function parse<T>(schema:z.ZodType<T,z.ZodTypeDef,unknown>,v:unknown):T {const result=schema.safeParse(v);if (!result.success) throw new CollaborationStoreError(422,'共享空间或群聊参数无效。');return result.data}

export function createStoredCollaborationRoutes(identity:IdentityStore,repository:(scope:TenantScope)=>SharedCollaborationStore,invitations:(scope:TenantScope)=>PostgresRoomInvitationStore,
  execution:{available:()=>boolean;wake:()=>void;networkAvailable?:()=>boolean},workspaceFiles?:StoredWorkspaceFilesOptions) {
  const router=new Hono()
  const executionConsent=(value:boolean|undefined)=>value===true?{read_only:false,permission_mode:'request' as const,network_enabled:Boolean(execution.networkAvailable?.())}:value
  const authenticate=requireAuth(identity),limitBody=bodyLimit({maxSize:512*1024,onError:c=>c.json({detail:'群聊请求过大。'},413)})
  const limitAttachments=bodyLimit({maxSize:21*1024*1024,onError:c=>c.json({detail:'单条群消息附件合计不能超过 20 MiB。'},413)})
  router.use('*',async(c,next)=> {
    if (!/^\/api\/(?:shared-workspaces|hub\/rooms)(?:\/|$)/.test(c.req.path)) return next()
    return authenticate(c,next)
  })
  router.use('*',async(c,next)=> {
    if (!/^\/api\/(?:shared-workspaces|hub\/rooms)(?:\/|$)/.test(c.req.path)) return next()
    if(c.req.method==='POST'&&/^\/api\/hub\/rooms\/[^/]+\/messages$/.test(c.req.path)&&c.req.header('content-type')?.includes('multipart/form-data'))return limitAttachments(c,next)
    return limitBody(c,next)
  })
  const store=(user:AuthUserRow)=>repository({organizationId:(user as any).__membership.organizationId,userId:user.id})
  const invites=(user:AuthUserRow)=>invitations({organizationId:(user as any).__membership.organizationId,userId:user.id})
  router.use('/hub/rooms/*',async(c,next)=>{if(c.req.path.includes('/invitations'))c.header('Cache-Control','no-store');await next()})
  for(const action of ['preview','accept'] as const)router.post('/hub/rooms/invitations/'+action,async c=>{
    const body=parse(z.object({code:z.string().trim().regex(/^[A-Za-z0-9_-]{32}$/)}).strict(),await c.req.json())
    return c.json(await invites(c.get('user'))[action](body.code))
  })
  router.get('/hub/rooms/:id/invitations',async c=>c.json(await invites(c.get('user')).list(c.req.param('id'))))
  router.post('/hub/rooms/:id/invitations',async c=>{
    const body=parse(z.object({join_organization:z.boolean().optional()}).strict(),await c.req.json())
    return c.json(await invites(c.get('user')).create(c.req.param('id'),body.join_organization),201)
  })
  router.delete('/hub/rooms/:id/invitations/:invitationId',async c=>c.json(await invites(c.get('user')).revoke(c.req.param('id'),c.req.param('invitationId'))))
  router.get('/shared-workspaces',async c=>c.json({items:await store(c.get('user')).workspaces(number(c.req.query('limit'),100),number(c.req.query('offset'),0))}))
  router.post('/shared-workspaces',async c=>c.json(await store(c.get('user')).createWorkspace(parse(z.object({name}).strict(),await c.req.json()).name),201))
  router.get('/shared-workspaces/:id',async c=>c.json(await store(c.get('user')).getWorkspace(c.req.param('id'))))
  router.patch('/shared-workspaces/:id',async c=>{const body=parse(updateSpace,await c.req.json());return c.json(await store(c.get('user')).updateWorkspace(c.req.param('id'),body.version,body))})
  router.get('/shared-workspaces/:id/members',async c=>c.json({items:await store(c.get('user')).members(c.req.param('id'),number(c.req.query('limit'),100),number(c.req.query('offset'),0))}))
  router.post('/shared-workspaces/:id/members',async c=> {
    const body=parse(z.object({user_id:userId,role:role.optional()}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).addMember(c.req.param('id'),body.user_id,body.role),201)
  })
  router.patch('/shared-workspaces/:id/members/:userId',async c=> {
    const body=parse(changeMember,await c.req.json())
    return c.json(await store(c.get('user')).changeMember(c.req.param('id'),parse(userId,number(c.req.param('userId'),NaN)),body.version,{role:body.role}))
  })
  router.delete('/shared-workspaces/:id/members/:userId',async c=>c.json(await store(c.get('user')).changeMember(c.req.param('id'),parse(userId,number(c.req.param('userId'),NaN)),parse(version,number(c.req.query('version'),NaN)),{remove:true})))
  router.get('/hub/rooms',async c=>c.json({items:(await store(c.get('user')).rooms(number(c.req.query('limit'),100),number(c.req.query('offset'),0),parse(z.enum(['active','archived']).optional(),c.req.query('status')))).map(room=>roomPortraits(room,c.req.query('view')==='summary'))}))
  router.post('/hub/rooms',async c=> {
    const body=parse(createRoom,await c.req.json()),repo=store(c.get('user')),people:number[]=[]
    for(const person of body.user_ids??[])people.push(typeof person==='number'?person:await repo.resolveUser(person))
    return c.json(await repo.createRoom({name:body.name,description:body.description,workspaceId:body.workspace_id,userIds:people,
      agentIds:body.agent_ids,conversationKind:body.conversation_kind,stewardAgentId:body.steward_agent_id,authorizeAgentExecution:executionConsent(body.authorize_agent_execution)}).then(roomPortraits),201)
  })
  router.get('/hub/rooms/:id',async c=>c.json(await store(c.get('user')).getRoom(c.req.param('id')).then(roomPortraits)))
  router.patch('/hub/rooms/:id/agent-team',async c=>{
    const body=parse(z.object({version,name,description:z.string().max(4000),agent_ids:z.array(id).min(2).max(8),steward_agent_id:id,
      members:z.array(z.object({agent_id:id,version,grant_id:z.string().uuid()}).strict()).max(8),authorize_agent_execution:joinConsent.optional()}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).updateAgentTeam(c.req.param('id'),{...body,authorize_agent_execution:executionConsent(body.authorize_agent_execution)}).then(roomPortraits))
  })
  router.patch('/hub/rooms/:id',async c=> {
    const body=parse(z.object({version,name:name.optional(),description:z.string().max(4000).optional()}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).updateRoom(c.req.param('id'),body.version,body).then(roomPortraits))
  })
  router.delete('/hub/rooms/:id/archive',async c=>{
    const expected=parse(version,number(c.req.query('version'),NaN))
    return c.json(await store(c.get('user')).deleteArchivedRoom(c.req.param('id'),expected))
  })
  router.post('/hub/rooms/:id/archive',async c=> {
    const body=parse(z.object({version}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).updateRoom(c.req.param('id'),body.version,{archive:true}).then(roomPortraits))
  })
  router.get('/hub/rooms/:id/members',async c=> {
    c.header('Cache-Control','no-store')
    const page=await store(c.get('user')).roomMembers(c.req.param('id'),number(c.req.query('limit'),100),number(c.req.query('offset'),0))
    return c.json({...page,items:page.items.map(member=>member.subject_type==='agent'
      ? {...member,agent:{...member.agent,...agentPortrait(member.agent.avatarDataUrl)}} : member)})
  })
  router.post('/hub/rooms/:id/members',async c=> {
    const body=parse(z.discriminatedUnion('subject_type',[
      z.object({subject_type:z.literal('user'),subject_id:id}).strict(),
      z.object({subject_type:z.literal('agent'),subject_id:id,memory_entries:z.array(z.string()).max(512).optional(),authorize_execution:joinConsent.optional(),...skillFields}).strict(),
    ]),await c.req.json()),repo=store(c.get('user')),room=c.req.param('id')
    if(body.subject_type==='agent')return c.json(await repo.addAgent(room,body.subject_id,body.memory_entries??[],selectedSkills(body),executionConsent(body.authorize_execution)),201)
    const current=await repo.getRoom(room),target=await repo.resolveUser(body.subject_id)
    return c.json({...await repo.addMember(current.workspace_id,target),subject_id:body.subject_id},201)
  })
  router.get('/hub/rooms/:id/members/agent/:agentId/memory',async c=> {
    c.header('Cache-Control','no-store')
    return c.json(await store(c.get('user')).getAgentMemory(c.req.param('id'),c.req.param('agentId')))
  })
  router.patch('/hub/rooms/:id/members/agent/:agentId/assets',async c=> {
    const body=parse(z.object({memory_entries:z.array(z.string()).max(512),...skillFields,version,grant_id:z.string().uuid()}).strict(),await c.req.json())
    const saved=await store(c.get('user')).updateAgentMemory(c.req.param('id'),c.req.param('agentId'),body.memory_entries,body.version,body.grant_id,
      body.portable_skill_ids===undefined&&body.portable_skill_grants===undefined?undefined:selectedSkills(body))
    c.header('Cache-Control','no-store')
    return c.json({room_id:c.req.param('id'),agent_id:c.req.param('agentId'),...saved})
  })
  router.delete('/hub/rooms/:id/members/:subjectType/:subjectId',async c=> {
    const repo=store(c.get('user')),room=c.req.param('id'),subject=c.req.param('subjectId'),expected=parse(version,number(c.req.query('version'),NaN))
    if(c.req.param('subjectType')==='agent')await repo.removeAgent(room,subject,expected,parse(z.string().uuid(),c.req.query('grant_id')))
    else if(c.req.param('subjectType')==='user') {
      const current=await repo.getRoom(room),target=await repo.resolveUser(subject)
      await repo.changeMember(current.workspace_id,target,expected,{remove:true})
    }else throw new CollaborationStoreError(422,'成员类型无效。')
    return c.json({ok:true})
  })
  router.post('/hub/rooms/:id/agents',async c=> {
    const body=parse(z.object({agent_id:id,memory_entries:z.array(z.string()).max(512).optional(),...skillFields}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).addAgent(c.req.param('id'),body.agent_id,body.memory_entries??[],selectedSkills(body)),201)
  })
  router.delete('/hub/rooms/:id/agents/:agentId',async c=> {
    await store(c.get('user')).removeAgent(c.req.param('id'),c.req.param('agentId'),parse(version,number(c.req.query('version'),NaN)),parse(z.string().uuid(),c.req.query('grant_id')))
    return c.json({status:'removed'})
  })
  router.get('/hub/rooms/:id/messages',async c=>{
    const before=c.req.query('before'),after=c.req.query('after'),legacy=c.req.query('after_sequence')
    if([before,after,legacy].filter(v=>v!==undefined).length>1)throw new CollaborationStoreError(422,'分页参数不能同时使用。')
    c.header('Cache-Control','no-store')
    return c.json(await store(c.get('user')).chatMessages(c.req.param('id'),number(c.req.query('limit'),100),
      {...(before===undefined?{}:{before:number(before,0)}),...(after===undefined&&legacy===undefined?{}:{after:number(after??legacy,0)})}))
  })
  router.get('/hub/rooms/:id/messages/:messageId',async c=>c.json(await store(c.get('user')).getMessage(c.req.param('id'),c.req.param('messageId'))))
  for(const action of ['pin','unpin'] as const)router.post('/hub/rooms/:id/messages/:messageId/'+action,async c=>
    c.json(await store(c.get('user')).pinMessage(c.req.param('id')!,c.req.param('messageId')!,action==='pin')))
  router.post('/hub/rooms/:id/messages',async c=> {
    const repo=store(c.get('user')),roomId=c.req.param('id'),contentType=c.req.header('content-type')??''
    const mentions=z.array(z.object({start:z.number().int().min(0).max(65535),kind:z.enum(["agent","user"]),id}).strict()).max(128).optional()
    const common={mentions,request_id:id,work_delegation_id:id.optional(),reply_to_message_id:id.nullable().optional()},content=z.string().min(1).max(65536)
    let input:Parameters<SharedCollaborationStore['postMessage']>[1]
    if(contentType.includes('multipart/form-data')){
      if(!workspaceFiles)throw new WorkspaceFilesError(503,'群文件服务尚未配置。')
      const room=await repo.getRoom(roomId)
      if(room.my_role==='viewer')throw new CollaborationStoreError(403,'当前成员没有发送权限。')
      if(room.status!=='active')throw new CollaborationStoreError(409,'群聊已归档。')
      const form=await c.req.formData(),entries=form.getAll('files')
      const fields=['request_id','message','thread_key','reply_to_message_id','work_delegation_id','mentions']
      if([...form.keys()].some(key=>key!=='files'&&!fields.includes(key))||fields.some(key=>form.getAll(key).length>1)||!entries.length||entries.length>10)
        throw new CollaborationStoreError(422,'请提供 1 至 10 个群附件。')
      const body=parse(z.object({...common,mentions:z.preprocess(value=>{if(typeof value!=='string')return value;try{return JSON.parse(value)}catch{return null}},mentions),message:z.string().max(65536),thread_key:z.literal('general').optional()}),Object.fromEntries(fields.filter(key=>form.has(key)).map(key=>[key,form.get(key)])))
      const uploads=entries.map(file=>{
        if(!(file instanceof File))throw new CollaborationStoreError(422,'附件格式无效。')
        const name=file.name.normalize('NFC')
        workspaceRelativePath(name)
        if(name.startsWith('.')||name.includes('/')||Buffer.byteLength(name)>255)throw new CollaborationStoreError(422,'附件名称无效。')
        return {file,name,type:file.type.length<=200&&!/[\x00-\x1f\x7f]/.test(file.type)&&file.type||'application/octet-stream'}
      })
      if(uploads.reduce((sum,{file})=>sum+file.size,0)>20*1024*1024)throw new WorkspaceFilesError(413,'单条群消息附件合计不能超过 20 MiB。')
      const bytes=await Promise.all(uploads.map(async({file})=>new Uint8Array(await file.arrayBuffer())))
      await workspaceFiles.releaseIdle?.(room.organization_id,room.workspace_id)
      input={mentions:body.mentions,workDelegationId:body.work_delegation_id,requestId:body.request_id,text:body.message.trim(),replyToMessageId:body.reply_to_message_id??undefined,attachments:{
        files:uploads.map(({name,type},index)=>({name,type,size:bytes[index].length,sha256:createHash('sha256').update(bytes[index]).digest('hex')})),
        publish:(context,paths)=>{c.req.raw.signal.throwIfAborted();workspaceFiles.files.publishRoomAttachments(context,paths,bytes)}}}
    }else {
      if(!contentType.includes('application/json'))throw new CollaborationStoreError(422,'群消息格式无效。')
      const body=parse(z.union([z.object({...common,text:content}).strict(),z.object({...common,message:content,thread_key:z.literal('general').optional()}).strict()]),await c.req.json())
      input={mentions:body.mentions,workDelegationId:body.work_delegation_id,requestId:body.request_id,text:'text' in body?body.text:body.message,replyToMessageId:body.reply_to_message_id??undefined}
    }
    const message=await repo.postMessage(roomId,{...input,senderUsername:(c.get('user') as AuthUserRow).username},execution.available)
    try{execution.wake()}catch{}
    return c.json(message,201)
  })
  router.post('/hub/rooms/:id/relay',async c=>{
    const body=parse(z.object({request_id:z.string().min(1).max(200).optional(),to_agent:z.string().trim().min(1).max(200),
      intent:z.enum(['request','result','fyi']),content:z.string().trim().min(1).max(2000),source_message_id:z.string().min(1).max(200)}).strict(),await c.req.json())
    const result=await store(c.get('user')).relayMessage(c.req.param('id'),{requestId:body.request_id,toAgent:body.to_agent,
      intent:body.intent,content:body.content,sourceMessageId:body.source_message_id},execution.available)
    try{execution.wake()}catch{}
    return c.json(result,201)
  })
  router.patch('/hub/rooms/:id/announcement',async c=>{
    const body=parse(z.object({announcement:z.string().max(2000),version}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).updateAnnouncement(c.req.param('id'),body.announcement,body.version).then(roomPortraits))
  })
  router.post('/hub/rooms/:id/messages/read',async c=> {
    const body=parse(z.object({last_read_sequence:z.number().int().nonnegative().max(2147483647)}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).markRead(c.req.param('id'),body.last_read_sequence))
  })
  return router
}
