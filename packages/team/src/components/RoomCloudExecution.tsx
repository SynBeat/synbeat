import { localText } from '../language'
import { useMessages } from '../messages.i18n'
import { retryCloudRoomJob } from '../roomTaskActions'
import {useEffect,useRef,useState,type ReactNode} from 'react'
import {ChevronRight} from 'lucide-react'
import {api,ApiError,type Room,type RoomCloudTask,type RoomCloudControl} from '../api'
import {isActiveRoomCloudTask as live,workbenchRoomTasks} from '../roomExecutionAuthority'
import { sameContent } from '../pollGuards'
import {Button} from './ui/button'

const labels:Record<string,string>={get queued() { return localText("Queued", "排队中") },get preparing() { return localText("Preparing", "准备中") },get running() { return localText("Running", "执行中") },get 'waiting-approval'() { return localText("Awaiting approval", "等待授权") },get cancelling() { return localText("Stopping", "停止中") },get completed() { return localText("Completed", "已完成") },get failed() { return localText("Run failed", "执行失败") },get cancelled() { return localText("Stopped", "已停止") },get interrupted() { return localText("Interrupted", "已中断") },get retrying() { return localText("Waiting to retry", "等待重试") }}
const message=(error:unknown)=>error instanceof Error?error.message:localText("Request incomplete. Try again.", "请求未完成，请重试。")

/** Keep chat results fresh even while the workbench is closed. */
export function useRoomCloudTasks(roomId:string|undefined,onMessagesChanged:()=>void) {
  const [tasks,setTasks]=useState<RoomCloudTask[]>([]),[available,setAvailable]=useState(false),[error,setError]=useState(''),[refresh,setRefresh]=useState(0)
  const [loadedRoom,setLoadedRoom]=useState<string>()
  const changed=useRef(onMessagesChanged);changed.current=onMessagesChanged
  const previous=useRef(new Map<string,string>())
  // The revision of the list last shown for a room. The Hub sends the list again only after it changed.
  const revision=useRef<{room?:string;value?:string}>({})
  useEffect(()=>{previous.current=new Map();revision.current={};setTasks([]);setAvailable(false);setError('')},[roomId])
  useEffect(()=>{
    if(!roomId)return
    const abort=new AbortController();let timer:ReturnType<typeof setTimeout>,active=false
    const poll=async()=>{
      try{
        const result=await api.roomCloudTasks(roomId,abort.signal,revision.current.room===roomId?revision.current.value:undefined)
        if(abort.signal.aborted)return
        if(result.revision)revision.current={room:roomId,value:result.revision}
        // An unchanged answer carries no items: the list and the cadence in use stay as they are.
        if(!result.unchanged){
          // A fast task may finish before the first poll, or while an action
          // restarts polling. Both cases must refresh the final chat message.
          if(result.items.some(t=>previous.current.get(t.id)!==t.state&&!live(t)&&t.published_room_message_id))changed.current()
          previous.current=new Map(result.items.map(t=>[t.id,t.state]));active=result.items.some(live)
          setLoadedRoom(roomId);setTasks(value=>sameContent(value,result.items)?value:result.items);setAvailable(result.available)
        }
        setError('')
      }catch(reason){if(!abort.signal.aborted){setAvailable(false);setError(message(reason))}}
      finally{if(!abort.signal.aborted)timer=setTimeout(()=>void poll(),active?1000:5000)}
    }
    void poll();return()=>{abort.abort();clearTimeout(timer)}
  },[roomId,refresh])
  return {tasks:loadedRoom===roomId?tasks:[],available:loadedRoom===roomId&&available,error,revision:refresh,refresh:()=>setRefresh(value=>value+1)}
}

