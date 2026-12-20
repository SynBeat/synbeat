import { beforeEach, expect, it, vi } from 'vitest'
import type { AgentDeviceWorkspaceGrant } from '@synbeat/types'
import { api } from '../api'
import { folderComputers, connectedWorkspaces, folderStatus, folderChoices, selectFolder, pendingFolders } from './sharedFolders'

vi.mock('../api',()=>({api:{
  localAgentWorkspaces:vi.fn(),localFolderStatus:vi.fn(),localFolders:vi.fn(),executionDevices:vi.fn(),
  authorizeAgentWorkspace:vi.fn(),agentDeviceWorkspaces:vi.fn(),
}}))

const folder:AgentDeviceWorkspaceGrant={
  id:'source',device_id:'pc',device_name:'PC',agent_id:'a',workspace_id:'local-space:project',
  workspace_name:'project',online:true,usable:true,read_only:false,project_memory:true,file_access:true,native_dsh:false,
}
beforeEach(()=>vi.resetAllMocks())

it('lists computers by identity, keeping this computer first and offline folders accessible',()=>{
  const pc={name:'Studio',last_seen_at:'',platform:'win32' as const,online:true}
  const list=folderComputers({cloud_available:true,computers:[{...pc,id:'other'},{...pc,id:'pc',online:false},{...pc,id:'gone',revoked:true}],
    grants:[folder,{...folder,device_id:'retained',device_name:'Laptop',online:false}],phones:[]},'pc')
  expect(list.map(c=>c.id)).toEqual(['pc','other','retained'])
  expect(list[0]).toMatchObject({here:true,platform:'Windows'})
  expect(list[1].here).toBe(false)
  expect(folderComputers(undefined,'new')[0]).toMatchObject({here:true,id:'new'})
})

it('distinguishes authorized folders from disconnected and stale grants',()=>{
  expect(folderStatus([folder],'pc')).toBe('authorized')
  expect(folderStatus([{...folder,online:false}],'pc')).toBe('offline')
  expect(folderStatus([folder,{...folder,usable:false}],'pc')).toBe('reauthorize')
})
it('can restore a native folder without treating a disabled cloud service as connected',async()=>{
  const local={connected:false,native_node_id:'pc',items:[]} as unknown as Awaited<ReturnType<typeof api.localAgentWorkspaces>>
  vi.mocked(api.localAgentWorkspaces).mockResolvedValue(local)
  vi.mocked(api.localFolderStatus).mockResolvedValue({stage:'unavailable',native:true})
  await expect(connectedWorkspaces('a',new AbortController().signal,true)).resolves.toMatchObject({connected:true,node_id:'pc'})
  expect(api.localFolderStatus).not.toHaveBeenCalled()
  await expect(connectedWorkspaces('a',new AbortController().signal)).resolves.toEqual(local)
})
it('reloads agent folders after the device finishes restoring',async()=>{
  const ready={connected:true,node_id:'pc'} as Awaited<ReturnType<typeof api.localAgentWorkspaces>>
  vi.mocked(api.localAgentWorkspaces).mockResolvedValueOnce({...ready,connected:false}).mockResolvedValueOnce(ready)
  vi.mocked(api.localFolderStatus).mockResolvedValueOnce({stage:'restoring'}).mockResolvedValueOnce({stage:'ready'})
  await expect(connectedWorkspaces('a',new AbortController().signal)).resolves.toEqual(ready)
})
it('keeps agent defaults private, skips unavailable grants and honors existing restrictions',()=>{
  const list=(rows:AgentDeviceWorkspaceGrant[])=>folderChoices(rows,'b','pc',new Set([folder.workspace_id,'local-agent:a']))
  expect(list([{...folder,workspace_id:'local-agent:a'},{...folder,online:false},{...folder,usable:false},
    {...folder,device_id:'other'},{...folder,workspace_id:'local-space:absent'}])).toEqual([])
  const restricted={...folder,agent_id:'c',read_only:true}
  expect(list([folder,restricted])).toEqual([restricted])
  expect(list([restricted,folder])).toEqual([restricted])
  expect(list([folder,{...restricted,agent_id:'b'}])).toEqual([])
})

it('selects a shared folder with its own grant and never copies remote access or project memory',async()=>{
  const own={...folder,id:'target',agent_id:'b',project_memory:false,file_access:false}
  vi.mocked(api.localFolders).mockResolvedValue({node_id:'pc',file_access_available:true,can_pick:true,items:[{...folder,file_access:true,pending:false,location:'dev'}]})
  vi.mocked(api.executionDevices).mockResolvedValue({computers:[],phones:[],cloud_available:true,grants:[folder]})
  vi.mocked(api.authorizeAgentWorkspace).mockResolvedValue({id:own.id})
  vi.mocked(api.agentDeviceWorkspaces).mockResolvedValue({items:[own]})
  expect(await selectFolder('b',folder)).toEqual(own)
  expect(api.authorizeAgentWorkspace).toHaveBeenCalledWith('b',{workspace_id:folder.workspace_id,read_only:false,project_memory:false,file_access:false})
  vi.mocked(api.executionDevices).mockResolvedValue({computers:[],phones:[],cloud_available:true,grants:[]})
  await expect(selectFolder('b',folder)).rejects.toThrow()
  expect(api.authorizeAgentWorkspace).toHaveBeenCalledTimes(1)
})

it('uses explicit settings on first use and refuses a stale pending selection',async()=>{
  const local={node_id:'pc',can_pick:true,file_access_available:true,items:[{...folder,file_access:true,pending:true,location:'dev'}]}
  expect(pendingFolders({...local,items:local.items.map(i=>({...i,available:false}))})[0].usable).toBe(false)
  const [source]=pendingFolders(local)
  vi.mocked(api.localFolders).mockResolvedValue(local)
  vi.mocked(api.executionDevices).mockResolvedValue({computers:[],phones:[],cloud_available:true,grants:[]})
  vi.mocked(api.authorizeAgentWorkspace).mockResolvedValue({id:folder.id})
  vi.mocked(api.agentDeviceWorkspaces).mockResolvedValue({items:[folder]})
  expect(await selectFolder('a',source)).toEqual(folder)
  expect(api.authorizeAgentWorkspace).toHaveBeenCalledWith('a',{workspace_id:folder.workspace_id,read_only:false,project_memory:true,file_access:true})
  local.items[0].pending=false
  await expect(selectFolder('b',source)).rejects.toThrow()
  expect(api.authorizeAgentWorkspace).toHaveBeenCalledTimes(1)
})
