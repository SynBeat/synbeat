import type {NativeChatScope,NativeRemoteFolders} from '@synbeat/types'
export type {NativeChatScope} from '@synbeat/types'
type Folder = {workspace_id:string;device_id:string}

// Only the desktop can offer a new consent. Other clients can still
// display an existing one and let the user switch back to request mode.
export function unattendedChoice(desktop:boolean,active:boolean,restoring:boolean,grant?:{read_only:boolean}){
  if(active)return 'active'
  if(!desktop)return 'hidden'
  if(!grant)return restoring?'restoring':'missing'
  return grant.read_only?'read-only':'available'
}

// The session list is already scoped to this agent. A generic return button
// does not expose titles or require a project on the managed, read-only side.
export function returnToNativeChat<T extends {id:string;native_connection_id?:string}>(sessions:T[],connection?:string|null,previous?:string){
  if(!connection)return
  const matches=(chat:T)=>chat.native_connection_id===connection
  return (previous&&sessions.find(chat=>chat.id===previous&&matches(chat)))||sessions.find(matches)
}

export function currentProjectFiles(remote:NativeRemoteFolders,agent:string,connection:string){
  const files=remote.currentFileProject
  if(!remote.currentFolderUnavailable||!files||files.agent_id!==agent||files.device_id!==remote.nodeId||
    !files.workspace_id.startsWith('native-project:'+connection+':'))return
  if(remote.items.some(row=>row.id===files.id&&row.agent_id===agent&&row.device_id===remote.nodeId&&
    row.workspace_id===files.workspace_id&&row.online&&row.usable!==false))return files
}

function matchesFolder(row:NativeChatScope,connection:string,folder:Folder){
  return row.connectionId===connection&&row.nodeId===folder.device_id&&row.workspaceRef===folder.workspace_id
}

// The phone roster excludes revoked grants. An old desktop may not send the
// explicit flag, but the Hub still identifies chats with native submissions.
export function restoreRemoteFolder(remote:NativeRemoteFolders,session:string,connection:string,saved:string|null,bound:boolean){
  const last=remote.history.find(row=>row.sessionId===session)
  if(remote.currentFolderUnavailable||(!last&&bound))return
  const grant=remote.items.find(row=>row.device_id===remote.nodeId&&row.online&&row.usable!==false&&
    (last?matchesFolder(last,connection,row):row.id===saved))
  return grant?{grant,mode:last?.historyMode}:undefined
}

// Blank chats can use either runtime. Once a chat has content, preserve its
// owner across engine changes. All built-in harnesses share the managed owner.
export function otherChatRuntime(currentConnection:string|null|undefined,originalConnection:string|undefined,hasManagedMessages:boolean){
  if(originalConnection)return originalConnection!==currentConnection?'native':undefined
  return currentConnection&&hasManagedMessages?'managed':undefined
}

// Managed chats predate (or never used) the CLI's project binding. A new, unsent
// chat can have a local folder preference before it has a task or transcript.
export function nativeChatGroups<T extends {id:string;native_connection_id?:string;has_managed_history?:boolean;title?:string|null}>(sessions:T[],history:NativeChatScope[],connection:string,
  folder:(Folder&{id:string})|undefined,rememberedGrant:(id:string)=>string|null){
  const rows=new Map(history.map(row=>[row.sessionId,row]))
  const native:T[]=[],managed:T[]=[]
  for(const chat of sessions){
    const row=rows.get(chat.id)
    if(row){
      if(folder&&matchesFolder(row,connection,folder)){
        // A hand-written SynBeat title wins. A fork is a different CLI conversation.
        const original=row.historyMode==='resume'&&row.sourceTitle&&(!chat.title||chat.title===row.submissionTitle)
        native.push(original?{...chat,title:row.sourceTitle}:chat)
      }
      continue
    }
    // A task recorded on another device has no local folder entry.
    if(chat.native_connection_id)continue
    const saved=rememberedGrant(chat.id)
    if(!saved){
      if(chat.has_managed_history||chat.title)managed.push(chat)
    }else if(saved===folder?.id)native.push(chat)
  }
  return {native,managed}
}

// History is scoped to this desktop profile and agent, newest submission first.
// An explicitly created blank chat remains a way to start fresh in a known folder.
export function nativeFolderTarget(current:string,connection:string,folder:Folder,selected:Folder|undefined,
  history:NativeChatScope[],sessions:{id:string}[],hasMessages:boolean){
  const match=(row:NativeChatScope)=>matchesFolder(row,connection,folder)
  const previous=history.find(row=>row.sessionId===current)
  if(previous&&match(previous))return current
  if(!previous&&!hasMessages&&(!selected||selected.device_id===folder.device_id&&selected.workspace_id===folder.workspace_id))return current
  const available=new Set(sessions.map(s=>s.id))
  const existing=history.find(row=>available.has(row.sessionId)&&match(row))
  if(existing)return existing.sessionId
  return previous||hasMessages?null:current
}
