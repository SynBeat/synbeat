import {expect,it} from 'vitest'
import {currentProjectFiles,nativeChatGroups,nativeFolderTarget,otherChatRuntime,restoreRemoteFolder,returnToNativeChat,unattendedChoice} from './nativeFolderTarget'
import type {NativeRemoteFolders} from '@synbeat/types'

const a={workspace_id:'a',device_id:'pc'},b={...a,workspace_id:'b'}

it('keeps unattended visible during desktop restore and requires a writable folder',()=>{
  expect(unattendedChoice(true,false,true)).toBe('restoring')
  expect(unattendedChoice(true,false,false)).toBe('missing')
  expect(unattendedChoice(true,false,false,{read_only:true})).toBe('read-only')
  expect(unattendedChoice(true,false,false,{read_only:false})).toBe('available')
})

it('shows an existing unattended session remotely without offering remote activation',()=>{
  expect(unattendedChoice(false,false,false,{read_only:false})).toBe('hidden')
  expect(unattendedChoice(false,false,true)).toBe('hidden')
  expect(unattendedChoice(false,true,true)).toBe('active')
  expect(unattendedChoice(true,true,true)).toBe('active')
})
const sessions=[{id:'first'},{id:'second'}]
const first={sessionId:'first',connectionId:'cli',nodeId:'pc',workspaceRef:'a'}
const second={...first,sessionId:'second',workspaceRef:'b'}

it('returns from managed history to the previous native chat or the newest matching one after reload',()=>{
  const chats=[{id:'old'},{id:'different',native_connection_id:'elsewhere'},{id:'latest',native_connection_id:'cli'},
    {id:'visited',native_connection_id:'cli'}]
  expect(returnToNativeChat(chats,'cli','visited')?.id).toBe('visited')
  for(const previous of [undefined,'deleted','different','old'])expect(returnToNativeChat(chats,'cli',previous)?.id).toBe('latest')
  expect(returnToNativeChat(chats,'unknown')).toBeUndefined()
  expect(returnToNativeChat(chats,undefined)).toBeUndefined()
})

it('accepts only an online, current file view and never uses it to restore an execution grant',()=>{
  const files={agent_id:'agent',device_id:'pc',workspace_name:'work',id:'grant',workspace_id:'native-project:cli:current'}
  const item={...files,device_name:'PC',online:true,usable:true,read_only:false,file_access:false,project_memory:false,native_dsh:false}
  const remote:NativeRemoteFolders={nodeId:'pc',items:[item],history:[],currentFolderUnavailable:true,currentFileProject:files}
  expect(currentProjectFiles(remote,'agent','cli')).toEqual(files)
  expect(restoreRemoteFolder(remote,'first','cli','grant',true)).toBeUndefined()
  expect(currentProjectFiles(remote,'other','cli')).toBeUndefined()
  expect(currentProjectFiles(remote,'agent','other')).toBeUndefined()
  for(const overrides of [{id:'replaced'},{device_id:'mac'},{online:false},{usable:false},{workspace_id:'unrelated'}])
    expect(currentProjectFiles({...remote,items:[{...item,...overrides}]},'agent','cli')).toBeUndefined()
})

it('never restores a remembered replacement grant over a filtered chat, including on older desktops',()=>{
  const replacement={...b,agent_id:'agent',id:'reissued',workspace_name:'same folder',device_name:'Desktop',
    online:true,usable:true,read_only:false,file_access:false,project_memory:false,native_dsh:false}
  const roster:NativeRemoteFolders={nodeId:'pc',history:[],items:[replacement]}
  expect(restoreRemoteFolder(roster,'first','cli','reissued',true)).toBeUndefined()
  expect(restoreRemoteFolder({...roster,currentFolderUnavailable:true},'first','cli','reissued',false)).toBeUndefined()
  expect(restoreRemoteFolder(roster,'blank','cli','reissued',false)?.grant).toEqual(replacement)
  expect(restoreRemoteFolder({...roster,history:[first]},'first','cli','reissued',true)).toBeUndefined()
  expect(restoreRemoteFolder({...roster,history:[second]},'second','cli',null,true)?.grant).toEqual(replacement)
  expect(nativeFolderTarget('first','cli',b,undefined,[],sessions,true)).toBeNull()
  expect(nativeFolderTarget('first','cli',b,undefined,[second],sessions,true)).toBe('second')
})

