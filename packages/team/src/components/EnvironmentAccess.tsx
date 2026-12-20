import { useEffect, useState } from 'react'
import { Plus, FolderOpen } from 'lucide-react'
import type { AgentDeviceWorkspaceGrant as Grant } from '@synbeat/types'
import {useDeviceReady,deviceMessage} from './deviceReady'
import { api } from '../api'
import { localText as t } from '../language'
import { ownerRoster, pendingFolders, folderStatus } from './sharedFolders'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog'
import { Button } from './ui/button'
import { InsetGroup } from './ui/detail-primitives'
import { NativeSelect } from './ui/native-select'

type Local = Awaited<ReturnType<typeof api.localFolders>>
type Draft = {id:string;path:string;read:boolean;memory:boolean;files:boolean}
export function useFolderRoster(){
  const [roster,setRoster]=useState<Awaited<ReturnType<typeof ownerRoster>>>()
  const [local,setLocal]=useState<Local>()
  const {stage,setStage,wait}=useDeviceReady('folders')
  const [localRevision,recheck]=useState(0)
  const [revision,refresh]=useState(0)
  const [error,setError]=useState('')
  const desktop=Boolean(window.synbeatDesktop)
  useEffect(()=>window.synbeatDesktop?.onExecutionStageChanged?.(()=>recheck(n=>n+1)),[])
  const [rosterNode,setRosterNode]=useState<string>()
  useEffect(()=>{
    const controller=new AbortController(),signal=controller.signal
    if(desktop&&!local&&stage!=='failed')return
    void ownerRoster(signal).then(items=>{
      if(!signal.aborted){setRoster(items);setRosterNode(local?.node_id)}
    }).catch(()=>{if(!signal.aborted)setError(t('Cannot load folders.','无法加载已授权目录。'))})
    return ()=>controller.abort()
  },[revision,desktop,local?.node_id,local?.local_node_id,Boolean(local),stage==='failed'])
  useEffect(()=>{
    if(!desktop)return
    const controller=new AbortController(),signal=controller.signal
    void (async()=>{
      const result=await api.localFolders(signal)
      if(signal.aborted)return
      setLocal(result)
      if(result.node_id){setStage('ready');return}
      if(!await wait(signal))return
      const ready=await api.localFolders(signal)
      if(!signal.aborted)setLocal(ready)
    })().catch(()=>{if(!signal.aborted)setStage('failed')})
    return ()=>controller.abort()
  },[revision,desktop,localRevision,wait,setStage])
  return {roster,local,stage,rosterNode,refresh,recheck,error,setError}
}

