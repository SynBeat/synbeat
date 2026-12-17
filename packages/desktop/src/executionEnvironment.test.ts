import { hubSessionFixture } from './hubSessionFixture.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { tmpdir } from 'node:os'

import { PrivateStore } from './privateStore.js'
import { privateAgentProfile } from './privateAgents.js'
import { selectExecutionEnvironment } from './executionEnvironment.js'
import type { PrivateExecutionView } from '@synbeat/types'

const roots=vi.hoisted(()=>new Set<string>())
vi.mock('@synbeat/local-workspace',async original=>{
  const actual=await original<typeof import('@synbeat/local-workspace')>()
  const temporary=(path:string)=>[...roots].some(root=>{const p=relative(root,path);return !p||!isAbsolute(p)&&p!=='..'&&!p.startsWith('..\\')&&!p.startsWith('../')})
  return {...actual,ensurePrivateDirectory:(path:string)=>{if(temporary(path))mkdirSync(path,{recursive:true});else actual.ensurePrivateDirectory(path)},assertPrivateStorage:(path:string)=>{if(!temporary(path))actual.assertPrivateStorage(path)}}
})
const stores:PrivateStore[]=[]
afterEach(()=>{for(const s of stores.splice(0))s.close();for(const r of roots)rmSync(r,{recursive:true,force:true});roots.clear()})
function fixture(){
  const root=mkdtempSync(join(realpathSync(tmpdir()),'ax-environment-'));roots.add(root)
  const store=new PrivateStore(root);stores.push(store)
  store.saveProfile({...privateAgentProfile({name:'Fixture'},'alice'),id:'agent'});store.markSharedAgent('agent')
  const session=hubSessionFixture(store,'agent');store.conversationSynced(session.id)
  const target=store.addWorkspace({name:'Next project'}),trace:string[]=[]
  let view:PrivateExecutionView={available:true,cloud_supported:true,task:null},fail=''
  const cloud={allow:vi.fn(async(_a:string,_sid:string,enabled:boolean)=>{
    trace.push(enabled?'grant-cloud':'disable-cloud')
    store.setCloudToolConsent('agent',session.id,'node',false,'cloud-next',false,'identity')
    if(fail==='disable'&&!enabled||fail==='grant'&&enabled)throw new Error('Synthetic lost acknowledgement')
    if(enabled)store.setCloudToolConsent('agent',session.id,'node',true,'cloud-next',false,'identity')
  })},device={allow:vi.fn(async(_a:string,_sid:string,enabled:boolean)=>{trace.push(enabled?'grant-device':'disable-device');store.setRemoteConsent('agent',session.id,'node',enabled,'local-next')})}
  const input={cloud,device,readView:async()=>{trace.push('status');return view},validateWorkspace:(id:string)=>{trace.push('validate:'+id)},pull:async()=>{trace.push('sync')}}
  const value={mode:'cloud_loop' as const,workspace_id:target,read_only:true,project_memory:true}
  return {root,store,session,target,trace,cloud,device,input,value,setView:(v:PrivateExecutionView)=>{view=v},fail:(at:string)=>{fail=at},select:()=>selectExecutionEnvironment(store,'agent',session.id,value,input)}
}
describe('explicit execution environment selection',()=>{
  it('sends the reviewed SQL version and model in one cloud sandbox selection',async()=>{
    const f=fixture(),view:PrivateExecutionView={available:true,settings_version:4,cloud_supported:true,cloud_sandbox:{available:true,items:[{id:'hub-project',name:'Cloud'}]},task:null,
      binding:{enabled:true,execution_target:'cloud_sandbox',execution_mode:'cloud_loop',node_id:'cloud-sandbox:old',workspace_name:'Old',device_name:'Cloud',online:true,consent_id:'old'}}
    f.setView(view)
    const bind=vi.fn(async()=>({...view,settings_version:5})),configure=vi.fn()
    const cloud_config={provider_id:'provider',model:'model'}
    await selectExecutionEnvironment(f.store,'agent',f.session.id,{...f.value,execution_target:'cloud_sandbox',workspace_id:'hub-project',settings_version:4,cloud_config},{...f.input,sandbox:{bind},configure})
    expect(bind).toHaveBeenCalledExactlyOnceWith({enabled:true,workspace_id:'hub-project',read_only:true,project_memory:true,version:4,cloud_config})
    expect(configure).not.toHaveBeenCalled();expect(f.store.executionReady(f.session.id)).toBe(true)
  })
  it('does not adopt a newer SQL version silently or revoke local authority on a stale selection',async()=>{
    const f=fixture();f.store.setRemoteConsent('agent',f.session.id,'node',true,'old')
    f.setView({available:true,settings_version:5,cloud_supported:true,cloud_sandbox:{available:true,items:[{id:'hub-project',name:'Cloud'}]},task:null})
    const bind=vi.fn()
    for(const settings_version of [undefined,4])await expect(selectExecutionEnvironment(f.store,'agent',f.session.id,{...f.value,settings_version,execution_target:'cloud_sandbox',workspace_id:'hub-project'},{...f.input,sandbox:{bind}})).rejects.toThrow('配置已变化')
    expect(bind).not.toHaveBeenCalled();expect(f.device.allow).not.toHaveBeenCalled();expect(f.store.remoteConsent(f.session.id)?.enabled).toBe(1)
  })
  it('keeps selection incomplete when a SQL acknowledgement has no exact next version',async()=>{
    const f=fixture(),view={available:true,settings_version:5,cloud_supported:true,cloud_sandbox:{available:true,items:[{id:'hub-project',name:'Cloud'}]},task:null}
    f.setView(view)
    const bind=vi.fn(async()=>({...view,settings_version:7}))
    await expect(selectExecutionEnvironment(f.store,'agent',f.session.id,{...f.value,settings_version:5,execution_target:'cloud_sandbox',workspace_id:'hub-project'},{...f.input,sandbox:{bind}})).rejects.toThrow('无法确认执行配置版本')
    expect(bind).toHaveBeenCalledTimes(1);expect(f.store.executionReady(f.session.id)).toBe(false)
  })
  it('blocks environment changes while another conversation on this workspace requires review',async()=>{
    const f=fixture();f.setView({available:true,cloud_supported:true,task:null,reviews:[{agent_id:'another',session_id:'another',job_id:'job',attempt:1}]})
    await expect(f.select()).rejects.toThrow('完成结果检查');expect(f.cloud.allow).not.toHaveBeenCalled()
  })
  it('selects a Hub-owned cloud project after closing local consent, without changing a native directory',async()=>{
    const f=fixture();f.store.setRemoteConsent('agent',f.session.id,'node',true,'old')
    f.setView({available:true,cloud_supported:true,cloud_sandbox:{available:true,items:[{id:'hub-project',name:'Cloud'}]},task:null})
    const sandbox={bind:vi.fn(async (v:{enabled:boolean})=>{f.trace.push(v.enabled?'grant-sandbox':'disable-sandbox')})}
    await selectExecutionEnvironment(f.store,'agent',f.session.id,{...f.value,execution_target:'cloud_sandbox',workspace_id:'hub-project'},{...f.input,cloud:undefined,sandbox})
    expect(f.trace).toEqual(['sync','status','disable-device','grant-sandbox'])
    expect(f.store.session('agent',f.session.id)).toMatchObject({workspace_id:f.session.workspace_id,execution_preference:'cloud_loop',execution_setup_required:false})
    expect(sandbox.bind).toHaveBeenCalledWith({enabled:true,workspace_id:'hub-project',read_only:true,project_memory:true})
  })
  it('keeps cloud selection pending after a lost Hub acknowledgement without local authorization',async()=>{
    const f=fixture();f.setView({available:true,cloud_supported:true,cloud_sandbox:{available:true,items:[{id:'hub-project',name:'Cloud'}]},task:null})
    await expect(selectExecutionEnvironment(f.store,'agent',f.session.id,{...f.value,execution_target:'cloud_sandbox',workspace_id:'hub-project'},{...f.input,sandbox:{bind:async()=>{throw new Error('Lost Hub acknowledgement')}}})).rejects.toThrow('Lost Hub')
    expect(f.store.executionReady(f.session.id)).toBe(false);expect(f.store.session('agent',f.session.id).workspace_id).toBe(f.session.workspace_id)
    expect(f.cloud.allow).not.toHaveBeenCalled();expect(f.device.allow).not.toHaveBeenCalled()
  })
  it('must acknowledge closing a cloud sandbox before granting device execution',async()=>{
    const f=fixture();f.setView({available:true,cloud_supported:true,task:null,binding:{enabled:true,execution_target:'cloud_sandbox',execution_mode:'cloud_loop',node_id:'cloud-sandbox:project',workspace_name:'Cloud',device_name:'Cloud',online:true,consent_id:'old'}})
    await expect(selectExecutionEnvironment(f.store,'agent',f.session.id,f.value,{...f.input,sandbox:{bind:async()=>{throw new Error('Lost close acknowledgement')}}})).rejects.toThrow('Lost close')
    expect(f.cloud.allow).not.toHaveBeenCalled();expect(f.store.executionReady(f.session.id)).toBe(false)
    expect(f.store.session('agent',f.session.id).workspace_id).toBe(f.session.workspace_id)
  })

  it('syncs a new conversation before model configuration and does not revoke old access when model setup fails',async()=>{
    const f=fixture();f.store.setRemoteConsent('agent',f.session.id,'node',true,'old')
    await expect(selectExecutionEnvironment(f.store,'agent',f.session.id,{...f.value,cloud_config:{provider_id:'model',model:'fixture'}},{...f.input,configure:async()=>{f.trace.push('model');throw new Error('Model unavailable')}})).rejects.toThrow('Model unavailable')
    expect(f.trace).toEqual(['validate:'+f.target,'sync','status','model'])
    expect(f.store.remoteConsent(f.session.id)?.enabled).toBe(1);expect(f.store.executionPreference(f.session.id)).toBe('device_loop')
  })
  it('disables the prior mode before selecting and granting the new workspace, retaining chat and memory',async()=>{
    const f=fixture();f.store.setRemoteConsent('agent',f.session.id,'node',true,'old')
    await f.select()
    expect(f.trace).toEqual(['validate:'+f.target,'sync','status','disable-device','grant-cloud'])
    expect(f.store.session('agent',f.session.id)).toMatchObject({workspace_id:f.target,execution_preference:'cloud_loop',execution_setup_required:false})
    expect(f.cloud.allow).toHaveBeenLastCalledWith('agent',f.session.id,true,true,true)
  })
  it('refuses running, cancelling, queued and unreviewed tasks before disabling or changing anything',async()=>{
    for(const task of [{state:'running'},{state:'cancelling'},{state:'queued'},{state:'interrupted',requires_review:true}]){
      const f=fixture();f.setView({available:true,cloud_supported:true,task:task as any})
      await expect(f.select()).rejects.toThrow('停止当前任务')
      expect(f.store.session('agent',f.session.id).workspace_id).toBe(f.session.workspace_id)
      expect(f.cloud.allow).not.toHaveBeenCalled();expect(f.store.executionPreference(f.session.id)).toBe('device_loop')
    }
  })
  it('leaves a failed change pending after a lost disable acknowledgement and never reenables the old environment',async()=>{
    const f=fixture();f.store.setCloudToolConsent('agent',f.session.id,'node',true,'old',false,'identity');f.fail('disable')
    await expect(selectExecutionEnvironment(f.store,'agent',f.session.id,{...f.value,mode:'device_loop'},f.input)).rejects.toThrow('lost acknowledgement')
    expect(f.trace).toEqual(['validate:'+f.target,'sync','status','disable-cloud'])
    expect(f.store.cloudToolConsent(f.session.id)?.enabled).toBe(0);expect(f.store.executionReady(f.session.id)).toBe(false)
    expect(f.store.session('agent',f.session.id).workspace_id).toBe(f.session.workspace_id);expect(f.device.allow).not.toHaveBeenCalled()
  })
  it('persists an incomplete setup across reopen and allows an explicit compatible-mode retry',async()=>{
    const f=fixture();f.fail('grant');await expect(f.select()).rejects.toThrow('lost acknowledgement')
    expect(f.store.executionReady(f.session.id)).toBe(false);f.store.close()
    const reopened=new PrivateStore(f.root);stores.push(reopened)
    expect(reopened.session('agent',f.session.id)).toMatchObject({workspace_id:f.target,execution_preference:'cloud_loop',execution_setup_required:true})
    await selectExecutionEnvironment(reopened,'agent',f.session.id,{...f.value,mode:'device_loop'},{...f.input,device:{allow:async()=>undefined}})
    expect(reopened.executionPreference(f.session.id)).toBe('device_loop');expect(reopened.executionReady(f.session.id)).toBe(true)
  })
  it('rejects invalid workspaces, unsupported modes and unavailable status without granting authority',async()=>{
    const f=fixture()
    await expect(selectExecutionEnvironment(f.store,'agent',f.session.id,{...f.value,workspace_id:'C:\\arbitrary'},f.input)).rejects.toThrow('不可用')
    f.setView({available:false,cloud_supported:true,task:null});await expect(f.select()).rejects.toThrow('无法确认')
    f.setView({available:true,cloud_supported:false,task:null});await expect(f.select()).rejects.toThrow('不支持')
    expect(f.cloud.allow).not.toHaveBeenCalled();expect(f.store.executionPreference(f.session.id)).toBe('device_loop')
  })
})
