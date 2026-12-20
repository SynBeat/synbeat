import { localText } from '../language'
import { useEffect, useRef, useState } from 'react'
import type { NativeRuntimeTaskState, NativeRuntimeTaskView } from '@synbeat/types'
import { api, ApiError } from '../api'
import { Button } from './ui/button'


const labels: Record<NativeRuntimeTaskState, string> = { get queued() { return localText("Queued", "等待执行") }, get running() { return localText("Running", "正在执行") }, get cancelling() { return localText("Stopping", "正在停止") }, get completed() { return localText("Completed", "已完成") }, get failed() { return localText("Run failed", "执行失败") }, get cancelled() { return localText("Stopped", "已停止") }, get unknown() { return localText("Review result", "结果待核对") } }
const ongoing = (task: NativeRuntimeTaskView) => ['queued', 'running', 'cancelling'].includes(task.task.state)
function interruptionReason(error:string|null) {
  switch(error) {
    case 'Native binding validation failed; no automatic replay.':return localText('The local connection or folder could not be verified.','未能核实本机连接或目录授权。')
    case 'Native preflight failed: access':return localText('The task did not start. Check the tool connection and folder access, then send again.','任务未启动。请确认工具连接和目录授权后重新发送。')
    case 'Native preflight failed: timeout':return localText('The local check timed out before the task started. Send again when the device is ready.','本机检查超时，任务未启动。请等设备就绪后重新发送。')
    case 'Native preflight failed: workspace':return localText('The task did not start. Check the selected folder and its permissions.','任务未启动。请检查已选目录及其权限。')
    case 'Native preflight failed: account':return localText('The task did not start because the local account changed. Check the account and reconnect the tool.','本机账号已变化，任务未启动。请核对账号并重新连接工具。')
    case 'Native preflight failed: runtime':return localText('The task did not start because the tool or its settings changed. Check the tool and send again.','工具或其配置已变化，任务未启动。请检查工具后重新发送。')
    case 'Native preflight failed: instructions':return localText('Agent instructions changed before the task started. Check the agent and send again.','智能体指令已变化，任务未启动。请核对智能体后重新发送。')
    case 'Claude session in use':return localText('This chat is open in Claude Code. Close it there before sending again.','此会话仍在 Claude Code 中打开，请关闭原会话后重新发送。')
    case 'Claude session activity unknown':return localText('Could not check whether this Claude Code chat is in use. Check your CLI version and try again.','暂时无法确认 Claude Code 会话是否仍在使用，请检查工具版本后重试。')
    case 'Native worker quarantined':return localText('A previous tool process could not be stopped. This agent or folder is locked. Confirm the process has exited, then restart SynBeat.','上一个工具进程未能确认停止，该智能体或目录暂时锁定。请确认进程已退出，再重启 SynBeat。')
    case 'Native review required: lease-expired':return localText('The device did not renew the task in time.','设备未能及时续期，任务已中断。')
    case 'Native review required: check-timeout':return localText('The connection or folder check timed out.','连接或目录授权检查超时。')
    case 'Native review required: check-failed':return localText('Could not verify the connection, account or folder.','无法继续确认连接、账号或目录授权。')
    case 'Native review required: session-closed':return localText('The device session closed.','设备会话已关闭。')
    case 'Native review required: runtime-failed':return localText('The CLI did not complete the reply.','本机工具未能完成回复。')
    case 'Native review required: tool-error':return localText('A tool reported an error.','工具执行时报告了错误。')
    case 'Native review required: cancelled':return localText('The task was interrupted before all changes could be confirmed.','任务中断时仍有改动未能确认。')
    default:return ''
  }
}
const operationDetails = (input: Record<string, unknown>) => {
  const details = { ...input }
  for (const key of ['threadId', 'turnId', 'itemId', 'availableDecisions']) delete details[key]
  if (details.item && typeof details.item === 'object' && !Array.isArray(details.item)) {
    details.item = { ...details.item }; delete (details.item as Record<string, unknown>).id
  }
  return JSON.stringify(details, null, 2)
}

function ReviewButton({deadline,disabled,onReview}:{deadline?:number;disabled:boolean;onReview:()=>void}){
  const [now,tick]=useState(Date.now)
  const seconds=Math.max(0,Math.ceil(((deadline??0)-now)/1000))
  useEffect(()=>{
    if(!deadline||deadline<=Date.now()){tick(Date.now());return}
    const timer=setInterval(()=>{const n=Date.now();tick(n);if(n>=deadline)clearInterval(timer)},500)
    return ()=>clearInterval(timer)
  },[deadline])
  return <Button type="button" size="sm" variant="secondary" disabled={disabled||seconds>0} onClick={onReview}>
    {seconds>0?localText('Waiting for authorization to expire · '+seconds+'s','等待旧授权到期 · '+seconds+' 秒'):localText('Checked, close task','已核对，关闭本次任务')}
  </Button>
}