export function EnvironmentAccess({folders,deviceId}:{folders:ReturnType<typeof useFolderRoster>;deviceId?:string}){
  const {roster,local,stage,rosterNode,refresh,recheck,error,setError}=folders
  const [draft,edit]=useState<Draft>()
  const [busy,setBusy]=useState(false)
  const here=Boolean(deviceId&&deviceId===(local?.local_node_id??local?.node_id))
  const rows=roster?.grants.filter(g=>g.device_id===deviceId)
  const pending=here&&(!local?.node_id||rosterNode!==local.node_id)
  const canRetry=here&&!pending&&local?.restore_issue==='retry'&&rows?.some(g=>g.usable===false)
  async function retryRestore(){
    setBusy(true)
    try{await api.retryFolderRestore();setError('');refresh(n=>n+1)}
    catch{setError(t('Could not restore access. Try again later.','暂时无法恢复授权，请稍后重试。'))}
    finally{setBusy(false)}
  }
  const status=deviceId&&!here?'':deviceMessage(stage)||(pending?t('Checking folder access…','正在核对目录授权…'):'')
  const data=rows?{rows:here&&local?[...rows,...pendingFolders(local)]:rows}:undefined
  const groups=new Map<string,Grant[]>()
  for(const row of data?.rows??[]){
    const key=JSON.stringify([row.device_id,row.workspace_id])
    if(!groups.has(key))groups.set(key,[])
    groups.get(key)!.push(row)
  }
  const add=t('Authorize folder','新增授权路径')
  const change=t('Edit permissions','编辑权限')
  const location=(g:Grant)=>local?.node_id===g.device_id?local?.items.find(i=>i.workspace_id===g.workspace_id)?.location:undefined
  function open(rows:Grant[]=[],path=''){
    setError('')
    edit({id:rows[0]?.workspace_id??'',path,read:!rows.length||rows.some(r=>r.read_only),
      memory:!!rows.length&&rows.every(r=>r.project_memory),files:!!rows.length&&rows.every(r=>r.file_access)})
  }
  async function pick(){
    setBusy(true);setError('')
    try{
      const item=await api.pickLocalFolder()
      if('cancelled' in item)return
      const rows=groups.get(JSON.stringify([local?.node_id,item.workspace_id]))
      if(rows)open(rows,item.location)
      else edit(old=>old&&{...old,id:item.workspace_id,path:item.location})
    }catch{setError(t('Cannot use this folder. Choose another folder.','无法使用该目录，请重新选择。'))}
    finally{setBusy(false)}
  }
  async function apply(rows:Grant[],policy?:Draft){
    if(busy)return
    if(!policy&&!window.confirm(t('Revoke all access to this folder? Files will be kept.','撤销该目录的全部授权？不会删除文件。')+'\n'+(location(rows[0])||rows[0].device_name+' · '+rows[0].workspace_name)))return
    setBusy(true);setError('')
    try{
      const actual=rows.filter(r=>r.agent_id)
      if(!policy){
        for(const g of rows){
          if(!g.agent_id)await api.saveLocalFolder({workspace_id:g.workspace_id,remove:true})
          else await api.revokeAgentWorkspace(g.agent_id,g.id,{version:g.version,grant_id:g.grant_id})
        }
      }else{
        const settings={workspace_id:policy.id,read_only:policy.read,project_memory:policy.memory,file_access:policy.files}
        if(!actual.length)await api.saveLocalFolder(settings)
        for(const g of actual){
          const result=await api.authorizeAgentWorkspace(g.agent_id,settings)
          if(!('id' in result))throw Error()
        }
      }
    }catch{setError(t('Changes may be incomplete. Check the refreshed list and retry after active tasks finish.','权限变更未全部完成，请核对刷新后的列表，待运行中的任务结束后重试。'))}
    finally{edit(undefined);setBusy(false);refresh(n=>n+1)}
  }
  const existing=draft&&groups.get(JSON.stringify([local?.node_id,draft.id]))
  const alert=error&&<p className="text-sm text-destructive" role="alert">{error}</p>
  return <div className="space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-sm font-semibold">{t('Authorized folders','已授权目录')}</h2>
      {here&&<Button size="sm" disabled={busy||!rows||!local?.can_pick||!local.node_id} onClick={()=>open()}><Plus className="size-4"/>{add}</Button>}
    </div>
    {!draft&&alert}
    {canRetry&&<Button variant="outline" size="sm" disabled={busy} onClick={()=>void retryRestore()}>{t('Retry restoring access','重试恢复授权')}</Button>}
    {(error||status)&&<div role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      {status}
      <Button variant="ghost" size="sm" disabled={busy} onClick={()=>{
        if(error){setError('');refresh(n=>n+1)}
        else recheck(n=>n+1)
      }}>{t('Refresh','刷新')}</Button>
    </div>}
    <InsetGroup>
      {!groups.size&&<p className="p-4 text-sm text-muted-foreground">{!deviceId?t('No computer selected.','暂无可选电脑。'):!data?(error||t('Loading…','加载中…')):here?t('No folders authorized yet.','暂无已授权目录。'):t('Authorize folders on this computer using its desktop app.','请在该设备的桌面端新增授权路径。')}</p>}
      {[...groups].map(([key,rows])=>{
        const g=rows[0],path=location(g)
        const state=pending?'pending':folderStatus(rows,local?.node_id)
        const label=state==='pending'?(stage==='failed'||stage==='unavailable'?t('Temporarily unavailable','暂不可用'):t('Checking access','正在核对'))
          :state==='authorized'?t('Authorized','已授权')
          :state==='offline'?t('Offline','设备离线')
          :local?.restore_issue?t('Access temporarily unavailable','授权暂未恢复')
          :t('Reauthorization needed','需重新授权')
        const mixed=rows.some(r=>r.read_only!==g.read_only||r.project_memory!==g.project_memory||!!r.file_access!==!!g.file_access)
        return <div key={key} className="flex flex-wrap items-center gap-3 p-4 text-sm">
          <FolderOpen className="size-5 text-muted-foreground"/>
          <div className="min-w-36 flex-1 break-all">
            <div className="flex flex-wrap items-center gap-2 font-medium">
              {path||g.workspace_name}
              <span className="inline-flex items-center gap-1.5 text-xs font-normal text-muted-foreground">
                <span aria-hidden="true" className={'size-2 rounded-full '+(state==='authorized'?'bg-emerald-500':state==='offline'?'bg-muted-foreground/50':'bg-amber-500')}/>
                {label}
              </span>
            </div>
            <div className="text-xs text-muted-foreground">{[mixed?t('Mixed permissions','权限不一致'):g.read_only?t('Read only','只读'):t('Read and write','读写'),
              !mixed&&g.project_memory&&t('Project memory','项目记忆'),!mixed&&g.file_access&&t('Other devices','其他设备可访问'),
              g.workspace_id.startsWith('local-agent:')&&t('Private default','旧版专属目录')].filter(Boolean).join(' · ')}</div>
          </div>
          <div className="flex gap-1">
            {path&&<Button variant="outline" size="sm" disabled={busy||pending} onClick={()=>open(rows,path)}>{change}</Button>}
            <Button variant="ghost" size="sm" disabled={busy} onClick={()=>void apply(rows)}>{t('Revoke','撤销授权')}</Button>
          </div>
        </div>
      })}
    </InsetGroup>
    {draft&&<Dialog open onOpenChange={v=>{if(!v&&!busy){edit(undefined);setError('')}}}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-[480px]">
        <DialogHeader><DialogTitle>{existing?change:add}</DialogTitle>
          <DialogDescription>{t('All your agents on this computer can choose this folder. Changes apply to existing grants.','你的智能体均可在这台电脑选择此目录。修改权限会更新此目录已有的授权。')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4 text-sm">
          {draft.path&&<div className="break-all rounded-lg bg-secondary p-3">{draft.path}</div>}
          {!existing&&<Button variant="outline" disabled={busy} onClick={()=>void pick()}>{t('Choose folder','选择路径')}</Button>}
          <NativeSelect aria-label={t('Folder permissions','目录权限')} value={draft.read?'read':'write'} disabled={busy} onChange={e=>edit({...draft,read:e.target.value==='read'})}>
            <option value="read">{t('Read only','只读')}</option><option value="write">{t('Read and write','读写')}</option>
          </NativeSelect>
          <label className="flex items-center gap-2"><input type="checkbox" disabled={busy} checked={draft.memory} onChange={e=>edit({...draft,memory:e.target.checked})}/>{t('Enable project memory','启用项目记忆')}</label>
          {(local?.file_access_available||draft.files)&&<label className="flex items-center gap-2"><input type="checkbox" disabled={busy||!local?.file_access_available} checked={draft.files} onChange={e=>edit({...draft,files:e.target.checked})}/>{t('Allow my other devices to access this folder','允许我的其他设备访问此文件夹')}</label>}
          <p className="text-xs text-muted-foreground">{t('Extra permissions take effect on first use. Other agents get folder access only.','新目录首次使用时启用附加权限。其他智能体复用目录时仅继承读写范围。')}</p>
          {alert}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={()=>{edit(undefined);setError('')}}>{t('Cancel','取消')}</Button>
          <Button disabled={busy||!draft.id} onClick={()=>void apply(existing??[],draft)}>{t('Save','保存')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>}
  </div>
}
