import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, linkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DesktopPrivateData } from './privateData.js'

import { unzipSync, strFromU8 } from 'fflate'

const roots:string[]=[],services:DesktopPrivateData[]=[]
function fixture(picker?:()=>Promise<string|null>,shared=false){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-private-spaces-')));roots.push(root)
 const readHub=vi.fn(async(path:string)=>path==='/api/agents/a'?Response.json({id:'a',name:'助手',harnessKind:'pi',createdBy:'alice'}):Response.json({items:[]}))
 const config={runtimeRoots:[join(root,'bundle','runtime')],stateRoot:join(root,'profile'),filesRoot:join(root,'files'),user:{user_id:'alice',username:'alice',organization_id:'org',role:'user',membership_role:'member',email:''},readHub,pickDirectory:picker}
 const service=new DesktopPrivateData({...config,...(shared?{sharedConversations:true,writeHub:async()=>Response.json({})}:{})});services.push(service)
 const call=async(path:string,method='GET',body?:unknown)=>{const response=await service.handle(new Request('synbeat://team'+path,{method,...(body===undefined?{}:{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})}));if(!response)throw new Error('Unexpected cloud fallback');return response}
 const base='/api/desktop/private/agents/a',file=(id:string,suffix='tree')=>`/api/workspace/workspaces/${encodeURIComponent(id)}/files${suffix?'/'+suffix:''}`
 const session=async()=>{await call(base+'/workspaces');const sid=crypto.randomUUID();service.store.importHubConversation('a',{id:sid,title:null,created_at:new Date().toISOString(),workspace_id:'workspace',execution_kind:'hub-device'});return sid}
 const pick=async(id?:string)=>{const sid=id||await session();const response=await call(`${base}/sessions/${sid}/execution-environment/workspaces`,'POST',{pick_directory:true});const value=await response.json();return {...value,current_id:value.selected_id}}
 return{root,service,config,readHub,call,base,file,session,pick}
}
afterEach(async()=>{for(const service of services.splice(0))await service.close();for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true})})