/** SQL room dispatch is independent of private sessions and their presence. */
export function RoomCloudExecution({viewerKey,room,taskState,onMessagesChanged,renderAvatar,onJump}:{viewerKey:string;room:Room;taskState:ReturnType<typeof useRoomCloudTasks>;onMessagesChanged:()=>void;renderAvatar:(task:RoomCloudTask)=>ReactNode;onJump:(task:RoomCloudTask)=>void}) {
  const tr = useMessages()
  const [busy,setBusy]=useState(false),[error,setError]=useState('')
  const changed=useRef(onMessagesChanged);changed.current=onMessagesChanged
  const retries=useRef(new Map<string,string>())
  const mounted=useRef(true)
  const {tasks,available}=taskState
  const storageKey='room-dismissed-retries:'+viewerKey
  const [dismissed,setDismissed]=useState<string[]>(()=>{
    try {
      const ids:unknown=JSON.parse(localStorage.getItem(storageKey) || '[]')
      return Array.isArray(ids) ? ids.filter(id=>typeof id==='string').slice(-100) : []
    } catch { return [] }
  })
  const dismiss=(id:string)=>{
    const next=[...dismissed,id].slice(-100)
    setDismissed(next)
    try { localStorage.setItem(storageKey,JSON.stringify(next)) } catch { /* session only */ }
  }
  const restore=(id:string)=>{
    const next=dismissed.filter(item=>item!==id)
    setDismissed(next)
    try { localStorage.setItem(storageKey,JSON.stringify(next)) } catch { /* session only */ }
  }
  const {active,retryable,visible}=workbenchRoomTasks(tasks,dismissed)
  const [showHidden,setShowHidden]=useState(false)
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false}},[])
  const run=async(work:()=>Promise<unknown>)=>{
    if(busy)return;setBusy(true);setError('')
    try{await work();if(mounted.current){taskState.refresh();changed.current()}}
    catch(reason){if(mounted.current){
      setError(message(reason))
      // Reload for review, never replay a rejected write with a fresh version.
      if(reason instanceof ApiError&&[403,404,409].includes(reason.status))taskState.refresh()
    }}
    finally{if(mounted.current)setBusy(false)}
  }
  const control=(task:RoomCloudTask,body:RoomCloudControl)=>void run(()=>api.controlRoomCloudTask(room.id,task.id,body))
  const retry=(task:RoomCloudTask)=>void run(()=>retryCloudRoomJob(room.id,task.agent_id,task.id,retries.current))
  const writable=['owner','admin','manager','member'].includes(room.my_role||'')&&room.status==='active'
  const renderTask=(task:RoomCloudTask)=><article key={task.id} className="rounded-lg" data-testid="workbench-running-job">
        <div className="flex items-center gap-1"><button type="button" onClick={()=>onJump(task)} className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-secondary/60">
          {renderAvatar(task)}<span className="min-w-0 flex-1"><strong className="block truncate text-xs font-medium">{task.agent_name}</strong><span className="text-[10px] text-muted-foreground">{labels[task.snapshot.phase]??labels[task.state]??task.state}</span></span><ChevronRight className="size-3.5 shrink-0 text-muted-foreground"/>
        </button>{task.can_control&&live(task)&&<Button size="sm" variant="ghost" className="h-7 px-2 text-[11px]" disabled={busy||task.state==='cancelling'} onClick={()=>control(task,{type:'cancel'})}>{tr('workspaceStop')}</Button>}</div>
        <div className="space-y-2 px-2.5">
        {live(task)&&task.snapshot.model_requests?.retrying&&<p role="status" className="text-[11px] text-muted-foreground">{tr('workspaceAttempts')} {task.snapshot.model_requests.attempts} {tr('workspaceRetrying')}{task.snapshot.model_requests.last_error?`：${task.snapshot.model_requests.last_error}`:''}</p>}
        {task.can_retry&&writable&&<Button size="sm" variant="outline" disabled={busy||!available} onClick={()=>retry(task)}>{tr('uiRetry')}</Button>}
        {retryable.includes(task)&&<Button size="sm" variant="ghost" disabled={busy} onClick={()=>dismissed.includes(task.id)?restore(task.id):dismiss(task.id)}>{dismissed.includes(task.id)?tr('workspaceShowAgain'):tr('workspaceRemoveFromList')}</Button>}
        {task.error&&<p className={task.state==='cancelled'?'text-muted-foreground':'text-destructive'}>{task.state==='interrupted'&&task.error.startsWith('执行未完成（')?tr('workspaceTheRunWasInterruptedCheckGroupPermissions'):task.error}</p>}
        {writable&&task.snapshot.approvals.map(a=><div key={a.id} className="space-y-1 rounded bg-secondary p-2"><p>{a.summary||a.tool_name}</p><pre className="max-h-40 overflow-auto whitespace-pre-wrap">{a.tool_input}</pre>
          <Button size="sm" disabled={busy} onClick={()=>control(task,{type:'approval',id:a.id,action_digest:a.action_digest,decision:'approved'})}>{tr('workspaceAllow')}</Button> <Button size="sm" variant="outline" disabled={busy} onClick={()=>control(task,{type:'approval',id:a.id,action_digest:a.action_digest,decision:'rejected'})}>{tr('reject')}</Button></div>)}
        {task.requires_review&&task.can_control&&<div><p>{tr('workspaceToolsMayHaveModifiedFilesCheckThe')}</p><Button size="sm" variant="outline" disabled={busy} onClick={()=>control(task,{type:'review',version:task.version,attempt:task.attempt})}>{tr('workspaceCheckedAllowFutureTasks')}</Button></div>}
        </div></article>
  return <section className="space-y-3 text-xs" aria-label={tr('workspaceGroupAgentRuns')}>
    {(error||taskState.error)&&<p role="alert" className="px-4 pb-2 text-destructive">{error||taskState.error}<button className="ml-2 underline" onClick={()=>{setError('');taskState.refresh()}}>{tr('uiRefresh')}</button></p>}
      {active.map(renderTask)}
      {visible.length>0&&<h4 className="px-3 text-muted-foreground">{tr('workspaceRetryAvailable')}</h4>}
      {visible.map(renderTask)}
      {!active.length&&!visible.length&&<p className="p-3 text-xs text-muted-foreground">{tr('workspaceNoActiveSessions')}</p>}
      {retryable.length>visible.length&&<div>
        <Button size="sm" variant="ghost" aria-expanded={showHidden} onClick={()=>setShowHidden(!showHidden)}>{showHidden?tr('workspaceCollapse'):tr('workspaceView')}{tr('workspaceRemovedItems')}{retryable.length-visible.length}）</Button>
        {showHidden&&retryable.filter(task=>dismissed.includes(task.id)).map(renderTask)}
      </div>}
  </section>
}
