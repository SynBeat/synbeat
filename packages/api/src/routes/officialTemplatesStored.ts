import {Hono} from 'hono'
import {randomUUID} from 'node:crypto'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {PostgresConversationStore,PostgresCollaborationStore,PostgresAgentModelStore,PostgresExecutionSettingsStore,PostgresOfficialModelStore,ConversationStoreError,
  type PostgresDatabase,type PostgresModelService,type TenantScope} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'
import {OFFICIAL_TEMPLATES} from '../services/officialTemplateDefinitions.js'
import {officialTemplateAvatar} from '../assets/officialAvatars.js'

type Installation={version:string;agent_ids:string[];room_id:string|null}
export function createStoredOfficialTemplateRoutes(identity:IdentityStore,database:PostgresDatabase,models:PostgresModelService,networkAvailable?:()=>boolean){
  const router=new Hono()
  router.use('*',requireAuth(identity),async(c,next)=>{c.header('Cache-Control','private, no-store');await next()})
  const scope=(u:AuthUserRow):TenantScope=>({organizationId:(u as any).__membership.organizationId,userId:u.id})
  const view=async(db:PostgresDatabase,actor:TenantScope,row:Installation)=>{
    const available=await db.withScope(actor,async c=>row.room_id
      ?Boolean((await c.query("SELECT 1 FROM public.team_rooms r JOIN public.workspaces w ON w.id=r.workspace_id WHERE r.id=$1 AND r.created_by_user_id=$2 AND w.status='active'",[row.room_id,actor.userId])).rowCount)
      :Boolean((await c.query('SELECT 1 FROM public.agents WHERE id=$1',[row.agent_ids[0]])).rowCount))
    return {...row,agent_id:row.room_id?null:row.agent_ids[0],available}
  }
  router.get('/official',async c=>{
    const actor=scope(c.get('user')),model=await new PostgresOfficialModelStore(database,actor,models).view()
    const installed=await database.withScope(actor,async q=>(await q.query('SELECT template_id,version,agent_ids,room_id FROM public.official_template_installs')).rows)
    const items=await Promise.all(OFFICIAL_TEMPLATES.map(async t=>{
      const row=installed.find(i=>i.template_id===t.id)
      return {id:t.id,kind:t.kind,name:t.name,description:t.description,example:t.example,version:'1.0.0',author:'SynBeat 官方',category:'官方精选',roles:t.roles.map(r=>r.name),
        avatar_data_url:t.kind==='agent'?officialTemplateAvatar(t.id):null,
        avatar_members:t.roles.map((r,i)=>({kind:'agent',id:t.id+':'+i,name:r.name,avatar_data_url:officialTemplateAvatar(t.id,i)})),
        members:t.roles.map((r,i)=>({name:r.name,description:r.description,role:t.kind==='agent_team'&&i===0?'steward':'member',avatar_data_url:officialTemplateAvatar(t.id,i)})),
        ...(row?{installation:await view(database,actor,row as Installation)}:{})}
    }))
    return c.json({model,items})
  })
  const install=async(user:AuthUserRow,id:string,automatic:boolean)=>{
    const template=OFFICIAL_TEMPLATES.find(t=>t.id===id)
    if(!template)throw new ConversationStoreError(404,'官方模板不存在。')
    const actor=scope(user),model=await new PostgresOfficialModelStore(database,actor,models).view()
    return database.transaction(actor,async db=>{
      const previous=await db.withScope(actor,async c=>{
        await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337963))',[JSON.stringify([actor.organizationId,actor.userId,id])])
        return (await c.query('SELECT version,agent_ids,room_id FROM public.official_template_installs WHERE template_id=$1',[id])).rows[0] as Installation|undefined
      })
      if(previous){const target=await view(db,actor,previous);if(target.available||automatic)return {...target,created:false}}
      const conversations=new PostgresConversationStore(db,actor),bindings=new PostgresAgentModelStore(db,actor,models),ids:string[]=[]
      for(const [i,role] of template.roles.entries()){
        const exists=await db.withScope(actor,async c=>Boolean((await c.query('SELECT 1 FROM public.agents WHERE name=$1',[role.name])).rowCount))
        const agent=await conversations.createAgent({name:exists?role.name+' · '+randomUUID().slice(0,8):role.name,harnessKind:'pi',avatarDataUrl:officialTemplateAvatar(id,i),
          harnessConfig:{systemPrompt:role.instructions,officialTemplate:{id,version:'1.0.0'}}})
        ids.push(agent.id)
        if(model.configured)await bindings.bind(agent.id,0,model.provider_id,model.model)
      }
      const room=template.kind==='agent_team'?await new PostgresCollaborationStore(db,actor).createRoom({name:template.name,description:template.description,conversationKind:'agent_team',agentIds:ids,stewardAgentId:ids[0]}):null
      if(!room){
        const createdSession=await conversations.createSession(ids[0])
        await new PostgresExecutionSettingsStore(db,actor,models).initializeAgentEnvironment(ids[0],createdSession.id,Boolean(networkAvailable?.()))
      }
      const row:Installation={version:'1.0.0',agent_ids:ids,room_id:room?.id??null}
      await db.withScope(actor,c=>c.query(`INSERT INTO public.official_template_installs(organization_id,user_id,template_id,version,agent_ids,room_id)
        VALUES($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT(organization_id,user_id,template_id) DO UPDATE SET version=EXCLUDED.version,agent_ids=EXCLUDED.agent_ids,room_id=EXCLUDED.room_id,created_at=now()`,
        [actor.organizationId,actor.userId,id,row.version,JSON.stringify(ids),row.room_id]))
      return {...await view(db,actor,row),created:true}
    })
  }
  router.post('/official/default',async c=>c.json(await install(c.get('user'),'synbeat-assistant',true)))
  router.post('/official/:id/install',async c=>c.json(await install(c.get('user'),c.req.param('id'),false)))
  router.post('/official/agents/:id/model',async c=>{
    const actor=scope(c.get('user')),model=await new PostgresOfficialModelStore(database,actor,models).view()
    if(!model.configured)throw new ConversationStoreError(409,model.reason??'内测模型未配置。')
    await new PostgresAgentModelStore(database,actor,models).bind(c.req.param('id'),0,model.provider_id,model.model)
    return c.json({provider_id:model.provider_id,model:model.model})
  })
  return router
}
