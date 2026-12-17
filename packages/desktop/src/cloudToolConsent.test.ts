import { hubSessionFixture } from './hubSessionFixture.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import type { RemoteToolCall, RemoteToolRun } from '@synbeat/types'
import { PrivateStore } from './privateStore.js'
import { privateAgentProfile } from './privateAgents.js'
import { CloudToolConsent } from './cloudToolConsent.js'

const roots=vi.hoisted(()=>new Set<string>())
vi.mock('@synbeat/local-workspace',async original=>{
  const actual=await original<typeof import('@synbeat/local-workspace')>()
  const allowed=(path:string)=>[...roots].some(root=>{const p=relative(root,path);return !p||!isAbsolute(p)&&p!=='..'&&!p.startsWith('..\\')&&!p.startsWith('../')})
  return {...actual,ensurePrivateDirectory:(path:string)=>{if(allowed(path))mkdirSync(path,{recursive:true});else actual.ensurePrivateDirectory(path)},assertPrivateStorage:(path:string)=>{if(!allowed(path))actual.assertPrivateStorage(path)}}
})
const owners:CloudToolConsent[]=[],stores:PrivateStore[]=[]
afterEach(async()=>{for(const owner of owners.splice(0))await owner.close();for(const store of stores.splice(0))store.close();for(const root of roots)rmSync(root,{recursive:true,force:true,maxRetries:3});roots.clear()})
function fixture(){
  const root=mkdtempSync(join(tmpdir(),'ax-cloud-consent-'));roots.add(root)
  const store=new PrivateStore(join(root,'profile'));stores.push(store)
  store.saveProfile({...privateAgentProfile({name:'Fixture'},'alice'),id:'agent'});store.markSharedAgent('agent')
  const session=hubSessionFixture(store,'agent');store.conversationSynced(session.id)
  const workspace=join(root,'workspace');mkdirSync(workspace)
  let commandEffects=0
  const factory=vi.fn(async(request:any)=>({execute:async(_op:any,signal:AbortSignal)=>{
    if(_op.operation==='command'){
      const allowed=await request.approve({toolName:'bash',toolInput:{command:'fixture-effect',execution_scope:'computer'},summary:'Fixture approval',severity:'high'},signal)
      signal.throwIfAborted();if(!allowed)throw new Error('Fixture refused.');commandEffects++
    }
    return {output:'fixture result'}
  },release:async()=>undefined,close:async()=>undefined}))
  const owner=new CloudToolConsent(store,{organizationId:'org',userId:'alice',factory,workspace:()=>workspace,busyAgents:()=>[]});owners.push(owner)
  let send=async(_suffix:string,_body:unknown)=>({ok:true})
  owner.peer.connected({version:2,nodeId:'node',epoch:'epoch',token:'fixture',publicKey:'fixture',leaseMs:45000},(suffix,body)=>send(suffix,body))
  function run(id='run',readOnly=false):RemoteToolRun{return {version:1,scope:{organizationId:'org',userId:'alice',agentId:'agent',sessionId:session.id,runId:id,nodeId:'node',nodeEpoch:'epoch',consentId:store.cloudToolConsent(session.id)?.consent_id||'hub-only',workspaceRef:session.workspace_id},deadlineAt:Date.now()+60000,readOnly}}
  const deliver=async(r:RemoteToolRun,operation:RemoteToolCall['operation']={operation:'read',path:'fixture'})=>owner.peer.accept([{run:r,leaseUntil:Date.now()+15000,stopped:false,call:{version:1,id:r.scope.runId,scope:r.scope,deadlineAt:r.deadlineAt,operation}}])
  return {store,owner,session,workspace,root,run,deliver,factory,effects:()=>commandEffects,setSend:(value:typeof send)=>{send=value}}
}
describe('durable local cloud-tool consent',()=>{
  it('uses SQL consent versions and stores the server identity only after confirmation',async()=>{
    const f=fixture(),workspace=f.store.workspaceChoices('agent').items[0],id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    let receipt:any,fail=false
    const send=vi.fn(async(_suffix:string,body:any)=>{
      expect(body.id).toBeUndefined();expect(body.version).toBe(receipt?.version??0)
      if(receipt)expect(body.grant_id).toBe(receipt.grant_id)
      if(fail)throw new Error('conflict')
      receipt={...body,id,node_id:'node',node_epoch:'epoch',usable:true,version:body.version+1,grant_id:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'}
      return receipt
    })
    const read=vi.fn(async()=>({items:receipt?[receipt]:[],next_cursor:null}))
    f.owner.peer.connected({version:2,nodeId:'node',epoch:'epoch',token:'fixture',publicKey:'fixture',leaseMs:45000,control:{managedTasks:false,nativeTasks:true,workspaceConsentVersion:2}},send,read)
    expect(await f.owner.grantWorkspace('agent',workspace.id,true,false)).toEqual({id})
    expect(f.store.workspaceGrant('agent',id)?.read_only).toBe(1)
    fail=true
    await expect(f.owner.grantWorkspace('agent',workspace.id,false,false)).rejects.toThrow('conflict')
    expect(send).toHaveBeenCalledTimes(2);expect(f.store.workspaceGrant('agent',id)?.read_only).toBe(1)
    fail=false
    await f.owner.grantWorkspace('agent',workspace.id,false,false)
    expect(f.store.workspaceGrant('agent',id)?.read_only).toBe(0)
    await expect(f.owner.peer.bind({})).rejects.toThrow('尚未提供')
  })
  it('reads later SQL grant pages without replaying a rejected write',async()=>{
    const f=fixture(),workspace=f.store.workspaceChoices('agent').items[0],send=vi.fn().mockRejectedValue(new Error('stale version'))
    const read=vi.fn().mockResolvedValueOnce({items:[],next_cursor:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'})
      .mockResolvedValueOnce({items:[{node_id:'node',workspace_ref:workspace.id,version:7,grant_id:'grant-token'}],next_cursor:null})
    f.owner.peer.connected({version:2,nodeId:'node',epoch:'epoch',token:'fixture',publicKey:'fixture',leaseMs:45000,control:{managedTasks:false,nativeTasks:true,workspaceConsentVersion:2}},send,read)
    await expect(f.owner.grantWorkspace('agent',workspace.id,true,false)).rejects.toThrow('stale version')
    expect(read).toHaveBeenLastCalledWith('agent','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')
    expect(send).toHaveBeenCalledExactlyOnceWith('/agent-workspaces',expect.objectContaining({version:7,grant_id:'grant-token'}))
  })
  it('defaults project memory off and rejects a Hub-only project-memory grant before launching a worker',async()=>{
    const f=fixture();await f.owner.allow('agent',f.session.id,true,false)
    expect(f.owner.status('agent',f.session.id).project_memory).toBe(false)
    await f.deliver({...f.run(),projectMemory:true},{operation:'read',path:'AGENTS.md',purpose:'project_memory'})
    expect(f.factory).not.toHaveBeenCalled()
  })
  it('requires an acknowledged local project grant, permits read-only reads, and clears it on reauthorization',async()=>{
    const f=fixture();f.setSend(async(_suffix,body)=>({ok:true,binding:{projectMemory:(body as any).project_memory}}))
    await f.owner.allow('agent',f.session.id,true,true,true)
    const prior=f.run('project',true)
    expect(f.owner.status('agent',f.session.id).project_memory).toBe(true)
    expect(f.store.projectMemoryConsent(f.session.id,prior.scope.consentId)).toBe(true)
    await f.deliver({...prior,projectMemory:true},{operation:'read',path:'AGENTS.md',purpose:'project_memory'})
    await vi.waitFor(()=>expect(f.factory).toHaveBeenCalledTimes(1))
    await f.owner.allow('agent',f.session.id,true,true)
    expect(f.owner.status('agent',f.session.id).project_memory).toBe(false)
    expect(f.store.projectMemoryConsent(f.session.id,prior.scope.consentId)).toBe(false)
  })
  it('keeps local project access disabled if the Hub did not recognize the new option',async()=>{
    const f=fixture()
    await expect(f.owner.allow('agent',f.session.id,true,false,true)).rejects.toThrow('尚未确认')
    expect(f.owner.status('agent',f.session.id).enabled).toBe(false)
    expect(f.owner.status('agent',f.session.id).project_memory).toBe(false)
  })
  it('never turns Hub binding into local consent and refuses work without a device-owner grant',async()=>{
    const f=fixture();await f.deliver(f.run());expect(f.factory).not.toHaveBeenCalled();expect(f.owner.status('agent',f.session.id).enabled).toBe(false)
  })
  it('enables only after Hub acknowledgement and fences changed directory identity',async()=>{
    const f=fixture();await f.owner.allow('agent',f.session.id,true,false)
    renameSync(f.workspace,f.workspace+'-old');mkdirSync(f.workspace)
    await f.deliver(f.run());expect(f.factory).not.toHaveBeenCalled()
    // Revocation still works after the directory disappeared or changed.
    rmSync(f.workspace,{recursive:true});await f.owner.allow('agent',f.session.id,false,false)
    expect(f.store.cloudToolConsent(f.session.id)?.enabled).toBe(0)
  })
  it('leaves local authority disabled when Hub acknowledgement is lost',async()=>{
    const f=fixture();f.setSend(async()=>{throw new Error('Synthetic lost ack')})
    await expect(f.owner.allow('agent',f.session.id,true,false)).rejects.toThrow('lost ack')
    expect(f.store.cloudToolConsent(f.session.id)?.enabled).toBe(0)
  })
  it('keeps read-only consent narrower than the cloud descriptor',async()=>{
    const f=fixture();await f.owner.allow('agent',f.session.id,true,true)
    await f.deliver(f.run('widened',false));expect(f.factory).not.toHaveBeenCalled()
    await f.deliver(f.run('readonly',true),{operation:'write',path:'file',content:'bad'});expect(f.factory).not.toHaveBeenCalled()
  })
  it('requires the exact local approval digest and stops pending approval on revocation',async()=>{
    const f=fixture();await f.owner.allow('agent',f.session.id,true,false)
    await f.deliver(f.run(),{operation:'command',scope:'computer',command:'fixture-effect',timeoutMs:1000})
    await vi.waitFor(()=>expect(f.owner.status('agent',f.session.id).approvals).toHaveLength(1))
    const request=f.owner.status('agent',f.session.id).approvals[0]
    expect(()=>f.owner.decide('agent',f.session.id,request.id,'approved','wrong')).toThrow('变化')
    expect(f.effects()).toBe(0)
    await f.owner.allow('agent',f.session.id,false,false)
    expect(f.owner.status('agent',f.session.id).approvals).toHaveLength(0);expect(f.effects()).toBe(0)
  })
  it('allows one explicitly approved computer action and rejects competing full-loop consent',async()=>{
    const f=fixture();await f.owner.allow('agent',f.session.id,true,false)
    expect(()=>f.store.setRemoteConsent('agent',f.session.id,'node',true,'other')).toThrow('关闭云端')
    await f.deliver(f.run(),{operation:'command',scope:'computer',command:'fixture-effect',timeoutMs:1000})
    await vi.waitFor(()=>expect(f.owner.status('agent',f.session.id).approvals).toHaveLength(1))
    const a=f.owner.status('agent',f.session.id).approvals[0]
    f.owner.decide('agent',f.session.id,a.id,'approved',a.actionDigest)
    await vi.waitFor(()=>expect(f.effects()).toBe(1))
  })
})
