import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { unzipSync, strFromU8 } from 'fflate'
import { and, eq } from 'drizzle-orm'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, linkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agents, closeDatabase, getDatabase, HttpError, initDatabase, memberships, messages, pipelineRuns, roomWorkspaceResources, runs, sessions, tasks, teamRoomAgentJobs, teamRoomMembers, teamRoomMessages, teamRooms, users, workspaceMembers, workspaces } from '@synbeat/core'
import conversationRouter from './conversationWorkspaces.js'
import roomRouter from './rooms.js'
import workspaceRouter from './workspace.js'
import { createSessionRoutes } from './sessions.js'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { roomHasWorkspace, roomWorkspaceId } from '../services/conversationWorkspaceBindings.js'
import { roomAgentDir, workspaceDir } from '../workspacePaths.js'
import { sweepRoomAgentJobs } from '../roomAgentRunner.js'
import * as execution from '../services/agentExecutionService.js'

let root = ''
const actor = (id = 1) => ({ id, publicId: `u${id}`, username: ['alice','bob','mallory'][id - 1], role: 'user', __jwtPayload: { org_id: 'org' }, __membership: { organizationId: 'org', role: 'member' } }) as any
function app(id = 1) {
 const a = new Hono(); a.onError((error,c) => c.json({ detail: error.message }, error instanceof HttpError ? error.statusCode as 400 : 500))
 a.use('*',async(c,next)=>{c.set('user',actor(id));await next()}); a.route('/spaces',conversationRouter); a.route('/api/hub/rooms',roomRouter); a.route('/api/workspace',workspaceRouter()); a.route('/api/agents',createSessionRoutes(new HubDatabaseAdapter(getDatabase(),'org'))); return a
}
const post = (path:string,body:unknown,id=1) => app(id).request(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
const createSpace = async(name='第二空间',id=1) => {const r=await post('/spaces/rooms/room',{name},id);expect(r.status).toBe(200);return r.json() as Promise<any>}
function model() {
 const submit=vi.fn((_input: any)=>({runId:'fixture',events:(async function*(){yield{type:'text_delta',runId:'fixture',source:'pi',delta:'完成'};yield{type:'run.completed',runId:'fixture',source:'pi'}})(),result:Promise.resolve({outputText:'完成'}),cancel:vi.fn()}))
 vi.spyOn(execution,'prepareAgentExecution').mockResolvedValue({session:{type:'pi',id:'fixture'},source:'pi',submit} as any);return submit
}
beforeEach(()=>{
 closeDatabase();const db=initDatabase(':memory:');root=mkdtempSync(join(tmpdir(),'ax-workspaces-'));vi.stubEnv('SYNBEAT_WORKSPACE_DIR',root);vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME','true')
 db.insert(users).values([1,2,3].map(id=>({id,publicId:`u${id}`,username:actor(id).username,passwordHash:'x'}))).run();db.insert(memberships).values([1,2,3].map(id=>({id:`m${id}`,organizationId:'org',userId:id,role:'member' as const}))).run()
 db.insert(workspaces).values([{id:'base',organizationId:'org',slug:'room',name:'群默认空间',visibility:'members',createdBy:'alice'},{id:'private',organizationId:'org',slug:'agent-chief',name:'助手默认空间',visibility:'members',createdBy:'alice'},{id:'other',organizationId:'org',slug:'other',name:'另一个项目',visibility:'members',createdBy:'alice'}]).run()
 db.insert(workspaceMembers).values([{id:'owner-base',organizationId:'org',workspaceId:'base',userId:1,role:'owner',createdBy:'alice'},{id:'member-base',organizationId:'org',workspaceId:'base',userId:2,role:'member',createdBy:'alice'},{id:'owner-private',organizationId:'org',workspaceId:'private',userId:1,role:'owner',createdBy:'alice'},{id:'owner-other',organizationId:'org',workspaceId:'other',userId:1,role:'owner',createdBy:'alice'}]).run()
 db.insert(agents).values({id:'chief',organizationId:'org',name:'助手',harnessKind:'pi',createdBy:'alice'}).run()
 db.insert(teamRooms).values({id:'room',organizationId:'org',workspaceId:'base',spaceMode:'dedicated',name:'协作群',createdByUserId:1,createdBy:'alice'}).run()
 const now=new Date().toISOString();db.insert(teamRoomMembers).values([{id:'human1',organizationId:'org',roomId:'room',subjectType:'user',subjectId:'1',role:'owner',addedBy:'alice',joinedAt:now,updatedAt:now},{id:'human2',organizationId:'org',roomId:'room',subjectType:'user',subjectId:'2',role:'member',addedBy:'alice',joinedAt:now,updatedAt:now},{id:'agent',organizationId:'org',roomId:'room',subjectType:'agent',subjectId:'chief',role:'member',addedBy:'alice',joinedAt:now,updatedAt:now}]).run()
})
afterEach(()=>{vi.restoreAllMocks();closeDatabase();vi.unstubAllEnvs();rmSync(root,{recursive:true,force:true})})

describe('conversation working spaces',()=>{
 it('rejects malformed or ambiguous selections before changing a resource',async()=>{
  for(const body of [null,[],{name:42},{name:'  '},{name:'x',workspace_id:'base'},{name:'x',path:'/tmp'},{}]) expect((await post('/spaces/rooms/room',body)).status).toBe(400)
  expect(getDatabase().select().from(roomWorkspaceResources).all()).toHaveLength(0)
 })

 it('keeps group identity, membership, old files and messages while changing the current resource',async()=>{
  writeFileSync(join(workspaceDir('base'),'old.txt'),'old file'); await post('/api/hub/rooms/room/messages',{message:'原空间的讨论'})
  const selected=await createSpace(),db=getDatabase();expect(selected.current_id).not.toBe('base');expect(db.select().from(teamRooms).get()!.workspaceId).toBe('base')
  expect(roomWorkspaceId(db.select().from(teamRooms).get()!)).toBe(selected.current_id);expect(roomHasWorkspace(db.select().from(teamRooms).get()!,selected.current_id)).toBe(true)
  expect(readFileSync(join(workspaceDir('base'),'old.txt'),'utf8')).toBe('old file')
  expect((await(await app().request('/api/hub/rooms/room')).json()).workspace_id).toBe(selected.current_id)
  expect((await(await app().request('/api/hub/rooms/room/messages')).json()).items[0].text).toBe('原空间的讨论')
  expect((await app(2).request(`/api/workspace/workspaces/${selected.current_id}/files/tree`)).status).toBe(200)
  expect((await app(3).request(`/api/workspace/workspaces/${selected.current_id}/files/tree`)).status).toBe(403)
  expect((await post('/spaces/rooms/room',{workspace_id:'base'},2)).status).toBe(403)
  expect((await post('/spaces/rooms/room',{workspace_id:'private'})).status).toBe(403)
  expect((await post('/spaces/rooms/room',{workspace_id:'base'})).status).toBe(200)
 })
 it('derives access from the live group boundary, including after removal',async()=>{
  const selected=await createSpace();getDatabase().update(workspaceMembers).set({status:'removed'}).where(eq(workspaceMembers.id,'member-base')).run()
  expect((await app(2).request(`/api/workspace/workspaces/${selected.current_id}/files/tree`)).status).toBe(403)
  expect((await app(2).request('/spaces/rooms/room')).status).toBe(403)
 })
 it('does not switch or allocate a resource while a queued execution can still start',async()=>{
  getDatabase().insert(teamRoomAgentJobs).values({id:'pending',organizationId:'org',roomId:'room',messageId:'msg',agentId:'chief',requestedByUserId:1,status:'queued',createdAt:new Date().toISOString()}).run()
  expect((await post('/spaces/rooms/room',{name:'不应创建'})).status).toBe(409);expect(getDatabase().select().from(roomWorkspaceResources).all()).toHaveLength(0)
 })
 it('starts new room work in the chosen resource and pins its original task and queue bindings',async()=>{
  const selected=await createSpace();expect((await post('/api/hub/rooms/room/work-items',{create:{title:'新空间任务',description:'处理新目录',actor_agent:'chief'}})).status).toBe(201)
  const db=getDatabase();expect(db.select().from(pipelineRuns).get()!.workspaceId).toBe(selected.current_id);expect(db.select().from(teamRoomAgentJobs).get()!.workspaceId).toBe(selected.current_id)
  const submit=model(),a=app();const sweep=await sweepRoomAgentJobs({baseUrl:'http://test',fetchImpl:(async(input,init)=>a.request(new URL(String(input)).pathname,init))as typeof fetch});await Promise.all(sweep.settled)
  // This fixture mounts only the routes required for execution, not automatic
  // delivery; execution still has to target the selected Workspace exactly.
  expect(submit).toHaveBeenCalledOnce();expect(db.select().from(runs).get()!.workspaceId).toBe(selected.current_id)
 })
 it('returns one group work timeline independent of the selected work and current project',async()=>{
  const firstResponse=await post('/api/hub/rooms/room/work-items',{create:{title:'客户反馈',actor_user:'alice'}});expect(firstResponse.status).toBe(201);const first=await firstResponse.json()
  const secondResponse=await post('/api/hub/rooms/room/work-items',{create:{title:'会议安排',actor_user:'alice'}});expect(secondResponse.status).toBe(201);const second=await secondResponse.json()
  const read=async(query='')=>{const response=await app().request('/api/hub/rooms/room/work-activity'+query);expect(response.status).toBe(200);return response.json()}
  const before=await read();expect(before.items.map((item:any)=>item.work_title).sort()).toEqual(['客户反馈','会议安排'].sort());expect(before.items.every((item:any)=>item.task_ids.includes(item.task.id))).toBe(true)
  expect(await read('?work_item_id='+first.work_item_id)).toEqual(before);expect(await read('?work_item_id='+second.work_item_id)).toEqual(before)
  await createSpace();expect(await read()).toEqual(before)
  expect((await app(3).request('/api/hub/rooms/room/work-activity')).status).toBe(403)
 })
 it('creates cloud text files exclusively, then renames and reads the same file',async()=>{
  const url='/api/workspace/workspaces/private/files',request=(suffix:string,method:string,body:unknown,id=1)=>app(id).request(url+suffix,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  expect((await request('/new','POST',{path:'notes/方案.md',content:'项目初稿'})).status).toBe(201)
  expect((await request('/new','POST',{path:'notes/方案.md',content:'不能覆盖'})).status).toBe(409)
  expect((await request('/new','POST',{path:'../escape.md',content:''})).status).toBe(422)
  expect((await request('/new','POST',{path:'denied.txt',content:''},3)).status).toBe(403)
  expect((await request('','PATCH',{from_path:'notes/方案.md',to_path:'notes/计划.md'})).status).toBe(200)
  expect((await(await app().request(url+'/read?path='+encodeURIComponent('notes/计划.md'))).json()).content).toBe('项目初稿')
  expect((await app().request(url+'/read?path='+encodeURIComponent('notes/方案.md'))).status).toBe(404)
 })
 it('downloads the protected shared directory as a bounded ZIP while still forbidding mutation',async()=>{
  const rootDir=workspaceDir('base'),folder=join(rootDir,'shared');mkdirSync(join(folder,'empty'),{recursive:true});writeFileSync(join(folder,'纪要.md'),'shared notes')
  writeFileSync(join(root,'outside.txt'),'outside');symlinkSync(join(root,'outside.txt'),join(folder,'linked.txt'));linkSync(join(root,'outside.txt'),join(folder,'hardlink.txt'))
  const url='/api/workspace/workspaces/base/files',download=await app().request(url+'/download?path=shared');expect(download.status).toBe(200);expect(download.headers.get('content-type')).toBe('application/zip');expect(download.headers.get('content-disposition')).toContain('shared.zip')
  const zip=unzipSync(new Uint8Array(await download.arrayBuffer()));expect(strFromU8(zip['shared/纪要.md'])).toBe('shared notes');expect(zip['shared/empty/']).toBeDefined();expect(zip['shared/linked.txt']).toBeUndefined();expect(zip['shared/hardlink.txt']).toBeUndefined()
  expect((await app().request(url+'?path=shared',{method:'DELETE'})).status).toBe(409)
  expect((await app().request(url,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({from_path:'shared',to_path:'renamed'})})).status).toBe(409)
  expect((await app(3).request(url+'/download?path=shared')).status).toBe(403)
  writeFileSync(join(folder,'large.bin'),Buffer.alloc(20*1024*1024+1));expect((await app().request(url+'/download?path=shared')).status).toBe(413)
  const selected=await createSpace(),selectedUrl=`/api/workspace/workspaces/${selected.current_id}/files`;mkdirSync(join(workspaceDir(selected.current_id),'shared'),{recursive:true})
  const entries=await(await app().request(selectedUrl+'/directory')).json();expect(entries.entries.find((entry:any)=>entry.path==='shared')?.protected).toBe(true)
  expect((await app().request(selectedUrl+'?path=shared',{method:'DELETE'})).status).toBe(409);expect((await app().request(selectedUrl+'/download?path=shared')).status).toBe(200)
 })
 it('keeps memory proposals scoped to their source space and supports clearing without a model request',async()=>{
  expect((await post('/api/hub/rooms/room/memory-proposals',{proposed_content:'stale edit',expected_content:'incorrect old version'})).status).toBe(409)
  const draft=await(await post('/api/hub/rooms/room/memory-proposals',{proposed_content:'原空间约定'})).json()
  await createSpace();expect((await post(`/api/hub/rooms/room/memory-proposals/${draft.id}/apply`,{})).status).toBe(409)
  const cleared=await post('/api/hub/rooms/room/memory-proposals',{proposed_content:''});expect(cleared.status).toBe(201)
  const value=await cleared.json();expect(value.generation_mode).toBe('manual');expect((await post(`/api/hub/rooms/room/memory-proposals/${value.id}/apply`,{})).status).toBe(200)
  expect((await(await app().request('/api/hub/rooms/room/memory-proposals')).json()).items.some((row:any)=>row.id===draft.id)).toBe(false)
 })
 it('does not expose the retired private workspace mutation route',async()=>{expect((await post('/spaces/agents/chief',{workspace_id:'other'})).status).toBe(404)})

})
