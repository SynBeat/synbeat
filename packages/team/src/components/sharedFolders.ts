import {useEffect,useState} from 'react'
import type {AgentDeviceWorkspaceGrant as Grant} from '@synbeat/types'
import {waitForService} from './deviceReady'
import {api} from '../api'
import {appendDeviceRoster} from '../deviceRoster'
import {localText} from '../language'
import {createRequestSignal} from '../requestSignal'
import type { SharedFolderLists } from './nativeProjectLists'

export async function ownerRoster(signal:AbortSignal){
  let roster=await api.executionDevices(signal)
  while(roster.next_cursor&&!signal.aborted)roster=appendDeviceRoster(roster,await api.executionDevices(signal,roster.next_cursor))
  signal.throwIfAborted()
  return roster
}

export async function ownerFolders(signal:AbortSignal){
  return (await ownerRoster(signal)).grants
}

export function folderComputers(roster:Awaited<ReturnType<typeof ownerRoster>>|undefined,localId?:string){
  const computers=new Map<string,{id:string;name:string;online:boolean;platform:string;here:boolean}>()
  for(const pc of roster?.computers??[]){
    if(pc.revoked&&!roster?.grants.some(g=>g.device_id===pc.id))continue
    computers.set(pc.id,{id:pc.id,name:pc.name,online:pc.online,here:pc.id===localId,
      platform:pc.platform==='win32'?'Windows':pc.platform==='darwin'?'macOS':'Linux'})
  }
  // A retained grant can outlive the device's active registration.
  for(const g of roster?.grants??[]){
    if(!computers.has(g.device_id))computers.set(g.device_id,{id:g.device_id,name:g.device_name,online:g.online,here:g.device_id===localId,platform:''})
  }
  if(localId&&!computers.has(localId))computers.set(localId,{id:localId,name:localText('This computer','本机'),online:true,here:true,platform:''})
  return [...computers.values()].sort((a,b)=>Number(b.here)-Number(a.here)||Number(b.online)-Number(a.online)||a.name.localeCompare(b.name))
}

// Shared choices are display data only. Never dispatch using a different agent's grant.
export function folderChoices(rows:Grant[],agent:string,device:string,localIds:Set<string>){
  const folders=new Map<string,Grant>()
  for(const g of rows){
    if(g.device_id!==device||!g.workspace_id.startsWith('local-space:')||!localIds.has(g.workspace_id)||!g.online||g.usable===false)continue
    const old=folders.get(g.workspace_id)
    if(!old||g.agent_id===agent||old.agent_id!==agent&&g.read_only)folders.set(g.workspace_id,g)
  }
  return [...folders.values()].filter(g=>g.agent_id!==agent)
}

export function pendingFolders(device:Awaited<ReturnType<typeof api.localFolders>>):Grant[]{
  if(!device.node_id)return []
  return device.items.filter(i=>i.pending).map(i=>({
    ...i,device_id:device.node_id!,device_name:localText('This computer','这台电脑'),agent_id:'',id:'pending:'+i.workspace_id,online:i.available!==false,usable:i.available!==false,native_dsh:false
  }))
}

export async function connectedWorkspaces(agent:string,signal:AbortSignal,native=false){
  const read=async()=>{
    const device=await api.localAgentWorkspaces(agent,signal)
    // A linked CLI can be ready even when managed cloud tools are disabled.
    return native&&device.native_node_id?{...device,node_id:device.native_node_id,connected:true}:device
  }
  const device=await read()
  if(device.connected)return device
  const ready=await waitForService('folders',signal)
  return ready||native?read():device
}

export function folderStatus(rows:Grant[],localNode?:string){
  if(rows.some(g=>g.usable===false))return localNode===rows[0].device_id?'reauthorize':'offline'
  return rows.every(g=>g.online)?'authorized':'offline'
}

async function available(agent:string,signal:AbortSignal){
  let device=await api.localFolders(signal)
  if(!device.node_id&&await waitForService('folders',signal))device=await api.localFolders(signal)
  if(!device.node_id)return []
  const rows=await ownerFolders(signal)
  return folderChoices([...rows,...pendingFolders(device)],agent,device.node_id,new Set(device.items.map(i=>i.workspace_id)))
    .map(g=>({...g,location:device.items.find(i=>i.workspace_id===g.workspace_id)?.location}))
}
export function useSharedFolders(agent?:string,cache?:SharedFolderLists,scope=agent,refresh=0){
  const [result,setResult]=useState<{scope:string;items:(Grant&{location?:string})[]}>()
  useEffect(()=>{
    if(!window.synbeatDesktop||!agent||!scope)return
    if(!refresh&&cache?.peek(scope)?.fresh)return
    const controller=new AbortController()
    const load=cache?cache.load(scope,signal=>available(agent,signal)):available(agent,controller.signal)
    void load.then(items=>{if(!controller.signal.aborted)setResult({scope,items})})
      .catch(()=>{if(!controller.signal.aborted)setResult(undefined)})
    return ()=>controller.abort()
  },[agent,cache,scope,refresh])
  if(!agent||!scope)return []
  return cache?.peek(scope)?.list??(result?.scope===scope?result.items:[])
}

export async function selectFolder(agent:string,source:Grant){
  if(source.agent_id===agent)return source
  const deadline=createRequestSignal(15000)
  try { return await authorizeFolder(agent,source,deadline.signal!) }
  finally { deadline.dispose() }
}

async function authorizeFolder(agent:string,source:Grant,signal:AbortSignal){
  const fresh=(await available(agent,signal)).find(g=>g.id===source.id&&g.device_id===source.device_id&&g.workspace_id===source.workspace_id&&g.version===source.version&&g.read_only===source.read_only&&g.file_access===source.file_access&&g.project_memory===source.project_memory)
  const changed=()=>new Error(localText('Folder permissions changed. Reopen the picker.','目录权限已变化，请重新打开选择器。'))
  if(!fresh)throw changed()
  // Only a newly authorized folder has explicit settings for first use.
  const pending=fresh.agent_id===''
  const result=await api.authorizeAgentWorkspace(agent,{workspace_id:fresh.workspace_id,read_only:fresh.read_only,project_memory:pending&&fresh.project_memory,file_access:pending&&fresh.file_access})
  if(!('id' in result))throw changed()
  let after:string|undefined
  do{
    const page=await api.agentDeviceWorkspaces(agent,signal,after)
    const grant=page.items.find(g=>g.id===result.id&&g.agent_id===agent&&g.device_id===fresh.device_id&&g.workspace_id===fresh.workspace_id&&g.usable!==false&&g.online&&g.read_only===fresh.read_only)
    if(grant)return grant
    if(!page.next_cursor||page.next_cursor===after)break
    after=page.next_cursor
  }while(!signal.aborted)
  throw changed()
}
