import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AuthError, HttpError, closeDatabase, getDatabase, getPasswordHash, getRawDatabase, initAdmin, initDatabase } from '@synbeat/core'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { createAuthRoutes, requireAuth } from './auth.js'
import { createOrganizationRoutes } from './organizations.js'
import { createAgentRoutes } from './agents.js'
import { createLlmProviderRoutes } from './llm.js'
import { createDesktopModelRoutes } from './desktopModel.js'
import { userFilesRoot } from '../workspacePaths.js'
import rooms from './rooms.js'
import direct from './direct.js'

let app: Hono, db: HubDatabaseAdapter, root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(),'synbeat-organizations-'))
  vi.stubEnv('SYNBEAT_WORKSPACE_DIR',root)
  initDatabase(join(root,'hub.db'))
  db = new HubDatabaseAdapter(getDatabase())
  initAdmin(db)
  app = new Hono()
  app.onError((e,c) => c.json({detail:e.message}, (e instanceof HttpError ? e.statusCode : e instanceof AuthError ? e.status : 500) as 403))
  app.route('/auth',createAuthRoutes(db))
  app.route('/organizations',createOrganizationRoutes(db))
  app.use('/rooms/*',requireAuth(db)); app.route('/rooms',rooms)
  app.use('/direct/*',requireAuth(db)); app.route('/direct',direct)
  app.use('/agents/*',requireAuth(db)); app.route('/agents',createAgentRoutes(db))
  app.use('/models/*',requireAuth(db)); app.route('/models',createLlmProviderRoutes(db))
  app.use('/broker/*',requireAuth(db)); app.route('/broker',createDesktopModelRoutes(db,async () => Response.json({usage:{prompt_tokens:3,completion_tokens:2}})))
})
afterEach(() => { closeDatabase(); vi.unstubAllEnvs(); rmSync(root,{recursive:true,force:true}) })
function call(path:string, token:string, body?:unknown) {
  return app.request(path,{method:body === undefined?'GET':'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body === undefined?undefined:JSON.stringify(body)})
}
async function json(response:Response | Promise<Response>, status = 200) {
  const r=await response, data=await r.json()
  expect(r.status, JSON.stringify(data)).toBe(status)
  return data as Record<string,any>
}
const register = (username:string) => json(call('/auth/register','',{username,password:'secret123'}),201)
it('keeps the same account and assistant through a scoped invitation, conversation, funded inference, and departure',async () => {
  const a=await register('alice'), b=await register('bob'), stranger=await register('charlie')
  const before=await json(call('/agents',b.access_token,{name:'Mine',harness_kind:'pi'}),201)
  const org=await json(call('/organizations',a.access_token,{name:'产品组'}),201)
  const inOrg='?organization_context='+org.id
  expect((await call('/direct/contacts/'+b.user_id,a.access_token,{})).status).toBe(404)
  expect((await call('/organizations/current/members'+inOrg,stranger.access_token)).status).toBe(403)
  const invite=await json(call('/organizations/'+org.id+'/members',a.access_token,{}),201)
  expect((await call('/organizations/current/members'+inOrg,b.access_token)).status).toBe(403)
  expect((await json(call('/organizations/invitations/preview',b.access_token,{code:invite.code}))).organization_name).toBe('产品组')
  await json(call('/organizations/invitations/accept',b.access_token,{code:invite.code}))
  expect((await call('/organizations/invitations/accept',stranger.access_token,{code:invite.code})).status).toBe(409)
  const group = {name:'项目',user_ids:[a.user_id],agent_ids:[before.id]}
  expect((await call('/rooms'+inOrg,b.access_token,group)).status).toBe(403)
  await json(call('/direct/contacts/'+a.user_id+inOrg,b.access_token,{}),201)
  const room = await json(call('/rooms'+inOrg,b.access_token,group),201)
  await json(call('/rooms/'+room.id+inOrg,a.access_token))
  expect((await call('/rooms/'+room.id+inOrg,stranger.access_token)).status).toBe(403)
  expect((await json(call('/agents',b.access_token))).items.map((r:any)=>r.id)).toContain(before.id)
  // Alice is an ordinary group member. Charlie knows only Alice and can join
  // without becoming a contact of Bob, the group owner.
  const charlieInvite = await json(call('/organizations/'+org.id+'/members', a.access_token, {}), 201)
  await json(call('/organizations/invitations/accept', stranger.access_token, {code: charlieInvite.code}))
  const memberPath = '/rooms/'+room.id+'/members'+inOrg
  const invited = {subject_type:'user', subject_id:stranger.user_id}
  expect((await call(memberPath, a.access_token, invited)).status).toBe(403)
  await json(call('/direct/contacts/'+stranger.user_id+inOrg, a.access_token, {}), 201)
  expect((await call(memberPath, a.access_token, {...invited, role:'admin'})).status).toBe(403)
  await json(call(memberPath, a.access_token, invited), 201)
  await json(call(memberPath, a.access_token, invited))
  await json(call('/rooms/'+room.id+inOrg, stranger.access_token))
  expect((await json(call('/direct/contacts'+inOrg,b.access_token))).items.map((p:any)=>p.user_id)).not.toContain(stranger.user_id)
  const extra = await json(call('/agents',a.access_token,{name:'Invited assistant',harness_kind:'pi'}),201)
  const agentMember = await json(call(memberPath,a.access_token,{subject_type:'agent',subject_id:extra.id}),201)
  expect(agentMember.subject_id).not.toBe(extra.id)
  expect((await json(call(memberPath,a.access_token))).items.some((m:any)=>m.agent?.id===agentMember.subject_id)).toBe(true)
  await json(call('/organizations/'+org.id+'/leave',stranger.access_token,{}))
  const provider=await json(call('/models'+inOrg,a.access_token,{name:'Company',kind:'openai',shared:true,models:['test'],api_key:'fixture-key',base_url:'https://api.openai.com/v1'}),201)
  expect((await json(call('/models',b.access_token))).items).toEqual(expect.arrayContaining([expect.objectContaining({id:provider.id,shared:true})]))
  expect((await json(call('/models',stranger.access_token))).items).toHaveLength(0)
  await json(call('/broker/'+provider.id+'/chat',b.access_token,{model:'test',messages:[]}))
  expect(getRawDatabase().prepare('SELECT organization_id,user_id FROM model_usage WHERE provider_id=?').get(provider.id)).toMatchObject({organization_id:org.id,user_id:b.id})
  await json(call('/organizations/'+org.id+'/leave',b.access_token,{}))
  expect((await call('/broker/'+provider.id+'/chat',b.access_token,{model:'test'})).status).toBe(404)
  expect((await call('/rooms/'+room.id+inOrg,b.access_token)).status).toBe(403)
  expect((await json(call('/agents',b.access_token))).items.map((r:any)=>r.id)).toContain(before.id)
})
it('retains legacy login, private data and test chat, then preserves owned data when the member leaves', async () => {
  const org=process.env.HUB_ORGANIZATION_ID || 'org-default'
  const legacy=db.createUser({username:'existing',role:'user',email:'old@test.invalid',passwordHash:getPasswordHash('secret123')})
  db.createMembership({organizationId:org,userId:legacy.id,role:'member',status:'active'})
  const login=()=>json(call('/auth/login','',{username:'existing',password:'secret123'}))
  const a=await login()
  expect(a.organization_id).toBe(org)
  const agent=await json(call('/agents',a.access_token,{name:'原助理'}),201)
  const original=userFilesRoot(org,legacy.publicId)
  writeFileSync(join(original,'draft.txt'),'private')
  await json(call('/organizations/'+org+'/leave',a.access_token,{}))
  const personal=await login()
  expect(personal.organization_id).toBe('personal-'+legacy.publicId)
  expect(personal.personal_storage_origin).toBe(org)
  expect((await json(call('/agents',personal.access_token))).items.map((r:any)=>r.id)).toContain(agent.id)
  expect(readFileSync(join(userFilesRoot(personal.organization_id,legacy.publicId),'draft.txt'),'utf8')).toBe('private')
  expect(existsSync(join(original,'draft.txt'))).toBe(true)
  expect((await call('/organizations/current/members?organization_context='+org,personal.access_token)).status).toBe(403)
})
