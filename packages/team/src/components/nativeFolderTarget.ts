export type NativeChatScope = {sessionId:string;workspaceRef:string;nodeId:string;connectionId:string;historyMode?:'resume'|'fork'}
type Folder = {workspace_id:string;device_id:string}

function matchesFolder(row:NativeChatScope,connection:string,folder:Folder){
  return row.connectionId===connection&&row.nodeId===folder.device_id&&row.workspaceRef===folder.workspace_id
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
      if(folder&&matchesFolder(row,connection,folder))native.push(chat)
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