/** Track the whole signed-in desktop, independently of the open conversation. */
export function useNativeWorking(account:string){
  const [working,setWorking]=useState<Set<string>>(()=>new Set())
  useEffect(()=>{
    setWorking(new Set())
    const bridge=window.synbeatDesktop
    if(!bridge||!account)return
    const controller=new AbortController()
    let version=0
    const sync=async()=>{
      const before=version
      try{
        const result=await api.nativeWorking(controller.signal)
        if(!controller.signal.aborted&&version===before&&Array.isArray(result.agents)){
          setWorking(old=>old.size===result.agents.length&&result.agents.every(id=>old.has(id))?old:new Set(result.agents))
        }
      }catch{/* Reconcile on the next desktop event or focus. */}
    }
    const unsubscribe=bridge.onNativeActivity?.((agent:string,_session:string,running?:boolean)=>{
      if(running===undefined||controller.signal.aborted)return
      version++
      setWorking(old=>{
        if(old.has(agent)===running)return old
        const next=new Set(old)
        if(running)next.add(agent)
        else next.delete(agent)
        return next
      })
    })
    void sync()
    window.addEventListener('focus',sync)
    const timer=setInterval(sync,15000)
    return ()=>{controller.abort();unsubscribe?.();window.removeEventListener('focus',sync);clearInterval(timer)}
  },[account])
  return working
}