describe('private local working spaces',()=>{
 it('rejects direct workspace changes outside the execution environment',async()=>{const f=fixture();const sid=await f.session();expect((await f.call(f.base+'/workspaces','POST',{name:'retired',session_id:sid})).status).toBe(405);expect(f.service.store.session('a',sid).workspace_id).toBe('local-agent:a')})
 it('adds an execution candidate through the native picker without changing the session, defaults or grants',async()=>{
  let selected:string|null=null;const f=fixture(async()=>selected);await f.session();const sid=f.service.store.sessions('a')[0].id,original=f.service.store.session('a',sid).workspace_id
  selected=join(f.root,'candidate');mkdirSync(selected)
  const route=`${f.base}/sessions/${sid}/execution-environment/workspaces`,response=await f.call(route,'POST',{pick_directory:true})
  expect(response.status).toBe(200);const view=await response.json()
  expect(view.selected_id).toMatch(/^local-space:/);expect(view.items.some((item:any)=>item.id===view.selected_id&&item.location===selected)).toBe(true)
  expect(f.service.store.session('a',sid).workspace_id).toBe(original);expect(f.service.store.currentWorkspace('a')).toBe(original)
  expect(f.service.store.cloudToolConsent(sid)).toBeUndefined();expect(f.service.store.remoteConsent(sid)).toBeUndefined()
  expect(JSON.stringify(f.readHub.mock.calls)).not.toContain(selected)
  selected=null;expect((await(await f.call(route,'POST',{pick_directory:true})).json()).selected_id).toBeUndefined()
  selected=f.config.stateRoot;expect((await f.call(route,'POST',{pick_directory:true})).status).toBe(403)
 })
 it('rejects runtime directories, ancestors and descendants immediately in the folder picker',async()=>{
  let selected=''; const f=fixture(async()=>selected), sid=await f.session()
  const runtime=f.config.runtimeRoots[0], nested=join(runtime,'bin')
  mkdirSync(nested,{recursive:true})
  for(const path of [join(f.root,'bundle'),runtime,nested]){
    selected=path
    const response=await f.call(`${f.base}/sessions/${sid}/execution-environment/workspaces`,'POST',{pick_directory:true})
    expect(response.status).toBe(403)
    expect((await response.json()).detail).toContain('与应用运行时目录重叠')
  }
  selected=runtime+'-project';mkdirSync(selected)
  expect((await f.pick(sid)).current_id).toMatch(/^local-space:/)
 })
 it('uses only the trusted native picker for external folders; files remain in place and paths never reach the Hub',async()=>{
  let selected='';const f=fixture(async()=>selected);selected=join(f.root,'project');mkdirSync(selected);writeFileSync(join(selected,'existing.txt'),'existing project')
  await f.session();const id=f.service.store.sessions('a')[0].id
  const view=await f.pick(id)
  expect((await(await f.call(f.file(view.current_id,'read')+'?path=existing.txt')).json()).content).toBe('existing project')
  const form=new FormData();form.set('file',new File(['new bytes'],'new.txt'))
  await f.service.handle(new Request('synbeat://team'+f.file(view.current_id,''),{method:'POST',body:form}));expect(readFileSync(join(selected,'new.txt'),'utf8')).toBe('new bytes')
  expect(JSON.stringify(f.readHub.mock.calls)).not.toContain(selected);expect((await f.call(f.base+'/workspaces','POST',{workspace_id:selected,session_id:id})).status).toBe(405)
  renameSync(selected,selected+'-old');mkdirSync(selected)
  expect((await f.call(f.file(view.current_id))).status).toBe(409)
  expect(readFileSync(join(selected+'-old','existing.txt'),'utf8')).toBe('existing project')
 })
 it('edits project notes with an optimistic revision without touching the Agent’s long-term memory',async()=>{
  const f=fixture();await f.session()
  const path='/api/desktop/private/workspaces/local-agent%3Aa/memory',first=await(await f.call(path)).json()
  const changed=await f.call(path,'PUT',{content:'- 当前项目每周一更新',expected_sha256:first.sha256});expect(changed.status).toBe(200)
  expect((await f.call(path,'PUT',{content:'stale',expected_sha256:first.sha256})).status).toBe(409)
  expect((await(await f.call(f.file('local-agent:a','read')+'?path=AGENTS.md')).json()).content).toBe('- 当前项目每周一更新')
 })
 it('creates new files in the selected native folder without overwriting existing data and supports rename',async()=>{
  let selected='';const f=fixture(async()=>selected);selected=join(f.root,'native');mkdirSync(selected)
  const view=await f.pick(),url=f.file(view.current_id,'new')
  expect((await f.call(url,'POST',{path:'notes/方案.md',content:'native draft'})).status).toBe(201)
  expect((await f.call(url,'POST',{path:'notes/方案.md',content:'overwrite'})).status).toBe(409)
  expect((await f.call(url,'POST',{path:'../escape.txt',content:''})).status).toBe(422)
  expect((await f.call(f.file(view.current_id,''),'PATCH',{from_path:'notes/方案.md',to_path:'notes/计划.md'})).status).toBe(200)
  expect(readFileSync(join(selected,'notes/计划.md'),'utf8')).toBe('native draft')
  expect((await(await f.call(f.file(view.current_id,'read')+'?path='+encodeURIComponent('notes/计划.md'))).json()).content).toBe('native draft')
 })
 it('downloads a selected native directory as ZIP without exporting links or hidden files',async()=>{
  let selected='';const f=fixture(async()=>selected);selected=join(f.root,'archive-project');mkdirSync(join(selected,'shared/empty'),{recursive:true});writeFileSync(join(selected,'shared/纪要.md'),'local notes');writeFileSync(join(selected,'shared/.hidden'),'hidden')
  const outside=join(f.root,'outside');writeFileSync(outside,'outside')
  const linked=join(selected,'shared/linked')
  try{symlinkSync(outside,linked)}catch(error){
    // Windows without Developer Mode can still exercise a directory reparse point.
    if(process.platform!=='win32'||(error as NodeJS.ErrnoException).code!=='EPERM')throw error
    const target=join(f.root,'external-dir')
    mkdirSync(target);writeFileSync(join(target,'excluded.txt'),'outside')
    symlinkSync(target,linked,'junction')
  }
  linkSync(outside,join(selected,'shared/hardlink'))
  const view=await f.pick(),response=await f.call(f.file(view.current_id,'download')+'?path=shared')
  expect(response.status).toBe(200);expect(response.headers.get('content-type')).toBe('application/zip');expect(response.headers.get('content-disposition')).toContain('shared.zip')
  const zip=unzipSync(new Uint8Array(await response.arrayBuffer()));expect(strFromU8(zip['shared/纪要.md'])).toBe('local notes');expect(zip['shared/empty/']).toBeDefined();expect(Object.keys(zip).sort()).toEqual(['shared/','shared/empty/','shared/纪要.md'].sort())
  writeFileSync(join(selected,'shared/large.bin'),Buffer.alloc(20*1024*1024+1));expect((await f.call(f.file(view.current_id,'download')+'?path=shared')).status).toBe(413)
 })
 it('authorizes and revokes a selected folder before any agent exists',async()=>{
  let selected=''
  const f=fixture(async()=>selected,true)
  f.service.enableCloudTools(async()=>{throw Error('unused')})
  selected=join(f.root,'project');mkdirSync(selected)
  const route='/api/desktop/private/local-folders'
  const stage=async()=> (await(await f.call(route+'/status')).json()).stage
  expect(await stage()).toBe('verifying')
  f.service.setExecutionStage('registering')
  expect(await stage()).toBe('registering')
  const list=async()=> (await(await f.call(route)).json()).items
  const {workspace_id}=await(await f.call(route+'/pick','POST')).json()
  expect(await list()).toMatchObject([{workspace_id,pending:false}])
  const policy={workspace_id,read_only:true,project_memory:false,file_access:false}
  expect((await f.call(route,'POST',policy)).status).toBe(422)
  vi.spyOn(f.service.remoteTools!,'connection').mockReturnValue({nodeId:'node'} as NonNullable<ReturnType<NonNullable<typeof f.service.remoteTools>['connection']>>)
  expect(await stage()).toBe('ready')
  expect((await f.call(route,'POST',{...policy,workspace_id:'local-agent:a'})).status).toBe(422)
  expect((await f.call(route,'POST',policy)).status).toBe(200)
  expect(await list()).toMatchObject([{...policy,pending:true}])
  expect((await f.call(route,'POST',{workspace_id,remove:true})).status).toBe(200)
  expect(await list()).toMatchObject([{workspace_id,pending:false}])
  expect(realpathSync(selected)).toBe(selected)
  expect(f.readHub).not.toHaveBeenCalled()
 })
 it('labels the default local workspace explicitly and picks external folders without auto-authorizing',async()=>{
  let selected:string|null=null;const f=fixture(async()=>selected);await f.session()
  const initial=await(await f.call(f.base+'/workspace-grants')).json()
  expect(initial.items[0]).toMatchObject({id:'local-agent:a',name:'本机 · 助手 默认目录',storage:'local'})
  selected=join(f.root,'two-step-folder');mkdirSync(selected)
  const picked=await f.call(f.base+'/workspace-grants/pick','POST')
  expect(picked.status).toBe(200)
  const body=await picked.json()
  expect(body).toMatchObject({workspace_id:expect.stringMatching(/^local-space:/),name:'two-step-folder',location:selected})
  // Picking alone must not create any Hub authorization or change defaults.
  expect(f.service.store.currentWorkspace('a')).toBe('local-agent:a')
  const refreshed=await(await f.call(f.base+'/workspace-grants')).json()
  expect(refreshed.items.some((item:any)=>item.id===body.workspace_id&&item.location===selected)).toBe(true)
  selected=null
  expect(await(await f.call(f.base+'/workspace-grants/pick','POST')).json()).toEqual({cancelled:true})
  selected=f.config.stateRoot
  expect((await f.call(f.base+'/workspace-grants/pick','POST')).status).toBe(403)
 })
})