it('uses the CLI name for resumed chats on desktop and phone without overriding explicit names, forks or new chats',()=>{
  const chats=[{id:'before',title:null},{id:'after',title:'Hello'},{id:'custom',title:'My own name'},
    {id:'branch',title:'Branch prompt'},{id:'new',title:'New chat prompt'},{id:'other',title:'Hello'}]
  const rows=chats.map(chat=>({...first,sessionId:chat.id,workspaceRef:chat.id==='other'?'b':'a',
    sourceTitle:'Original CLI name',submissionTitle:chat.title==='My own name'?'Hello':chat.title||undefined,
    historyMode:chat.id==='branch'?'fork' as const:chat.id==='new'?undefined:'resume' as const}))
  const result=nativeChatGroups(chats,rows,'cli',{...a,id:'grant'},()=>null)
  expect(result.native.map(chat=>chat.title)).toEqual(['Original CLI name','Original CLI name','My own name','Branch prompt','New chat prompt'])
  expect(chats[1].title).toBe('Hello')
})
it('keeps the first selection and explicitly blank chats in place',()=>{
  expect(nativeFolderTarget('blank','cli',a,undefined,[first],sessions,false)).toBe('blank')
  expect(nativeFolderTarget('first','cli',a,a,[first],sessions,true)).toBe('first')
})
it('opens a clean chat for an unseen directory and restores the last matching chat on return',()=>{
  expect(nativeFolderTarget('first','cli',b,a,[first],sessions,true)).toBeNull()
  expect(nativeFolderTarget('second','cli',a,b,[second,first],sessions,true)).toBe('first')
  expect(nativeFolderTarget('second','cli',a,b,[first],sessions,false)).toBe('first')
})
it('ignores removed sessions, other computers and other CLI connections',()=>{
  for(const change of [{sessionId:'deleted'},{nodeId:'mac'},{connectionId:'claude'}])
    expect(nativeFolderTarget('second','cli',a,b,[second,{...first,...change}],sessions,true)).toBeNull()
})
it('keeps pre-CLI conversations readable even with no selection and isolates other directories and devices',()=>{
  const old={id:'managed',has_managed_history:true},draft={id:'draft'},original={id:'original'},fork={id:'fork'},other={id:'another',native_connection_id:'remote'}
  const chats=[old,{id:'empty'},draft,original,fork,other,...sessions,{id:'elsewhere'},{id:'different'}]
  const rows=[first,second,{...first,sessionId:'original',historyMode:'resume' as const},{...first,sessionId:'fork',historyMode:'fork' as const},
    {...first,sessionId:'elsewhere',nodeId:'mac'},{...first,sessionId:'different',connectionId:'another'}]
  const hint=(id:string)=>id==='draft'||id==='second'?'grant':null
  expect(nativeChatGroups(chats,rows,'cli',undefined,hint)).toEqual({native:[],managed:[old]})
  expect(nativeChatGroups(chats,rows,'cli',{...a,id:'grant'},hint)).toEqual({native:[draft,original,fork,sessions[0]],managed:[old]})
})
it('allows blank chats and built-in harness changes, but leaves other runtime histories read-only',()=>{
  expect(otherChatRuntime(undefined,undefined,true)).toBeUndefined()
  expect(otherChatRuntime('cli',undefined,false)).toBeUndefined()
  expect(otherChatRuntime('cli',undefined,true)).toBe('managed')
  expect(otherChatRuntime('cli','cli',false)).toBeUndefined()
  expect(otherChatRuntime('claude','cli',false)).toBe('native')
  expect(otherChatRuntime(null,'cli',false)).toBe('native')
  expect(nativeFolderTarget('first','cli',a,undefined,[],sessions,true)).toBeNull()
})
