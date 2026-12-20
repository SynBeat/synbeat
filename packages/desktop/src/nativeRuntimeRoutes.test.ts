import { afterEach, describe, expect, it, vi } from 'vitest'
import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExecutionNodeRegistration, NativeRuntimeProbe, NativeRuntimeRunGrant, NativeRuntimeTask } from '@synbeat/types'
import { hubSessionFixture, beginHubRunFixture } from './hubSessionFixture.js'
import { privateAgentProfile } from './privateAgents.js'
import { PrivateAgentService } from './privateAgentService.js'
import { PrivateFiles } from './privateFiles.js'
import { DesktopPrivateData } from './privateData.js'
import { CodexSetupActions } from './codexSetupActions.js'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const roots: string[] = [], services: DesktopPrivateData[] = []
const base = '/api/desktop/private/native-runtimes/codex'
const observation: NativeRuntimeProbe = { harnessKind: 'codex', checkedAt: '2026-11-20T00:00:00.000Z', installation: 'found', version: '0.130.0', protocol: 'available', authentication: 'required', windowsSandbox: 'update_required' }
function fixture(probe = vi.fn(async (_signal: AbortSignal): Promise<NativeRuntimeProbe> => observation), nativeSetupActions?: CodexSetupActions, claudeProbe?: (signal:AbortSignal)=>Promise<NativeRuntimeProbe>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'synbeat-runtime-routes-'))); roots.push(root)
  const readHub = vi.fn(async () => Response.json({ items: [] }))
  const writeHub = vi.fn(async (_path: string, _input: unknown) => Response.json({ id: 'connection' }))
  const openNativeLogin = vi.fn(async (_url: string) => undefined)
  const confirmHistory=vi.fn(async()=>true)
  const reader=vi.fn(async():Promise<{credentialGeneration:number;snapshot:import('@synbeat/types').NativeHistoryResponse}>=>({credentialGeneration:7,snapshot:{items:[{id:'00000000-1111-4222-8333-444444444444',title:'test',updatedAt:1,busy:false}],messages:[{role:'user' as const,text:'local only'}]}}))
  const discover=vi.fn(async()=>({credentialGeneration:7,rows:[] as import('./nativeHistory.js').DiscoveredProject[]}))
  const inspect=vi.fn(async()=>({credentialGeneration:7})) as unknown as import('./nativeHistory.js').NativeHistoryReader['inspect']
  const service = new DesktopPrivateData({ confirmHistory,confirmProjects:async()=>true,historyReader:{read:reader,discover,inspect},stateRoot: join(root, 'state'), filesRoot: join(root, 'files'), readHub, writeHub, openNativeLogin, nativeSetupActions, claudeProbe, deviceId: 'desktop-11111111-1111-1111-1111-111111111111', nativeRuntimeProbe: probe,
    user: { user_id: 'alice', username: 'alice', organization_id: 'org', role: 'user', membership_role: 'member', email: '' } })
  services.push(service)
  const call = async (path = base, method = 'GET', body?: unknown) => (await service.handle(new Request('synbeat://team' + path, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
  })))!
  return { root, discover, service, call, probe, readHub, writeHub, openNativeLogin,confirmHistory,reader }
}
afterEach(async () => {
  for (const service of services.splice(0)) await service.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('desktop runtime selection',()=>{
  it('preserves managed settings and keeps private instructions off the Hub when switching',async()=>{
    const store=fixture().service.store
    const previous={...privateAgentProfile({name:'Agent',harness_kind:'hermes',harness_config:{systemPrompt:'private prompt'},llm_provider:'provider',llm_model:'saved'},'alice'),id:'agent'}
    store.saveProfile(previous)
    const agent={id:'agent',name:'Agent',nativeRuntimeConnectionId:'one',nativeRuntimeRevision:3,nativeHarness:'codex',revision:7}
    const write=vi.fn(async()=>Response.json({...agent,revision:8,nativeRuntimeConnectionId:'two',nativeHarness:'claude-code',nativeRuntimeRevision:4}))
    const service=new PrivateAgentService(store,'alice',async()=>Response.json({items:[agent]}),write,true)
    const [first]=await service.list()
    expect(first).toMatchObject({nativeHarness:'codex',hubRevision:7,nativeRuntimeRevision:3})
    const runtime_binding={connection_id:'two',expected_revision:3}
    const saved=await service.update('agent',{name:'Agent',runtime_binding,expected_revision:first.revision})
    expect(write).toHaveBeenCalledWith('/api/agents/agent',{method:'PATCH',body:{name:'Agent',avatar_data_url:null,expected_revision:7,runtime_binding}})
    expect(saved).toMatchObject({harnessKind:'hermes',llmModel:'saved',harnessConfigJson:previous.harnessConfigJson,nativeHarness:'claude-code',nativeRuntimeRevision:4,hubRevision:8})
  })
})

describe('native permission routes',()=>{
  it('persists a mode while executing without accepting another session or invalid modes',async()=>{
    const f=fixture(),store=f.service.store
    store.saveProfile({...privateAgentProfile({name:'Agent'},'alice'),id:'agent'})
    const session=hubSessionFixture(store,'agent'),path=`/api/desktop/private/agents/agent/sessions/${session.id}/native-permission`
    beginHubRunFixture(store,'agent',session.id,'working')
    expect(await (await f.call(path)).json()).toEqual({mode:'request'})
    expect(await (await f.call(path,'PUT',{mode:'full'})).json()).toEqual({mode:'full'})
    expect(await (await f.call(path)).json()).toEqual({mode:'full'})
    expect((await f.call(path,'PUT',{mode:'bypass'})).status).toBe(422)
    expect((await f.call(path.replace('/agents/agent/','/agents/other/'),'PUT',{mode:'full'})).status).toBe(404)
  })
})

describe('native task review route', () => {
  it('closes an expired submission without manufacturing a local execution receipt',async()=>{
    const f=fixture(),path='/api/desktop/private/agents/agent/sessions/session/native-tasks/run/review'
    const task:NativeRuntimeTask={id:'run',agentId:'agent',sessionId:'session',connectionId:'connection',nodeId:'node',workspaceRef:'workspace',state:'unknown',createdAt:new Date().toISOString(),endedAt:new Date().toISOString(),requiresReview:true}
    const receipts=f.service.store.nativeTasks
    receipts.submitted(task,'hello')
    const body={version:1,process_stopped:true,files_checked:true}
    const reviewed={...task,state:'cancelled',requiresReview:false,reviewedAt:new Date().toISOString()}
    f.writeHub.mockImplementationOnce(async()=>Response.json({detail:'lease active'},{status:409}))
    expect((await f.call(path,'POST',body)).status).toBe(409)
    expect(receipts.views('agent','session')[0].task.requiresReview).toBe(true)
    f.writeHub.mockImplementation(async()=>Response.json(reviewed))
    expect((await f.call(path,'POST',body)).status).toBe(200)
    expect(receipts.views('agent','session')[0].task).toMatchObject(reviewed)
    expect(receipts.get('run')).toBeUndefined()
  })
  it('paginates local history without dropping or duplicating tied submission timestamps',()=>{
    const receipts=fixture().service.store.nativeTasks
    for(let i=0;i<43;i++){
      receipts.submitted({id:'item-'+i,agentId:'agent',sessionId:'sid',connectionId:'cli',nodeId:'pc',workspaceRef:'folder',state:'completed',createdAt:'2026-01-01T00:00:00Z',endedAt:null,requiresReview:false},'hello')
    }
    const page=receipts.views('agent','sid')
    const earlier=receipts.views('agent','sid',page[0].task.id)
    const oldest=receipts.views('agent','sid',earlier[0].task.id)
    expect([page.length,earlier.length,oldest.length]).toEqual([20,20,3])
    expect(new Set([...page,...earlier,...oldest].map(item=>item.task.id)).size).toBe(43)
    expect(receipts.views('other','sid',page[0].task.id)).toEqual([])
  })
  it('returns only each chat’s latest folder without message content or other agents',async()=>{
    const f=fixture()
    const task:NativeRuntimeTask={id:'first',agentId:'agent',sessionId:'one',connectionId:'cli',nodeId:'pc',workspaceRef:'old',state:'queued',createdAt:new Date().toISOString(),endedAt:null,requiresReview:false}
    const receipts=f.service.store.nativeTasks
    receipts.submitted(task,'private')
    receipts.submitted({...task,id:'second',workspaceRef:'current'},'private')
    receipts.submitted({...task,id:'third',agentId:'other'},'private')
    expect(await(await f.call('/api/desktop/private/agents/agent/native-folder-history')).json()).toEqual({
      items:[{sessionId:'one',workspaceRef:'current',connectionId:'cli',nodeId:'pc'}]
    })
  })
  it('requires explicit checks and Hub confirmation before releasing a local receipt', async () => {
    const f=fixture(),path='/api/desktop/private/agents/agent/sessions/session/native-tasks/run/review'
    const task:NativeRuntimeTask={id:'run',agentId:'agent',sessionId:'session',connectionId:'connection',nodeId:'node',workspaceRef:'workspace',state:'running',createdAt:new Date().toISOString(),endedAt:null,requiresReview:false}
    const grant:NativeRuntimeRunGrant={version:1,kind:'native-runtime',organizationId:'org',ownerUserId:1,nodeId:'node',nodeEpoch:'epoch',connectionId:'connection',bindingRevision:1,
      agentId:'agent',systemSessionId:'session',runId:'run',workspaceRef:'workspace',permissionMode:'read-only',harness:'codex',credentialGeneration:1,runtimeVersion:'0.163.0',binaryDigest:'a'.repeat(64),
      permissionProfileId:'synbeat_project',permissionProfileDigest:'b'.repeat(64),nativeModelId:'model',instructionsDigest:'c'.repeat(64),requestDigest:'d'.repeat(64),issuedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+45000).toISOString()}
    const receipts=f.service.store.nativeTasks;receipts.claim(grant,task)
    const body={version:1,process_stopped:true,files_checked:true}
    expect((await f.call(path,'POST',body)).status).toBe(409);expect(f.writeHub).not.toHaveBeenCalled()
    receipts.finish('run','unknown')
    expect((await f.call(path,'POST',{...body,files_checked:false})).status).toBe(422)
    f.writeHub.mockResolvedValueOnce(Response.json({detail:'旧执行授权尚未到期，请稍后再确认关闭。'},{status:409}))
    const waiting=await f.call(path,'POST',body)
    expect(waiting.status).toBe(202)
    expect(await waiting.json()).toEqual({waitingForLease:true})
    expect(receipts.blocks('agent')).toBe(true)
    f.writeHub.mockImplementation(async()=>Response.json({detail:'lease still valid'},{status:409}))
    expect((await f.call(path,'POST',body)).status).toBe(409);expect(receipts.blocks('agent')).toBe(true)
    f.writeHub.mockImplementation(async()=>Response.json({...task,id:'wrong-task',state:'cancelled',requiresReview:false,reviewedAt:new Date().toISOString()}))
    expect((await f.call(path,'POST',body)).status).toBe(409);expect(receipts.blocks('agent')).toBe(true)
    f.writeHub.mockImplementation(async()=>Response.json({...task,state:'cancelled',requiresReview:false,reviewedAt:new Date().toISOString()}))
    expect((await f.call(path,'POST',body)).status).toBe(200);expect(receipts.blocks('agent')).toBe(false)
    expect((await f.call(path,'POST',body)).status).toBe(200)
    expect(receipts.get('run')?.state).toBe('unknown')
  })
})
describe('desktop native runtime setup routes', () => {
  it('revalidates native consent, current binding and the actual directory identity before preparing', async () => {
    const f = fixture(), store = f.service.store
    store.saveProfile({ id: 'agent', name: 'Agent', harnessKind: 'pi', harnessConfigJson: JSON.stringify({ systemPrompt: 'Local instructions' }), llmProvider: '', llmModel: '', capabilitiesJson: '[]', avatarDataUrl: null, createdBy: 'alice', createdAt: 'now', updatedAt: 'now', revision: 1 })
    store.markSharedAgent('agent'); store.importHubConversation('agent', { id: 'session', title: null, created_at: 'now', workspace_id: 'workspace', execution_kind: 'hub-loop' })
    const selection = { agentId: 'agent', sessionId: 'session', connectionId: 'connection', bindingRevision: 1, workspaceGrantId: 'grant' }
    const registration: ExecutionNodeRegistration = { version: 2, nodeId: 'node', epoch: 'epoch', publicKey: 'fixture', token: 'fixture', leaseMs: 60000 }
    const prepare = () => f.service.nativeContext(selection, registration, new AbortController().signal)
    await expect(prepare()).rejects.toThrow('原生权限')
    store.nativeConsent('connection', 'codex-native-v1', true)
    f.readHub.mockImplementation(async () => Response.json({ agentId: 'agent', revision: 1, access: { connectionId: 'connection' }, connection: { host: { nodeId: 'node' }, revokedAt: null } }))
    await expect(prepare()).rejects.toThrow('目录授权')
    const workspace = new PrivateFiles(join(f.root, 'files')).executionRoot('workspace'), stat = lstatSync(workspace)
    const identity = createHash('sha256').update(JSON.stringify([realpathSync(workspace), stat.dev, stat.ino])).digest('hex')
    store.saveWorkspaceGrant('agent', 'grant', 'node', 'workspace', identity, true, false)
    f.readHub.mockResolvedValueOnce(new Response(null,{status:403}))
    await expect(prepare()).rejects.toThrow('原生执行来源不可用')
    f.readHub.mockResolvedValueOnce(new Response(null,{status:503}))
    await expect(prepare()).resolves.toEqual({ harness: 'codex', workspace: realpathSync(workspace), workspaceRef: 'workspace', readOnly: true, instructions: 'Local instructions' })
    const requests=f.readHub.mock.calls.length
    const canonical=realpathSync(workspace)
    for(let i=0;i<200;i++)expect(f.service.nativeLocalContext(selection,registration,'codex').workspace).toBe(canonical)
    expect(f.readHub).toHaveBeenCalledTimes(requests)
    expect(()=>f.service.nativeLocalContext(selection,registration,'claude-code')).toThrow('原生权限')
    selection.bindingRevision = 2; await expect(prepare()).rejects.toThrow('执行来源已变化'); selection.bindingRevision = 1
    store.saveWorkspaceGrant('agent', 'changed-grant', 'node', 'workspace', 'changed-directory', true, false)
    selection.workspaceGrantId = 'changed-grant'
    expect(()=>f.service.nativeLocalContext(selection,registration,'codex')).toThrow('工作目录已变化')
    await expect(prepare()).rejects.toThrow('工作目录已变化')
  },20000)
  it.each(['codex','claude-code'] as const)('keeps a selected %s project out of managed grants and other tool connections',async kind=>{
    const f=fixture(),store=f.service.store
    store.saveProfile({id:'agent',name:'Agent',harnessKind:'pi',harnessConfigJson:'{}',llmProvider:'',llmModel:'',capabilitiesJson:'[]',avatarDataUrl:null,createdBy:'alice',createdAt:'now',updatedAt:'now',revision:1})
    store.markSharedAgent('agent')
    store.importHubConversation('agent',{id:'session',title:null,created_at:'now',workspace_id:'workspace',execution_kind:'hub-loop'})
    const registration={version:2 as const,nodeId:'node',epoch:'epoch',token:'token',publicKey:'key',leaseMs:60000,nativeIdentity:{organizationId:'org',ownerUserId:1,publicUserId:'alice'}}
    f.service.enableNativeTasks(async()=>({start:()=>{throw Error('Unexpected execution')},outcome:()=>undefined,recoverStopped:async()=>{},close:async()=>{}}))
    const id='00000000-1111-4222-8333-444444444444'
    const send=vi.fn(async (_suffix:string,b:unknown)=>({id,agentId:'agent',nodeId:'node',workspaceRef:'native-project:connection:'+(b as {projectId:string}).projectId}))
    await f.service.nativeTasks!.connected(registration,send)
    const access='/api/desktop/private/native-runtimes/projects'
    const request=(action:string,p?:string,extra={})=>f.call('/api/desktop/private/agents/agent/native-projects','POST',{action,project_id:p,revision:1,connection_id:'connection',...extra})
    expect(await (await request('list')).json()).toMatchObject({enabled:false})
    expect(f.discover).not.toHaveBeenCalled()
    store.nativeConsent('connection',kind==='codex'?'codex-native-v1':'claude-stream-v2',true)
    f.readHub.mockResolvedValueOnce(Response.json({items:[{id:'connection',harnessKind:kind,host:{nodeId:'node'}}]}))
    expect((await f.call(access,'POST',{kind,connection_id:'connection',enabled:true})).status).toBe(200)
    f.readHub.mockImplementation(async()=>Response.json({agentId:'agent',revision:1,access:{connectionId:'connection'},connection:{host:{nodeId:'node'},harnessKind:kind}}))
    expect((await request('select',id)).status).toBe(409)
    expect(send).not.toHaveBeenCalled()
    const project=realpathSync(mkdtempSync(join(process.cwd(),'synbeat-project-')));roots.push(project)
    f.discover.mockResolvedValueOnce({credentialGeneration:7,rows:[{folder:project,updatedAt:1,directoryOnly:true}]})
    const list=await (await request('list')).json()
    expect(list.projects).toHaveLength(1)
    expect(list.projects[0].directoryOnly).toBe(true)
    const p=list.projects[0].id
    expect(list).not.toHaveProperty('items')
    expect((await request('preview',p,{id})).status).toBe(422)
    expect((await request('select',p,{path:project})).status).toBe(422)
    expect((await request('select',id)).status).toBe(409)
    expect(send).not.toHaveBeenCalled()
    expect((await request('select',p,{id})).status).toBe(422)
    const selected=await (await request('select',p)).json()
    expect(selected).toMatchObject({id,workspace_name:project.split(/[\\/]/).at(-1),file_access:false,project_memory:false})
    f.discover.mockResolvedValueOnce({credentialGeneration:7,rows:[{folder:project,updatedAt:2}]})
    expect((await (await request('list')).json()).projects).toMatchObject([{id:p,previouslySelected:true}])
    expect(JSON.stringify(send.mock.calls)).not.toContain(project)
    expect(store.workspaceGrant('agent',id)).toBeUndefined()
    expect(store.workspaceChoices('agent').items.some(i=>i.id===selected.workspace_id)).toBe(false)
    const selection={agentId:'agent',sessionId:'session',connectionId:'connection',bindingRevision:1,workspaceGrantId:id}
    expect(f.service.nativeLocalContext(selection,registration,kind).workspace).toBe(project)
    const restricted=vi.spyOn(store.nativeProjects,'restricted').mockReturnValue(true)
    expect(()=>f.service.nativeLocalContext(selection,registration,kind)).toThrow('请使用已授权的只读目录。')
    expect(await (await request('restore',p)).json()).toEqual({detail:'请使用已授权的只读目录。'})
    restricted.mockRestore()
    const history=(action:string)=>f.call('/api/desktop/private/agents/agent/sessions/session/native-history','POST',{action,id:action==='list'?undefined:id,connection_id:'connection',revision:1,workspace_grant_id:selected.id})
    expect((await history('resume')).status).toBe(403)
    const generated='bbbbbbbb-1111-4222-8333-444444444444'
    const known=vi.spyOn(f.service.nativeTasks!,'knownSessionIds').mockReturnValueOnce(new Set([generated]))
    f.reader.mockResolvedValueOnce({credentialGeneration:7,snapshot:{items:[id,generated].map(id=>({id,title:'test',updatedAt:1,busy:false})),messages:[]}})
    expect((await (await history('list')).json()).items.map((i:{id:string})=>i.id)).toEqual([id])
    known.mockReturnValueOnce(new Set([id]))
    expect(await (await history('list')).json()).toMatchObject({items:[],emptyReason:'already-listed'})
    known.mockRestore()
    expect((await history('list')).status).toBe(200)
    expect((await history('preview')).status).toBe(200)
    expect((await history('resume')).status).toBe(200)
    // A second editor can change and atomically replace source files during startup.
    const before=f.service.nativeLocalContext(selection,registration,kind)
    writeFileSync(join(project,'app.ts'),'export const revision=1')
    writeFileSync(join(project,'app.ts.tmp'),'export const revision=2')
    renameSync(join(project,'app.ts.tmp'),join(project,'app.ts'))
    expect(f.service.nativeLocalContext(selection,registration,kind)).toEqual(before)
    expect(send).toHaveBeenCalledTimes(1)
    store.nativeConsent('other',kind==='codex'?'codex-native-v1':'claude-stream-v2',true)
    expect(()=>f.service.nativeLocalContext({...selection,connectionId:'other'},registration,kind)).toThrow()
    expect((await request('restore',p)).ok).toBe(true)
    // Swapping the directory itself at the same path must still invalidate access.
    renameSync(project,project+'-old')
    roots.push(project+'-old')
    mkdirSync(project)
    expect(()=>f.service.nativeLocalContext(selection,registration,kind)).toThrow('工作目录已变化')
    renameSync(project,project+'-new')
    roots.push(project+'-new')
    renameSync(project+'-old',project)
    await f.call(access,'POST',{kind,connection_id:'connection',enabled:false})
    expect(()=>f.service.nativeLocalContext(selection,registration,kind)).toThrow()
    expect((await request('restore',p)).ok).toBe(false)
  },30000)
  it.each(['codex','claude-code'] as const)('only links locally selected %s history with the right account, consent and directory',async kind=>{
    const f=fixture(),store=f.service.store
    store.saveProfile({id:'agent',name:'Agent',harnessKind:'pi',harnessConfigJson:'{}',llmProvider:'',llmModel:'',capabilitiesJson:'[]',avatarDataUrl:null,createdBy:'alice',createdAt:'now',updatedAt:'now',revision:1})
    store.markSharedAgent('agent')
    store.importHubConversation('agent',{id:'session',title:null,created_at:'now',workspace_id:'workspace',execution_kind:'hub-loop'})
    const registration={version:2 as const,nodeId:'node',epoch:'epoch',token:'token',publicKey:'fixture-key',leaseMs:60000,nativeIdentity:{organizationId:'org',ownerUserId:1,publicUserId:'alice'}}
    f.service.enableNativeTasks(async()=>({start:()=>{throw Error('Unexpected execution')},outcome:()=>undefined,recoverStopped:async()=>{},close:async()=>{}}))
    await f.service.nativeTasks!.connected(registration,async()=>({}))
    const path='/api/desktop/private/agents/agent/sessions/session/native-history'
    const request=(action:string,id?:string)=>f.call(path,'POST',{action,id,connection_id:'connection',revision:1,workspace_grant_id:'grant'})
    const id='00000000-1111-4222-8333-444444444444'
    expect((await request('list')).status).toBe(403)
    store.nativeConsent('connection',kind==='codex'?'codex-native-v1':'claude-stream-v2',true)
    f.readHub.mockImplementation(async()=>Response.json({agentId:'agent',revision:1,access:{connectionId:'connection'},connection:{harnessKind:kind,host:{nodeId:'node'},revokedAt:null}}))
    const workspace=new PrivateFiles(join(f.root,'files')).executionRoot('workspace'),stat=lstatSync(workspace)
    const identity=createHash('sha256').update(JSON.stringify([realpathSync(workspace),stat.dev,stat.ino])).digest('hex')
    store.saveWorkspaceGrant('agent','grant','node','workspace',identity,true,false)
    const handoff=vi.spyOn(f.service.nativeTasks!,'handoff').mockResolvedValue({id})
    expect((await request('handoff',id)).status).toBe(422)
    expect(handoff).not.toHaveBeenCalled()
    expect(await (await request('handoff')).json()).toEqual({items:[],handoff:{id,harness:kind}})
    expect(handoff).toHaveBeenCalledWith({agentId:'agent',sessionId:'session',connectionId:'connection',bindingRevision:1,workspaceGrantId:'grant'},kind,expect.any(AbortSignal))
    expect(f.confirmHistory).not.toHaveBeenCalled()
    expect(f.reader).not.toHaveBeenCalled()
    handoff.mockResolvedValueOnce({blocked:true})
    const blocked=await request('handoff')
    expect(blocked.status).toBe(409)
    expect(await blocked.json()).toEqual({detail:expect.stringContaining('无法交还会话')})
    handoff.mockResolvedValueOnce({id:'not-a-session'})
    expect((await request('handoff')).status).toBe(409)
    handoff.mockResolvedValueOnce(undefined)
    expect((await request('handoff')).status).toBe(409)
    expect((await request('resume',id)).status).toBe(403)
    f.confirmHistory.mockResolvedValueOnce(false)
    expect(await (await request('list')).json()).toEqual({items:[],cancelled:true})
    expect(f.reader).not.toHaveBeenCalled()
    expect((await request('list')).status).toBe(200)
    expect((await request('preview',id.replace(/^0/,'1'))).status).toBe(403)
    expect((await request('preview',id)).status).toBe(200)
    expect((await request('current')).status).toBe(409)
    for(const [action,busy] of [['resume',true],['fork',null]] as const){
      f.reader.mockResolvedValueOnce({credentialGeneration:7,snapshot:{items:[{id,title:'test',updatedAt:1,busy}]}})
      const conflict=await request(action,id)
      expect(conflict.status).toBe(409)
      expect(await conflict.json()).toEqual({detail:expect.stringContaining(!busy?'重新检查':kind==='claude-code'?'仍在 Claude Code 中打开':'正在原工具中运行')})
    }
    expect((await request('resume',id)).status).toBe(200)
    expect((await request('fork',id)).status).toBe(409)
    expect((await request('current',id)).status).toBe(422)
    expect(await (await request('current')).json()).toMatchObject({messages:[{role:'user',text:'local only'}]})
    store.nativeTasks.submitted({id:'first',agentId:'agent',sessionId:'session',createdAt:new Date().toISOString()} as import('@synbeat/types').NativeRuntimeTask,'sent from SynBeat')
    f.reader.mockResolvedValueOnce({credentialGeneration:7,snapshot:{items:[{id,title:'test',updatedAt:1,busy:false}],
      messages:[{role:'user',text:'original'},{role:'user',text:'sent from SynBeat'}]}})
    expect((await (await request('current')).json()).messages).toEqual([{role:'user',text:'original'}])
    const before=f.confirmHistory.mock.calls.length
    f.reader.mockResolvedValueOnce({credentialGeneration:8,snapshot:{items:[{id,title:'test',updatedAt:1,busy:false}],messages:[]}})
    expect((await request('current')).status).toBe(409)
    expect(await (await request('current')).json()).toEqual({items:[],needsConsent:true})
    expect(f.confirmHistory).toHaveBeenCalledTimes(before)
    expect((await request('show')).status).toBe(200)
    expect(f.confirmHistory).toHaveBeenCalledTimes(before+1)
    expect(f.writeHub).not.toHaveBeenCalled()
    expect(f.service.nativeLocalContext({agentId:'agent',sessionId:'session',connectionId:'connection',bindingRevision:1,workspaceGrantId:'grant'},registration,kind).history).toEqual({mode:'resume',id,credentialGeneration:7,linkedAt:expect.any(Number)})
  })
  it.each(['codex','claude-code'] as const)('connects %s with one recent check and a verified registration receipt',async kind=>{
    const probe=vi.fn(async ():Promise<NativeRuntimeProbe>=>({...observation,harnessKind:kind,authentication:'present'}))
    const f=fixture(probe,undefined,probe)
    const path=base.replace('codex',kind)
    const policy=kind==='codex'?'codex-native-v1':'claude-stream-v2'
    f.service.enableNativeTasks(async () => ({ start: () => { throw new Error('No execution expected.') }, outcome: () => undefined, recoverStopped: async () => undefined, close: async () => undefined }))
    await f.service.nativeTasks!.connected({version:2,nodeId:'node',epoch:'epoch',token:'token',publicKey:'fixture-key',leaseMs:60000,
      nativeIdentity:{organizationId:'org',ownerUserId:1,publicUserId:'alice'}},async()=>({}))
    f.service.setExecutionStage('registered')
    expect(await (await f.call('/api/desktop/private/local-folders/status')).json()).toEqual({stage:'unavailable',native:true,nativeStage:'ready'})
    await f.call(path+'/probe','POST',{})
    const receipt={id:'registered',organizationId:'org',ownerUserId:1,harnessKind:kind,host:{kind:'device',nodeId:'node'},status:'online',revokedAt:null}
    f.writeHub.mockResolvedValueOnce(Response.json(receipt))
    expect((await f.call(path+'/register','POST',{policy})).status).toBe(200)
    expect(f.service.store.nativeConsent('registered',policy)).toBe(true)
    expect(await (await f.call('/api/desktop/private/native-runtimes/access')).json()).toMatchObject({nodeId:'node',approvals:[{id:'registered',kind}]})
    expect(f.writeHub).toHaveBeenCalledTimes(1)
    expect(f.readHub).not.toHaveBeenCalled()
    for(const mismatch of [{ownerUserId:2},{host:{kind:'device',nodeId:'other'}},{revokedAt:'revoked'},{harnessKind:'other'}]){
      f.writeHub.mockResolvedValueOnce(Response.json({...receipt,id:'invalid',...mismatch}))
      expect((await f.call(path+'/register','POST',{policy})).status).toBe(409)
      expect(f.service.store.nativeConsent('invalid',policy)).toBe(false)
    }
    expect(probe).toHaveBeenCalledTimes(1)
    const clock=vi.spyOn(performance,'now').mockReturnValue(performance.now()+61000)
    try{
      f.writeHub.mockResolvedValueOnce(Response.json(receipt))
      expect((await f.call(path+'/register','POST',{policy})).status).toBe(200)
      expect(probe).toHaveBeenCalledTimes(2)
    }finally{clock.mockRestore()}
  },20000)
  it('records explicit consent only for a current connection on this node', async () => {
    const f = fixture()
    const ready=async()=> (await f.call('/api/desktop/private/native-runtimes/readiness','GET')).json()
    expect(await ready()).toEqual({ready:false})
    f.service.enableNativeTasks(async () => ({ start: () => { throw new Error('No execution expected.') }, outcome: () => undefined, recoverStopped: async () => undefined, close: async () => undefined }))
    await f.service.nativeTasks!.connected({ version: 2, nodeId: 'node', epoch: 'epoch', token: 'token', publicKey: 'fixture-key', leaseMs: 60000,
      nativeIdentity: { organizationId: 'org', ownerUserId: 1, publicUserId: 'alice' } }, async () => ({}))
    expect(await ready()).toEqual({ready:true})
    const authorize = (input: unknown) => f.call(base + '/authorize', 'POST', input)
    f.readHub.mockImplementationOnce(async () => Response.json({items:[{id:'claude',harnessKind:'claude-code',host:{nodeId:'node'},revokedAt:null}]}))
    expect((await authorize({connection_id:'claude',policy:'codex-native-v1'})).status).toBe(409)
    f.readHub.mockImplementationOnce(async () => Response.json({items:[{id:'claude',harnessKind:'claude-code',host:{nodeId:'node'},revokedAt:null}]}))
    expect((await f.call(base.replace('/codex','/claude-code')+'/authorize','POST',{connection_id:'claude',policy:'claude-stream-v2'})).status).toBe(200)
    expect(f.service.store.nativeConsent('claude','codex-native-v1')).toBe(false)
    expect(f.service.store.nativeConsent('claude','claude-stream-v2')).toBe(true)
    expect((await authorize({ connection_id: 'connection' })).status).toBe(422)
    expect((await authorize({ connection_id: 'connection', policy: 'codex-native-v1' })).status).toBe(409)
    f.readHub.mockImplementation(async () => Response.json({ items: [{ id: 'connection', host: { nodeId: 'other' }, revokedAt: null }] }))
    expect((await authorize({ connection_id: 'connection', policy: 'codex-native-v1' })).status).toBe(409)
    f.readHub.mockImplementation(async () => Response.json({ items: [{ id: 'connection', host: { nodeId: 'node' }, revokedAt: 'revoked' }] }))
    expect((await authorize({ connection_id: 'connection', policy: 'codex-native-v1' })).status).toBe(409)
    expect(f.service.store.nativeConsent('connection', 'codex-native-v1')).toBe(false)
    f.readHub.mockImplementation(async () => Response.json({ items: [{ id: 'connection', host: { nodeId: 'node' }, revokedAt: null }] }))
    f.readHub.mockImplementationOnce(async()=>Response.json({items:[],next_cursor:'page2'}))
        expect((await authorize({ connection_id: 'connection', policy: 'codex-native-v1' })).status).toBe(200)
    expect(f.service.store.nativeConsent('connection', 'codex-native-v1')).toBe(true)
    expect(f.service.store.nativeConsent('connection', 'different-policy')).toBe(false)
  })
  it('restores Claude checks on navigation without probing, isolates users and verifies again on registration',async()=>{
    const result:NativeRuntimeProbe={...observation,harnessKind:'claude-code',authentication:'present'}
    const probe=vi.fn(async()=>result)
    const f=fixture(undefined,undefined,probe),other=fixture(undefined,undefined,probe)
    const path=base.replace('/codex','/claude-code')
    expect(await (await f.call(path)).json()).toEqual({probe:null})
    expect(probe).not.toHaveBeenCalled()
    expect(await (await f.call(path+'/probe','POST',{})).json()).toEqual({probe:result})
    expect(await (await f.call(path)).json()).toEqual({probe:result})
    expect(await (await other.call(path)).json()).toEqual({probe:null})
    expect(probe).toHaveBeenCalledTimes(1)
    expect(f.writeHub).not.toHaveBeenCalled()
    f.writeHub.mockResolvedValueOnce(Response.json({id:'connection',harnessKind:'claude-code'}))
    expect((await f.call(path+'/register','POST',{})).status).toBe(200)
    expect(probe).toHaveBeenCalledTimes(2)
  },15000)
  it('only probes on explicit POST and keeps the observation local to the account session', async () => {
    const f = fixture(), other = fixture()
    expect(await (await f.call()).json()).toEqual({ probe: null, action: null })
    expect(f.probe).not.toHaveBeenCalled()
    expect(await (await f.call(base + '/probe', 'POST', {})).json()).toEqual({ probe: observation })
    expect(await (await f.call()).json()).toEqual({ probe: observation, action: null })
    expect(await (await other.call()).json()).toEqual({ probe: null, action: null })
    expect(f.readHub).not.toHaveBeenCalled()
    expect(other.readHub).not.toHaveBeenCalled()
  })
  it('rejects renderer-supplied binaries, tokens, commands and unsupported operations', async () => {
    const f = fixture()
    for (const input of [{ path: '/tmp/codex' }, { command: 'codex' }, { token: 'secret' }, { status: 'ready' }]) {
      expect((await f.call(base + '/probe', 'POST', input)).status).toBe(422)
    }
    expect((await f.call(base + '/probe')).status).toBe(405)
    expect((await f.call(base, 'DELETE')).status).toBe(405)
    expect(f.probe).not.toHaveBeenCalled()
  })
  it('registers only host metadata after a fresh local protocol check', async () => {
    const f = fixture()
    await f.call(base + '/probe', 'POST', {})
    expect(f.writeHub).not.toHaveBeenCalled()
    const response = await f.call(base + '/register', 'POST', {})
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ probe: observation, connection: { id: 'connection' } })
    expect(f.probe).toHaveBeenCalledTimes(2)
    expect(f.writeHub).toHaveBeenCalledExactlyOnceWith('/api/hub/runtime/native-connections', {
      method: 'POST', body: { device_id: 'desktop-11111111-1111-1111-1111-111111111111', harness_kind: 'codex' },
    })
  })
  it('does not register a missing runtime or accept renderer-provided registration metadata', async () => {
    const f = fixture(vi.fn(async () => ({ ...observation, installation: 'not_found', protocol: 'not_checked' })))
    expect((await f.call(base + '/register', 'POST', { device_id: 'another-device' })).status).toBe(422)
    expect(f.probe).not.toHaveBeenCalled()
    expect((await f.call(base + '/register', 'POST', {})).status).toBe(409)
    expect(f.writeHub).not.toHaveBeenCalled()
  })
  it('aborts an outstanding check on logout and never returns its result to the closed profile', async () => {
    let finish!: (value: NativeRuntimeProbe) => void, observed!: AbortSignal
    let start!: () => void
    const started = new Promise<void>(resolve => { start = resolve })
    const probe = vi.fn((signal: AbortSignal) => {
      observed = signal; start()
      return new Promise<NativeRuntimeProbe>(resolve => { finish = resolve })
    })
    const f = fixture(probe)
    const pending = f.call(base + '/register', 'POST', {})
    await started
    await f.service.close()
    expect(observed.aborted).toBe(true)
    finish(observation)
    expect((await pending).status).toBe(401)
    expect(f.writeHub).not.toHaveBeenCalled()
  })
  it('does not launch a check when its request body arrives after logout', async () => {
    const f = fixture()
    let stream!: ReadableStreamDefaultController<Uint8Array>
    const pending = f.service.handle(new Request('synbeat://team' + base + '/probe', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: new ReadableStream<Uint8Array>({ start(controller) { stream = controller } }), duplex: 'half',
    } as RequestInit))
    await f.service.close()
    stream.enqueue(new TextEncoder().encode('{}')); stream.close()
    expect((await pending)!.status).toBe(401)
    expect(f.probe).not.toHaveBeenCalled()
  })
  it('keeps login local and opens only the current host-owned URL, never a renderer URL', async () => {
    const launch = vi.fn(() => spawn(process.execPath, [fileURLToPath(new URL('./fixtures/codex-setup-actions.cjs', import.meta.url)), 'login-wait'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }))
    const actions = new CodexSetupActions({ platform: 'win32', discover: async () => ({ kind: 'found', executable: process.execPath }), launch }, 15_000)
    const f = fixture(undefined, actions)
    expect((await f.call(base + '/login', 'POST', { type: 'apiKey', token: 'secret' })).status).toBe(422)
    expect((await f.call(base + '/windows-sandbox', 'POST', { mode: 'unelevated' })).status).toBe(422)
    expect(launch).not.toHaveBeenCalled()
    const started = await (await f.call(base + '/login', 'POST', {})).json()
    expect(started.action.status).toBe('running')
    expect(f.openNativeLogin).toHaveBeenCalledExactlyOnceWith('https://auth.openai.com/oauth/authorize?state=fixture')
    f.openNativeLogin.mockClear()
    expect((await f.call(base + '/register', 'POST', {})).status).toBe(409)
    expect((await f.call(base + '/probe', 'POST', {})).status).toBe(409)
    expect((await f.call(base + '/open-login', 'POST', { action_id: started.action.id, url: 'https://evil.test' })).status).toBe(422)
    expect((await f.call(base + '/open-login', 'POST', { action_id: 'stale' })).status).toBe(409)
    expect(f.openNativeLogin).not.toHaveBeenCalled()
    expect((await f.call(base + '/open-login', 'POST', { action_id: started.action.id })).status).toBe(200)
    expect(f.openNativeLogin).toHaveBeenCalledExactlyOnceWith('https://auth.openai.com/oauth/authorize?state=fixture')
    expect((await f.call(base + '/cancel-setup', 'POST', { action_id: started.action.id })).status).toBe(200)
    expect((await (await f.call()).json()).action).toEqual({ id: started.action.id, kind: 'login', status: 'cancelled' })
    expect((await f.call(base + '/open-login', 'POST', { action_id: started.action.id })).status).toBe(409)
    expect(f.readHub).not.toHaveBeenCalled(); expect(f.writeHub).not.toHaveBeenCalled()
  })
})
