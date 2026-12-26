import { setLanguage } from './language'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { PrivateEnvironmentTrigger, type Control } from './components/PrivateExecutionControl'
import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { api, defaultModelForProvider, isUnregisteredOfficialModel, selectableProviderModels, unregisteredOfficialModels, type LlmProvider } from './api'
import { boundEnvironmentChoice, environmentMode, environmentStatus, preferCloudForNewSession, savedFolderIssue } from './executionEnvironment'
import type { LocalExecutionEnvironment, PrivateExecutionView } from '@synbeat/types'

const local:LocalExecutionEnvironment={device_name:'Fixture PC',cloud_available:true,device_available:true,preference:'cloud_loop',setup_required:true,current_id:'project',items:[{id:'project',name:'Project',storage:'local'}]}
const view:PrivateExecutionView={available:true,cloud_supported:true,task:null}
afterEach(()=>vi.unstubAllGlobals())
describe('execution environment presentation and requests',()=>{
  const website = {id:'web',agent_id:'agent',device_id:'pc',device_name:'PC',workspace_id:'folder',workspace_name:'website',
    version:4,read_only:false,project_memory:false,online:true,usable:true,native_dsh:false}
  const saved:PrivateExecutionView = {...view,available:false,settings:{device_grant_id:'web',device_grant_version:4},
    device_workspaces:[{...website,id:'other',workspace_name:'unrelated'},website]}
  const device = {enabled:true,node_id:'pc',device_name:'PC',workspace_name:'website',workspace_grant_id:'web',
    consent_id:'consent',execution_target:'device' as const,execution_mode:'cloud_loop' as const,online:false}
  it('shows a revoked local folder from the exact saved selection without restoring access',()=>{
    const revoked = {...saved,device_workspaces:[saved.device_workspaces![0],{...website,version:5,online:false,usable:false}]}
    for(const binding of [undefined,device]){
      const state = {...revoked,binding}
      expect(savedFolderIssue(state)).toMatchObject({name:'website',device:'PC',label:'待授权'})
      expect(environmentStatus(state,null)).toEqual({ready:false,label:'待授权'})
    }
    expect(boundEnvironmentChoice(revoked)).toBe('')
    expect(savedFolderIssue(saved)).toMatchObject({name:'website',label:'待确认'})
    expect(savedFolderIssue({...saved,device_workspaces:[saved.device_workspaces![0]]})).toMatchObject({name:'上次的本地目录',label:'暂不可用'})
  })
  it('distinguishes reconnecting, offline and restored folders from revoked access',()=>{
    const state = {...saved,binding:device}
    expect(savedFolderIssue({...state,device_workspaces:[{...website,usable:false,online:false}]})).toMatchObject({name:'website',label:'暂不可用'})
    expect(environmentStatus({...state,device_workspaces:[{...website,online:false}]},null)).toEqual({ready:false,label:'设备离线，暂不能执行'})
    expect(savedFolderIssue(state)).toMatchObject({name:'website',label:'待确认'})
    expect(savedFolderIssue({...state,binding:{...device,online:true}})).toBeUndefined()
    expect(environmentStatus({...state,binding:{...device,online:true}},null)).toEqual({ready:true,label:'在线'})
  })
  it('renders the last folder and its access state in the sidebar even with a pinned model',()=>{
    vi.stubGlobal('React',React)
    const state = {...saved,device_workspaces:[{...website,version:5,online:false,usable:false}],
      cloud_config_overridden:true,agent_model:{provider_id:'a',model:'a'},cloud_config:{provider_id:'b',model:'b'}}
    const render=()=>{
      const control={eligible:true,view:state,folderIssue:savedFolderIssue(state)} as Control
      return renderToStaticMarkup(React.createElement(PrivateEnvironmentTrigger,{control}))
    }
    expect(render()).toContain('data-ready="false"')
    expect(render().replace(/<[^>]*>/g,'')).toContain('website· 待授权')
    try {
      setLanguage('en')
      expect(render().replace(/<[^>]*>/g,'')).toContain('website· Access required')
    } finally { setLanguage('zh-CN') }
  })
  it('does not infer a previous device from the roster or a cloud workspace',()=>{
    expect(savedFolderIssue({...saved,settings:null})).toBeUndefined()
    expect(environmentStatus({...saved,settings:null},null)).toEqual({ready:false,label:'待选择执行环境'})
    expect(savedFolderIssue({...saved,binding:{...device,execution_target:'cloud_sandbox'}})).toBeUndefined()
  })
  it('labels a legacy chat workspace as unconfirmed without granting file access or picking a device',()=>{
    const chat={id:'old',agent_id:'agent',workspace_id:'web',has_managed_history:true}
    const legacy={...saved,settings:null,cloud_sandbox:{available:true,items:[{id:'different',name:'Other'},{id:'web',name:'website'}]}}
    const issue=savedFolderIssue(legacy,chat)
    expect(issue).toMatchObject({name:'website',label:'待确认'})
    expect(issue?.hint).toContain('会话所属')
    vi.stubGlobal('React',React)
    const render=(folderIssue:Control['folderIssue'])=>renderToStaticMarkup(React.createElement(PrivateEnvironmentTrigger,
      {control:{eligible:true,view:legacy,folderIssue} as Control})).replace(/<[^>]*>/g,'')
    expect(render(issue)).toBe('website· 待确认')
    expect(render(undefined)).toBe('待选择执行环境')
    expect(environmentStatus(legacy,null,false,issue)).toEqual({ready:false,label:'待确认'})
    expect(boundEnvironmentChoice(legacy)).toBe('')
    expect(savedFolderIssue(legacy,{...chat,has_managed_history:false})).toBeUndefined()
    expect(savedFolderIssue(legacy,{...chat,workspace_id:'missing'})).toBeUndefined()
    const task={session_id:'old',agent_id:'agent',execution_target:'device',node_id:'pc',workspace_ref:'folder'} as NonNullable<PrivateExecutionView['task']>
    expect(savedFolderIssue({...legacy,task,device_workspaces:[website]},chat)).toMatchObject({name:'website',device:'PC'})
    expect(savedFolderIssue({...legacy,task},chat)?.name).toBe('上次的本地目录')
    expect(savedFolderIssue({...legacy,task:{...task,node_id:'other'}},chat)?.name).toBe('上次的本地目录')
    expect(savedFolderIssue({...legacy,task:{...task,session_id:'new'}},chat)).toBeUndefined()
  })
  it('preserves device consent revisions and never calls an online device ready before dispatch is available',async()=>{
    vi.stubGlobal('window',{location:{origin:'https://hub.test'}});vi.stubGlobal('localStorage',{getItem:()=>null})
    const fetch=vi.fn(async(_input:RequestInfo|URL,_init?:RequestInit)=>Response.json(view));vi.stubGlobal('fetch',fetch)
    await api.selectAgentWorkspace('agent','session','grant','cloud_loop',undefined,{version:4,grant_version:7,expected_grant_id:'token'})
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({grant_id:'grant',mode:'cloud_loop',version:4,grant_version:7,expected_grant_id:'token'})
    await api.controlPrivateTask('agent','session','task',{type:'review',request_id:'review',settings_version:4,process_stopped:true})
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toMatchObject({type:'review',settings_version:4,process_stopped:true})
    const configured:PrivateExecutionView={...view,device_execution_available:false,device_workspaces:[{id:'grant',agent_id:'agent',device_id:'node',device_name:'PC',workspace_id:'project',workspace_name:'Project',read_only:true,project_memory:false,online:true,native_dsh:false}],
      binding:{enabled:true,node_id:'node',device_name:'PC',workspace_name:'Project',workspace_grant_id:'grant',consent_id:'sql-consent',online:true,execution_target:'device'}}
    expect(boundEnvironmentChoice(configured)).toBe('grant')
    expect(environmentStatus(configured,null)).toEqual({ready:false,label:'设备执行服务尚未就绪'})
  })
  it('keeps the retired device_loop mode unavailable even when the computer is online',()=>{
    const selected:PrivateExecutionView={...view,device_execution_available:true,device_execution_modes:['cloud_loop'],
      binding:{enabled:true,node_id:'node',device_name:'PC',workspace_name:'Project',consent_id:'sql-consent',online:true,execution_target:'device',execution_mode:'cloud_loop'}}
    expect(environmentStatus(selected,null)).toEqual({ready:true,label:'在线'})
    // Legacy sessions still pinned to the retired mode must re-select before running.
    expect(environmentStatus({...selected,binding:{...selected.binding!,execution_mode:'device_loop'}},null))
      .toEqual({ready:false,label:'所选设备运行模式已停用，请重新选择执行环境'})
    expect(environmentStatus({...selected,device_execution_available:false},null).ready).toBe(false)
    expect(environmentStatus({...selected,binding:{...selected.binding!,cloud_tools_online:false}},null)).toEqual({ready:false,label:'电脑工具通道尚未连接'})
  })
  it('preserves SQL configuration versions in cloud selection and permission requests',async()=>{
    vi.stubGlobal('window',{location:{origin:'https://hub.test'}})
    vi.stubGlobal('localStorage',{getItem:()=>null})
    const fetch=vi.fn(async(_input:RequestInfo|URL,_init?:RequestInit)=>Response.json({...view,settings_version:8}));vi.stubGlobal('fetch',fetch)
    await api.bindCloudSandbox('agent','chat',{enabled:true,workspace_id:'project',version:7,cloud_config:{provider_id:'p',model:'m'}})
    await api.configureCloudExecution('agent','chat',{provider_id:'p',model:'m',version:8})
    await api.setPrivatePermissionMode('agent','chat','consent','request',9)
    expect(fetch.mock.calls.map(([,init])=>JSON.parse(String(init?.body)).version)).toEqual([7,8,9])
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({cloud_config:{provider_id:'p',model:'m'}})
    const configured={...view,binding:{enabled:true,node_id:'cloud',device_name:'Cloud',workspace_name:'Project',online:true,consent_id:'c',execution_target:'cloud_sandbox' as const}}
    expect(environmentStatus({...configured,reviews:[{agent_id:'a',session_id:'s',job_id:'j',attempt:1}]},null)).toEqual({ready:false,label:'需要检查上次执行结果'})
  })
  it('saves conversation permissions separately so subsequent and queued tasks use the current choice',async()=>{
    vi.stubGlobal('window',{location:{origin:'https://hub.test'}})
    vi.stubGlobal('localStorage',{getItem:()=>null})
    const fetch=vi.fn(async(_input:RequestInfo|URL,_init?:RequestInit)=>Response.json(view));vi.stubGlobal('fetch',fetch)
    await api.setPrivatePermissionMode('agent','chat','consent','full')
    expect(String(fetch.mock.calls[0][0])).toContain('/execution/permission-mode')
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({expected_consent_id:'consent',permission_mode:'full'})
    await api.submitPrivateTask('agent','chat','first','request-1','consent')
    await api.setPrivatePermissionMode('agent','chat','consent','request')
    await api.submitPrivateTask('agent','chat','queued','request-2','consent')
    for (const index of [1,3]) {
      const body=JSON.parse(String(fetch.mock.calls[index][1]?.body))
      expect(body.expected_consent_id).toBe('consent')
      expect(body).not.toHaveProperty('permission_mode')
    }
  })
  it('uses Hub sandbox readiness without requiring this App or its local setup state',()=>{
    const cloud:PrivateExecutionView={...view,binding:{enabled:true,node_id:'cloud-sandbox:project',device_name:'云端沙箱',workspace_name:'Cloud',online:true,consent_id:'consent',execution_mode:'cloud_loop',execution_target:'cloud_sandbox'}}
    expect(environmentStatus(cloud,local)).toEqual({ready:true,label:'云端沙箱（离线）'})
    expect(environmentStatus({...cloud,binding:{...cloud.binding!,online:false}},null)).toEqual({ready:false,label:'云端沙箱不可用'})
  })
  it('leaves an unbound private chat unselected and retains an existing workspace choice', () => {
    const grant = { id: 'grant', agent_id: 'agent', device_id: 'mac', device_name: 'Mac', workspace_id: 'folder', workspace_name: 'Folder', read_only: false, project_memory: false, online: true, native_dsh: false }
    const available: PrivateExecutionView = { ...view, cloud_sandbox: { available: true, items: [{ id: 'project', name: 'Cloud' }] }, device_workspaces: [grant] }
    const binding = { enabled: true, node_id: 'mac', consent_id: 'workspace-grant:grant:scope', device_name: 'Mac', workspace_name: 'Folder', workspace_ref: 'folder', online: true }
    expect(boundEnvironmentChoice(available)).toBe('')
    expect(boundEnvironmentChoice({ ...available, binding: { ...binding, enabled: false } })).toBe('')
    expect(boundEnvironmentChoice({ ...available, binding })).toBe('grant')
    expect(boundEnvironmentChoice({ ...available, binding: { ...binding, execution_target: 'cloud_sandbox', workspace_ref: 'project' } })).toBe('cloud:project')
  })
  it('uses desktop authentication and Hub execution routes in the Linux cloud client', async () => {
    vi.stubGlobal('window',{location:{origin:'synbeat://team'},synbeatHubDesktop:{version:1,apiOrigin:'synbeat://team'}})
    const setItem=vi.fn()
    vi.stubGlobal('localStorage',{getItem:()=>null,setItem})
    const fetch=vi.fn(async (_input:RequestInfo|URL,_init?:RequestInit)=>Response.json(view))
    vi.stubGlobal('fetch',fetch)
    await api.login('alice','fixture')
    expect(setItem).not.toHaveBeenCalled()
    await api.bindCloudSandbox('agent','chat',{enabled:true,workspace_id:'hub-project',read_only:true,project_memory:false})
    expect(fetch.mock.calls.map(([url])=>String(url))).toEqual([
      'synbeat://team/api/hub/auth/login','synbeat://team/api/agents/agent/sessions/chat/execution/sandbox',
    ])
  })
  it('sends explicit cloud project consent through the Hub route on Web',async()=>{
    vi.stubGlobal('window',{location:{origin:'https://hub.test'}})
    vi.stubGlobal('localStorage',{getItem:()=>null})
    const fetch=vi.fn(async(_input:RequestInfo|URL,_init?:RequestInit)=>Response.json(view));vi.stubGlobal('fetch',fetch)
    await api.bindCloudSandbox('agent','chat',{enabled:true,workspace_id:'hub-project',read_only:true,project_memory:false})
    expect(String(fetch.mock.calls[0][0])).toContain('/api/agents/agent/sessions/chat/execution/sandbox')
  })
  it('prefers the cloud only for supported new App conversations, preserving legacy and other harness flows',()=>{
    const input={desktop:true,supported:true,harness:'pi',shared:true}
    expect(preferCloudForNewSession(input)).toBe(true)
    for(const patch of [{desktop:false},{supported:false},{harness:'dsh'},{shared:false}])expect(preferCloudForNewSession({...input,...patch})).toBe(false)
    expect(environmentMode(view,local)).toBe('cloud_loop');expect(environmentMode(view,null)).toBe('cloud_loop')
  })
  it('defaults new supported Web conversations to the Hub Loop and waits for explicit tool consent',()=>{
    expect(preferCloudForNewSession({desktop:false,supported:true,harness:'pi',shared:true,hubConversations:true})).toBe(true)
    expect(preferCloudForNewSession({desktop:false,supported:true,harness:'dsh',shared:true,hubConversations:true})).toBe(false)
    const pending={...view,execution_preference:'cloud_loop' as const}
    expect(environmentMode(pending,null)).toBe('cloud_loop')
    expect(environmentStatus(pending,null)).toEqual({ready:false,label:'待授权执行环境'})
  })
  it('starts OpenCode in the unified App and Web flow when the Hub advertises it',()=>{
    const discovery={desktop:false,supported:true,shared:true,hubConversations:true,harness:'hermes'}
    expect(preferCloudForNewSession({...discovery,hubHarnesses:['hermes']})).toBe(true)
    expect(preferCloudForNewSession({...discovery,hubHarnesses:[]})).toBe(false)
    const input={supported:true,harness:'opencode',shared:true,hubConversations:true,hubOpenCodeConversations:true}
    for(const desktop of [false,true]){
      expect(preferCloudForNewSession({...input,desktop})).toBe(true)
      expect(preferCloudForNewSession({...input,desktop,hubOpenCodeConversations:false})).toBe(false)
    }
  })
  it('uses DSH cloud conversations only when explicitly advertised',()=>{
    for(const desktop of [false,true]){
      const input={desktop,supported:true,harness:'dsh',shared:true,hubConversations:true}
      expect(preferCloudForNewSession(input)).toBe(false)
      expect(preferCloudForNewSession({...input,hubDshConversations:true})).toBe(true)
    }
  })
  it('uses the same idempotent creation payload from App and Web without device or workspace authority',async()=>{
    vi.stubGlobal('localStorage',{getItem:()=>null})
    const fetch=vi.fn(async(_input:RequestInfo|URL,_init?:RequestInit)=>Response.json({system_session_id:'hub-chat',execution_kind:'hub-loop'}));vi.stubGlobal('fetch',fetch)
    for(const desktop of [false,true]){
      vi.stubGlobal('window',{location:{origin:'https://hub.test'},...(desktop?{synbeatDesktop:{version:1,apiOrigin:'https://hub.test'}}:{})})
      await api.createHubConversation('agent','same-intent')
      const [path,init]=fetch.mock.calls.at(-1)!
      expect(String(path)).toContain(desktop?'/api/desktop/private/agents/agent/conversations':'/api/agents/agent/conversations')
      expect(JSON.parse(String(init?.body))).toEqual({request_id:'same-intent'})
    }
  })
  it('never presents an unknown or offline cloud environment as ready',()=>{
    const configured={...view,binding:{enabled:true,node_id:'node',device_name:'PC',workspace_name:'Project',online:false,consent_id:'grant',execution_mode:'cloud_loop' as const}}
    expect(environmentStatus(configured,{...local,setup_required:false})).toMatchObject({ready:false,label:expect.stringContaining('离线')})
    expect(environmentStatus(configured,{...local,setup_required:false},true)).toMatchObject({ready:false,label:'连接状态待确认'})
    expect(environmentStatus({...configured,binding:{...configured.binding,online:true}},{...local,setup_required:false})).toEqual({ready:true,label:'在线'})
    expect(environmentStatus(view,local).label).toBe('待完成环境设置')
    expect(environmentStatus(view,{...local,setup_required:false}).label).toBe('待授权执行环境')
  })
  it('creates without environment authority and sends explicit preferences only when selecting through App routes',async()=>{
    vi.stubGlobal('window',{synbeatDesktop:{version:1,apiOrigin:'https://desktop.test'},location:{origin:'https://desktop.test'}})
    const fetch=vi.fn(async(_input:RequestInfo|URL,_init?:RequestInit)=>Response.json({system_session_id:'new'}));vi.stubGlobal('fetch',fetch)
    await api.createSession('agent','project','',true)
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({request_id:expect.any(String)})
    await api.selectExecutionEnvironment('agent','new',{mode:'cloud_loop',workspace_id:'project',read_only:true,project_memory:false})
    expect(String(fetch.mock.calls[1][0])).toContain('/api/desktop/private/agents/agent/sessions/new/execution-environment')
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({mode:'cloud_loop',workspace_id:'project',read_only:true,project_memory:false})
  })
  it('filters official-pool provider models to registered models and supports clearing session model overrides', async () => {
    const officialProvider: LlmProvider = {
      id: 'official-glm', name: '官方-glm-5.3', kind: 'openai', baseUrl: 'https://model.example/v1',
      models: ['glm-5.3-flash', 'glm-5.3'], enabled: true, shared: true, owner: 'organization',
      official_pool: true, official_models: ['glm-5.3'], official_default_model: 'glm-5.3',
    }
    const personalProvider: LlmProvider = {
      id: 'my-glm', name: 'glm', kind: 'openai', baseUrl: 'https://model.example/v1',
      models: ['glm-5.3-flash', 'glm-5.3'], enabled: true, shared: false, owner: 'alice',
    }
    expect(selectableProviderModels(officialProvider)).toEqual(['glm-5.3'])
    expect(defaultModelForProvider(officialProvider)).toBe('glm-5.3')
    expect(unregisteredOfficialModels(officialProvider)).toEqual(['glm-5.3-flash'])
    expect(isUnregisteredOfficialModel(officialProvider, 'glm-5.3-flash')).toBe(true)
    expect(isUnregisteredOfficialModel(officialProvider, 'glm-5.3')).toBe(false)
    expect(selectableProviderModels(personalProvider)).toEqual(['glm-5.3-flash', 'glm-5.3'])
    expect(defaultModelForProvider(personalProvider)).toBe('glm-5.3-flash')
    expect(isUnregisteredOfficialModel(personalProvider, 'glm-5.3-flash')).toBe(false)

    vi.stubGlobal('window', { location: { origin: 'https://hub.test' } })
    vi.stubGlobal('localStorage', { getItem: () => null })
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json(view))
    vi.stubGlobal('fetch', fetch)
    await api.configureCloudExecution('agent', 'chat', { provider_id: null, model: null, version: 5 })
    await api.bindCloudSandbox('agent', 'chat', { enabled: true, workspace_id: 'ws', cloud_config: null, version: 6 })
    await api.selectAgentWorkspace('agent', 'chat', 'grant', 'cloud_loop', null, { version: 7, grant_version: 1, expected_grant_id: 'g' })
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ provider_id: null, model: null, version: 5 })
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({ enabled: true, workspace_id: 'ws', cloud_config: null, version: 6 })
    expect(JSON.parse(String(fetch.mock.calls[2][1]?.body))).toEqual({ grant_id: 'grant', mode: 'cloud_loop', cloud_config: null, version: 7, grant_version: 1, expected_grant_id: 'g' })
  })
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
