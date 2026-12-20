import {expect,it} from 'vitest'
import {nativeChatGroups,nativeFolderTarget,otherChatRuntime} from './nativeFolderTarget'

const a={workspace_id:'a',device_id:'pc'},b={...a,workspace_id:'b'}
const sessions=[{id:'first'},{id:'second'}]
const first={sessionId:'first',connectionId:'cli',nodeId:'pc',workspaceRef:'a'}
const second={...first,sessionId:'second',workspaceRef:'b'}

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