/** Local presentation and controls. Never submits or replays a native task. */
export function useNativeActivity(agentId: string, sessionId: string) {
  const scope=JSON.stringify([agentId,sessionId])
  const [snapshot,setSnapshot]=useState<{scope:string;items:NativeRuntimeTaskView[]}>()
  const items=snapshot?.scope===scope?snapshot.items:[]
  const wake=useRef<() => void>(()=>{})
  const [waiting,setWaiting]=useState(false)
  const [reviewId,setReviewId]=useState('')
  const [failedId,setFailedId]=useState('')
  const [error, setError] = useState(''), [fresh, setFresh] = useState(false), [busy, setBusy] = useState(false)
  const lifetime = useRef<AbortController | null>(null), revision = useRef(0)
  const [older,setOlder]=useState<{scope:string;rows:NativeRuntimeTaskView[];more:boolean}>()
  const [paging,setPaging]=useState(false)
  const history=older?.scope===scope?older.rows:[]
  const more=older?.scope===scope?older.more:items.length===20
  async function loadOlder(){
    const signal=lifetime.current?.signal
    const before=(history[0]??items[0])?.task.id
    if(!signal||signal.aborted||!before||paging)return
    setPaging(true)
    try{
      const page=await api.nativeActivityPage(agentId,sessionId,signal,{before})
      if(signal.aborted||page.delta)return
      setOlder({scope,rows:[...page.items,...history],more:page.items.length===20})
    }catch{if(!signal.aborted){setFailedId(items[0]?.task.id??'');setError(localText('Cannot load older messages.','无法加载较早的消息。'))}}
    finally{if(!signal.aborted)setPaging(false)}
  }
  useEffect(() => {
    setError('');setFresh(false);setBusy(false);setReviewId('');setWaiting(false);setOlder(undefined);setPaging(false)
    if(!agentId||!sessionId)return
    const controller = new AbortController()
    lifetime.current = controller
    const bridge=window.synbeatDesktop
    let timer: ReturnType<typeof setTimeout> | undefined
    let current:NativeRuntimeTaskView[]=[],cursor=0,reading=false,again=false
    const poll = async () => {
      clearTimeout(timer)
      if(reading){again=true;return}
      reading=true
      const version=revision.current
      const running=current.find(ongoing)
      try{
        const value=await api.nativeActivityPage(agentId,sessionId,controller.signal,
          running?{follow:running.task.id,cursor:String(cursor)}:{})
        if(controller.signal.aborted||version!==revision.current)return
        const delta=value.delta
        if(delta){
          if(!running||delta.id!==running.task.id)throw Error()
          const prior=running.content
          const content={...delta.status,tools:delta.tools??prior.tools,
            outputText:delta.append?prior.outputText+delta.output:delta.output,
            reasoningSummary:delta.append?prior.reasoningSummary+delta.reasoning:delta.reasoning}
          const updated={...running,task:{...running.task,state:delta.state},content,approvals:delta.approvals,controllable:delta.controllable}
          current=current.map(item=>item===running?updated:item)
          cursor=delta.cursor
        }else{
          if(current.length&&value.items.length===20){
            const dropped=current.filter(old=>!value.items.some(row=>row.task.id===old.task.id))
            if(dropped.length)setOlder(old=>old?.scope===scope?{...old,rows:[...old.rows,...dropped]}:old)
          }
          current=value.items
          cursor=0
        }
        setSnapshot({scope,items:current})
        setFresh(true)
      }catch{
        if(!controller.signal.aborted&&version===revision.current)setFresh(false)
      }finally{
        reading=false
        if(!controller.signal.aborted){
          if(again){again=false;void poll()}
          else if(version===revision.current){
            const active=current.find(ongoing)
            const delay=active?(bridge?.onNativeActivity?3000:500):30000
            timer=setTimeout(()=>void poll(),delay)
          }
        }
      }
    }
    wake.current=()=>{revision.current++;void poll()}
    const unsubscribe=bridge?.onNativeActivity?.((agent,session)=>{
      if(agent===agentId&&session===sessionId&&!controller.signal.aborted)void poll()
    })
    void poll()
    return () => { controller.abort(); unsubscribe?.();clearTimeout(timer);wake.current=()=>{} }
  }, [agentId, sessionId])
  const act = async (id:string, operation: () => Promise<unknown>) => {
    const controller = lifetime.current
    if (!controller || controller.signal.aborted || busy || !fresh) return
    revision.current++; setFailedId(id); setBusy(true); setError(''); setFresh(false)
    try { await operation() }
    catch (e) { if (!controller.signal.aborted) setError(e instanceof ApiError ? e.message : localText("Could not confirm the action. Check the refreshed task status.", "操作未能确认，请查看刷新后的任务状态。")) }
    finally {
      if (!controller.signal.aborted) {setBusy(false);wake.current()}
    }
  }
  async function closeReviewed(id:string){
    const signal=lifetime.current!.signal
    const until=Date.now()+50000
    try{
      for(;;){
        signal.throwIfAborted()
        const result=await api.reviewLocalNativeTask(agentId,sessionId,id)
        signal.throwIfAborted()
        if('ok' in result&&result.ok){setReviewId('');return}
        // Only retry an explicit lease conflict, never an ambiguous write or task.
        if(!('waitingForLease' in result)||!result.waitingForLease||Date.now()>=until)throw Error()
        setWaiting(true)
        await new Promise(resolve=>setTimeout(resolve,3000))
      }
    }finally{if(!signal.aborted)setWaiting(false)}
  }
  const review=items.find(v=>v.task.id===reviewId&&v.task.requiresReview)
  const active=items.find(ongoing)
  const pending=active?.approvals[0]
  const disabled=busy||!fresh||!active?.controllable
  const visible=history.length?[...history.filter(row=>!items.some(i=>i.task.id===row.task.id)),...items]:items
  return {items:visible,more,paging,loadOlder,refresh:()=>wake.current(),active,disabled,
    stop:()=>active&&act(active.task.id,()=>api.cancelLocalNativeTask(agentId,sessionId,active.task.id)),
    approval:active&&pending?{
      id:'native:'+active.task.id+':'+pending.id,tool:pending.toolName,summary:pending.summary,input:operationDetails(pending.toolInput),busy:disabled,
      decide:(decision:'approved'|'rejected')=>act(active.task.id,()=>api.decideLocalNativeTask(agentId,sessionId,active.task.id,pending.id,pending.actionDigest,decision))
    }:review?{
      id:'review:'+review.task.id,tool:'',input:'',busy:busy||!fresh,
      summary:waiting?localText('Waiting for the old authorization to expire. Closure will continue automatically.','正在等待旧授权到期，随后会自动继续关闭。'):busy?localText('Confirming closure…','正在确认关闭…'):error&&failedId===review.task.id?error:localText('Have you verified that the process stopped and checked possible file changes? Closing allows new messages without marking this task successful.','是否已确认本机进程停止，并核对可能的文件改动？关闭后可继续发送消息，原任务不会标记为成功。'),
      decide:(decision:'approved'|'rejected')=>{
        if(decision==='rejected'){setReviewId('');setError('');return}
        return act(review.task.id,()=>closeReviewed(review.task.id))
      }
    }:null,controls:(id:string)=>{
  const view=visible.find(item=>item.task.id===id)
  if (!view || (view.task.state==='completed'&&!view.content.truncated&&!view.content.error)) return null
  return <section aria-label={localText("Local CLI task", "本机 CLI 任务")} className="space-y-2 text-xs">
    {!fresh && <p role="status" className="text-xs text-muted-foreground">{localText("Reconnecting to the local task. Controls will return once its status is confirmed.", "正在重新连接本机任务，状态确认前暂不可操作。")}</p>}
    {error && failedId===id && <p role="alert" className="text-xs text-destructive">{error}</p>}
    <div className="flex items-center gap-3">
        {view.task.state!=='completed'&&!ongoing(view)&&!view.task.reviewedAt&&<span>{labels[view.task.state]}</span>}
      </div>
      {view.content.error && !view.task.requiresReview && <p className="whitespace-pre-wrap break-words text-destructive">{interruptionReason(view.content.error)||view.content.error}</p>}
      {view.content.truncated && <p className="text-muted-foreground">{localText("Long output or tool logs have been truncated.", "较长的输出或工具记录已截断显示。")}</p>}
      {view.task.requiresReview && <div className="space-y-2"><p role="status" className="text-amber-700">{interruptionReason(view.content.error)} {localText("The full result is unknown. Check for file changes before continuing. The task will not rerun automatically.", "无法确认本次任务的完整结果；可能已有文件修改，请核对后再继续。任务不会自动重跑。")}</p>
        <ReviewButton deadline={view.content.reviewAfter} disabled={busy||!fresh} onReview={()=>{setError('');setReviewId(id)}}/></div>}
      {view.task.reviewedAt && <p className="text-muted-foreground">{localText("Reviewed and closed. The original result remains unconfirmed. The task was not rerun.", "已人工核对并关闭；原始结果仍未确认，任务未重跑。")}</p>}

  </section>
  }}
}
