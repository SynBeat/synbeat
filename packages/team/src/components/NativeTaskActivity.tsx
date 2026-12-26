import { localText } from '../language'
import { serviceError } from '../serviceErrors'
import { useEffect, useRef, useState } from 'react'
import { NATIVE_STREAM, type NativeRuntimeTaskState, type NativeRuntimeTaskView } from '@synbeat/types'
import { api, ApiError, remoteChat, followNativeChat, type Agent } from '../api'
import { Button } from './ui/button'


const labels: Record<NativeRuntimeTaskState, string> = { get queued() { return localText("Queued", "等待执行") }, get running() { return localText("Running", "正在执行") }, get cancelling() { return localText("Stopping", "正在停止") }, get completed() { return localText("Completed", "已完成") }, get failed() { return localText("Run failed", "执行失败") }, get cancelled() { return localText("Stopped", "已停止") }, get unknown() { return localText("Review result", "结果待核对") } }
const ongoing = (task: NativeRuntimeTaskView) => ['queued', 'running', 'cancelling'].includes(task.task.state)
function interruptionReason(error:string|null) {
  if(error?.startsWith('native-tool/'))return serviceError(error)
  switch(error) {
    case 'Native Claude Code execution failed; no automatic replay.':return serviceError('native-tool/claude-code/turn')
    case 'Native runtime startup failed; no automatic replay.':return serviceError('native-tool/codex/start')
    case 'Native execution failed; no automatic replay.':return serviceError('native-tool/codex/turn')
    case 'Native binding validation failed; no automatic replay.':return localText('The local connection or folder could not be verified.','未能核实本机连接或目录授权。')
    case 'Native preflight failed: access':return localText('The task did not start. Check the tool connection and folder access, then send again.','任务未启动。请确认工具连接和目录授权后重新发送。')
    case 'Native preflight failed: timeout':return localText('The local check timed out before the task started. Send again when the device is ready.','本机检查超时，任务未启动。请等设备就绪后重新发送。')
    case 'Native preflight failed: workspace':return localText('The task did not start. Check the selected folder and its permissions.','任务未启动。请检查已选目录及其权限。')
    case 'Native preflight failed: account':return localText('The local account changed. Switch back or start a new chat. The task did not start.','本机账号已变化，任务未启动。请切回原账号或新建聊天。')
    case 'Native preflight failed: conversation':return localText('The account, permissions or runtime settings differ from this chat. Restore the original settings or start a new chat. The task did not start.','账号、权限或运行配置与此会话不一致，任务未启动。请恢复原设置或新建聊天。')
    case 'Native preflight failed: runtime':return localText('The task did not start because the tool or its settings changed. Check the tool and send again.','工具或其配置已变化，任务未启动。请检查工具后重新发送。')
    case 'Native preflight failed: instructions':return localText('Agent instructions changed before the task started. Check the agent and send again.','智能体指令已变化，任务未启动。请核对智能体后重新发送。')
    case 'Native preflight failed: sandbox':return localText('Codex did not confirm the folder and sandbox permissions. Check the Codex settings on the execution computer. The task did not start.','Codex 未能确认目录和沙箱权限，任务未启动。请检查执行电脑上的 Codex 设置。')
    case 'Codex session in use':return localText('Codex still had this chat open. This message was not sent.','Codex 当时仍打开着此会话，这条消息没有发出。')
    case 'Claude session in use':return localText('This chat is open in Claude Code. Close it there before sending again.','此会话仍在 Claude Code 中打开，请关闭原会话后重新发送。')
    case 'Claude session activity unknown':return localText('Could not check whether this Claude Code chat is in use. Check your CLI version and try again.','暂时无法确认 Claude Code 会话是否仍在使用，请检查工具版本后重试。')
    case 'Native worker quarantined':return localText('A previous tool process could not be stopped. This agent or folder is locked. Confirm the process has exited, then restart SynBeat.','上一个工具进程未能确认停止，该智能体或目录暂时锁定。请确认进程已退出，再重启 SynBeat。')
    case 'Native review required: lease-expired':return localText('The device did not renew the task in time.','设备未能及时续期，任务已中断。')
    case 'Native review required: check-timeout':return localText('The connection or folder check timed out.','连接或目录授权检查超时。')
    case 'Native review required: check-failed':return localText('Could not verify the connection, account or folder.','无法继续确认连接、账号或目录授权。')
    case 'Native review required: session-closed':return localText('The device session closed.','设备会话已关闭。')
    case 'Native review required: runtime-failed':return localText('The CLI did not complete the reply.','本机工具未能完成回复。')
    case 'Native review required: tool-error':return localText('A tool reported an error.','工具执行时报告了错误。')
    case 'Native review required: cancelled':return localText('The task stopped.','任务已中断。')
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
export function useNativeActivity(agentId: string, sessionId: string, remote?:Agent, reconcile?:()=>Promise<boolean>) {
  const reconcileRef=useRef(reconcile)
  reconcileRef.current=reconcile
  const [reconnecting,setReconnecting]=useState(false)
  const scope=JSON.stringify([agentId,sessionId,remote?.nativeRuntimeConnectionId,remote?.nativeRuntimeRevision])
  const [remoteError,setRemoteError]=useState('')
  const [retrying,setRetrying]=useState(false)
  const read=(signal:AbortSignal,params:{before?:string;follow?:string;cursor?:string;ifNoneMatch?:string})=>remote
    ? remoteChat<Awaited<ReturnType<typeof api.nativeActivityPage>> & {more?:boolean;tag?:string}|{unchanged:true}>(remote,sessionId,{
        kind:'view',ifNoneMatch:params.ifNoneMatch,before:params.before,follow:params.follow,cursor:params.cursor===undefined?undefined:Number(params.cursor)},signal)
    : api.nativeActivityPage(agentId,sessionId,signal,params)
  const [snapshot,setSnapshot]=useState<{scope:string;items:NativeRuntimeTaskView[];more:boolean}>()
  const [permission,setPermission]=useState<{scope:string;mode:'request'|'full'|'auto'}>()
  const items=snapshot?.scope===scope?snapshot.items:[]
  const wake=useRef<(snapshot?:boolean,view?:NativeRuntimeTaskView) => void>(()=>{})
  const [waiting,setWaiting]=useState(false)
  const [reviewId,setReviewId]=useState('')
  const [failedId,setFailedId]=useState('')
  const [error, setError] = useState(''), [fresh, setFresh] = useState(false), [busy, setBusy] = useState(false)
  const lifetime = useRef<AbortController | null>(null), revision = useRef(0)
  const [older,setOlder]=useState<{scope:string;rows:NativeRuntimeTaskView[];more:boolean}>()
  const [paging,setPaging]=useState(false)
  const history=older?.scope===scope?older.rows:[]
  const more=older?.scope===scope?older.more:snapshot?.scope===scope&&snapshot.more
  async function loadOlder(){
    const signal=lifetime.current?.signal
    const before=(history[0]??items[0])?.task.id
    if(!signal||signal.aborted||!before||paging)return
    setPaging(true)
    try{
      const page=await read(signal,{before})
      if(signal.aborted||'unchanged' in page||page.delta)return
      setOlder({scope,rows:[...page.items,...history],more:page.items.length===20||('more' in page&&page.more===true)})
    }catch{if(!signal.aborted){setFailedId(items[0]?.task.id??'');setError(localText('Cannot load older messages.','无法加载较早的消息。'))}}
    finally{if(!signal.aborted)setPaging(false)}
  }
  useEffect(() => {
    setReconnecting(false);setRemoteError('');setRetrying(false);setError('');setFresh(false);setBusy(false);setReviewId('');setWaiting(false);setOlder(undefined);setPaging(false)
    if(!agentId||!sessionId)return
    const controller = new AbortController()
    lifetime.current = controller
    const bridge=window.synbeatDesktop
    let timer: ReturnType<typeof setTimeout> | undefined
    let tag:string|undefined
    let current:NativeRuntimeTaskView[]=[],cursor=0,reading=false,again=false,hasOlder=false
    let stream:AbortController|undefined
    let readingRequest:AbortController|undefined
    let reconnectTimer:ReturnType<typeof setTimeout>|undefined
    const recovered=()=>{
      clearTimeout(reconnectTimer)
      reconnectTimer=undefined;failures=0
      setReconnecting(false);setRemoteError('');setFresh(true)
    }
    let retryStreamAt=0,forceSnapshot=false,failures=0,streamFailures=0,expired=false,known=''
    // A lost transport does not say whether the Hub, the relay or the computer is out of
    // reach. What its owner needs to know is that the computer cannot be read right now.
    const unreachable=localText('Could not reach the connected computer.','暂时无法联系已连接的电脑。')
    // A stream that fails before it answered is tried again after a short, growing pause.
    // Pages are read meanwhile, so nothing is missed.
    const streamPause=()=>Math.min(30_000,1000*2**Math.min(streamFailures-1,5))
    const applyDelta=(delta:import('@synbeat/types').NativeTaskDelta)=>{
      const running=current.find(ongoing)
      if(!running||delta.id!==running.task.id)throw Error()
      const prior=running.content
      const content={...delta.status,tools:delta.tools??prior.tools,
        outputText:delta.append?prior.outputText+delta.output:delta.output,
        reasoningSummary:delta.append?prior.reasoningSummary+delta.reasoning:delta.reasoning}
      const updated={...running,task:{...running.task,state:delta.state},content,approvals:delta.approvals,controllable:delta.controllable}
      current=current.map(item=>item===running?updated:item)
      cursor=delta.cursor
    }
    const poll = async () => {
      clearTimeout(timer)
      if(reading){again=true;return}
      reading=true
      const version=revision.current
      const running=current.find(ongoing)
      let idle:ReturnType<typeof setTimeout>|undefined
      let deadline:ReturnType<typeof setTimeout>|undefined
      let rejected=false
      try{
        const snapshot=forceSnapshot
        forceSnapshot=false
        const live=!snapshot&&remote&&running&&!document.hidden&&Date.now()>=retryStreamAt
        readingRequest=new AbortController()
        stream=live?readingRequest:undefined
        // The desktop sends an update at least every 8s. A stream silent for three of
        // those is replaced by a page and a new stream. The Hub ends a stream that the
        // computer no longer feeds well before the subscription's full lifetime.
        const watchStream=()=>{
          clearTimeout(idle);expired=false
          idle=setTimeout(()=>{expired=true;stream?.abort()},24_000)
        }
        // Some Android WebViews have AbortController but no AbortSignal.any
        // or .timeout. A single controller handles retry, unmount and both timers.
        if(stream){
          watchStream()
          deadline=setTimeout(()=>stream?.abort(),NATIVE_STREAM.clientMs)
        }
        const value=live&&stream?await followNativeChat(remote,sessionId,running.task.id,cursor,
          stream.signal,delta=>{
            if(controller.signal.aborted||version!==revision.current)return
            watchStream()
            applyDelta(delta)
            setSnapshot({scope,items:current,more:hasOlder})
            recovered()
          }):await read(readingRequest.signal,
          snapshot?{}:running?{follow:running.task.id,cursor:String(cursor)}:tag?{ifNoneMatch:tag}:{})
        if(controller.signal.aborted||version!==revision.current)return
        // A stream that answered is healthy. Only one that fails before that pauses the next.
        if(live)streamFailures=0
        if(!value)throw Error('Missing native task status')
        if('unchanged' in value){recovered();return}
        tag='tag' in value&&typeof value.tag==='string'?value.tag:undefined
        if(value.delta)applyDelta(value.delta)
        else{
          if(value.permissionMode)setPermission({scope,mode:value.permissionMode})
          const snapshotMore=hasOlder
          hasOlder=value.items.length===20||('more' in value&&value.more===true)
          if(current.length&&hasOlder&&value.items.length){
            // A longer last reply can move the page boundary. Preserve turns
            // already visible above it, including on the first page change.
            const first=current.findIndex(row=>row.task.id===value.items[0].task.id)
            if(first>0){
              const dropped=current.slice(0,first)
              const priorMore=current.length===20||snapshotMore
              setOlder(old=>old?.scope===scope?{...old,rows:[...old.rows,...dropped]}:{scope,rows:dropped,more:priorMore})
            }
          }
          current=value.items
          cursor=0
        }
        setSnapshot({scope,items:current,more:hasOlder})
        recovered()
      }catch(e){
        if(!controller.signal.aborted&&version===revision.current){
          // Recover from an interrupted stream with an authoritative, uncached
          // page. A completed task no longer has an in-memory delta to follow.
          forceSnapshot=true
          setFresh(false)
          // The Hub's own answers say what is wrong. A gateway or relay that gave
          // up, and a transport that failed, read the same to the owner.
          // Resending a rejected snapshot unchanged cannot make it smaller.
          rejected=!stream&&e instanceof ApiError&&e.status===413
          const hard=remote&&e instanceof ApiError&&[401,403,404,409,410].includes(e.status)
          known=e instanceof ApiError
            ?e.status>0&&![502,503,504].includes(e.status)?e.message:unreachable
            :localText('Could not read the chat. Retry or update the app.','读取会话失败，请重试或更新应用。')
          if(stream){
            // A stream that ends proves little by itself: a quiet turn, a replaced
            // socket, a lost frame. A page is read at once. The stream follows after
            // a pause, which a stream that was only silent does not have to earn.
            if(!expired)streamFailures++
            retryStreamAt=Date.now()+(expired?2000:streamPause())
          }else failures++
          // Nothing is said while a page may still answer. After that, say what is known.
          if(!reconnectTimer)reconnectTimer=setTimeout(()=>{
            if(controller.signal.aborted)return
            setReconnecting(true)
            if(remote)setRemoteError(known)
          },current.some(ongoing)&&!hard?4000:0)
          else if(remote&&!hard)setRemoteError(shown=>shown?known:shown)
          if(hard){
            if([404,409,410].includes(e.status))void reconcileRef.current?.()
            current=[];cursor=0;tag=undefined;setSnapshot(undefined);setOlder(undefined);setPermission(undefined)
          }
        }
      }finally{
        clearTimeout(idle)
        clearTimeout(deadline)
        readingRequest=undefined
        reading=false
        if(!controller.signal.aborted){
          if(version===revision.current)setRetrying(false)
          if(again){again=false;void poll()}
          else if(version===revision.current&&!rejected){
            const active=current.find(ongoing)
            // Between two stream attempts a page is read at this pace. It used to be
            // four times as often, for a fixed fifteen seconds, after every hiccup.
            const delay=remote?(document.hidden?30000:failures?Math.min(5000,250*2**Math.min(5,failures-1)):active?retryStreamAt>Date.now()?2000:40:8000):active?(bridge?.onNativeActivity?3000:500):30000
            timer=setTimeout(()=>void poll(),delay)
          }
        }
      }
    }
    wake.current=(snapshot=false,view)=>{
      revision.current++
      if(remote&&view?.task?.agentId===agentId&&view.task.sessionId===sessionId&&view.task.connectionId===remote.nativeRuntimeConnectionId){
        // Resume directly from the acknowledgement. Discard any frame from
        // the previous subscription, whose approval and cursor may now be stale.
        const found=current.findIndex(row=>row.task.id===view.task.id)
        const previous=current[found]
        if(previous?ongoing(previous)&&!(previous.task.state!=='queued'&&view.task.state==='queued'):!current.some(ongoing)){
          current=found<0?[...current,view]:current.map((row,index)=>index===found?view:row)
          tag=undefined;cursor=0
          setSnapshot({scope,items:current,more:hasOlder})
          recovered()
        }
      }
      if(snapshot){forceSnapshot=true;tag=undefined;cursor=0;failures=0}
      readingRequest?.abort()
      void poll()
    }
    const unsubscribe=bridge?.onNativeActivity?.((agent,session)=>{
      if(agent===agentId&&session===sessionId&&!controller.signal.aborted)void poll()
    })
    void poll()
    const resume=()=>{if(!document.hidden)wake.current(true)}
    if(remote){
      document.addEventListener('visibilitychange',resume)
      window.addEventListener('synbeat:resume',resume)
      window.addEventListener('online',resume)
    }
    return () => { controller.abort();readingRequest?.abort();clearTimeout(reconnectTimer); unsubscribe?.();clearTimeout(timer);wake.current=()=>{};document.removeEventListener('visibilitychange',resume);window.removeEventListener('synbeat:resume',resume);window.removeEventListener('online',resume) }
  }, [scope])
  const act = async (id:string, operation: () => Promise<unknown>) => {
    const controller = lifetime.current
    if (!controller || controller.signal.aborted || busy || !fresh) return
    revision.current++; setFailedId(id); setBusy(true); setError(''); setFresh(false)
    let view:NativeRuntimeTaskView|undefined
    try {
      const reply=await operation() as {view?:NativeRuntimeTaskView}|undefined
      if(reply?.view?.task?.id===id)view=reply.view
    }
    catch (e) { if (!controller.signal.aborted) setError(e instanceof ApiError ? e.message : localText("Could not confirm the action. Check the refreshed task status.", "操作未能确认，请查看刷新后的任务状态。")) }
    finally {
      if (!controller.signal.aborted) {setBusy(false);wake.current(false,view)}
    }
  }
  async function closeReviewed(id:string){
    const signal=lifetime.current!.signal
    const until=Date.now()+50000
    try{
      for(;;){
        signal.throwIfAborted()
        const result=remote?await remoteChat<{ok:true}|{waitingForLease:true}>(remote,sessionId,
          {kind:'review',taskId:id,processStopped:true,filesChecked:true},signal):await api.reviewLocalNativeTask(agentId,sessionId,id)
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
  const retry=()=>{
    // Do not wait for session reconciliation or an old stream before retrieving
    // the latest reply. Deletion, if confirmed, disposes this entire scope.
    setRetrying(true)
    wake.current(true)
    void reconcileRef.current?.()
  }
  const readDetail=remote?(ref:import('@synbeat/types').NativeToolDetailRef,signal:AbortSignal)=>
    remoteChat<import('@synbeat/types').NativeToolDetail>(remote,sessionId,{kind:'toolDetail',taskId:ref.taskId,index:ref.index,revision:ref.revision},signal):undefined
  return {readDetail,retry,retrying,items:visible,remoteError,more,paging,loadOlder,refresh:(view?:NativeRuntimeTaskView)=>wake.current(false,view),active,disabled,
    remoteReady:!!remote&&fresh&&snapshot?.scope===scope,
    awaitingRemotePage:!!remote&&!!agentId&&!!sessionId&&snapshot?.scope!==scope,
    permissionMode:permission?.scope===scope?permission.mode:undefined,
    permissionSaved:(mode:'request'|'full'|'auto')=>{setPermission({scope,mode});wake.current()},
    stop:()=>active&&act(active.task.id,()=>remote?remoteChat(remote,sessionId,{kind:'cancel',taskId:active.task.id},lifetime.current?.signal):api.cancelLocalNativeTask(agentId,sessionId,active.task.id)),
    approval:active&&pending?{
      id:'native:'+active.task.id+':'+pending.id,tool:pending.toolName,summary:pending.summary,input:operationDetails(pending.toolInput),busy:disabled,
      decide:(decision:'approved'|'rejected')=>act(active.task.id,async()=>{
        const reply=remote?await remoteChat(remote,sessionId,{kind:'decision',taskId:active.task.id,approvalId:pending.id,digest:pending.actionDigest,decision},lifetime.current?.signal)
          :await api.decideLocalNativeTask(agentId,sessionId,active.task.id,pending.id,pending.actionDigest,decision)
        setSnapshot(previous=>previous?.scope===scope?{...previous,items:previous.items.map(row=>
          row.task.id===active.task.id?{...row,approvals:row.approvals.filter(a=>a.id!==pending.id)}:row)}:previous)
        return reply
      })
    }:review?{
      id:'review:'+review.task.id,tool:'',input:'',busy:busy||!fresh,
      summary:waiting?localText('Waiting for the old authorization to expire. Closure will continue automatically.','正在等待旧授权到期，随后会自动继续关闭。'):busy?localText('Confirming closure…','正在确认关闭…'):error&&failedId===review.task.id?error:localText('Have you verified that the process stopped and checked possible file changes? Closing allows new messages without marking this task successful.','是否已确认本机进程停止，并核对可能的文件改动？关闭后可继续发送消息，原任务不会标记为成功。'),
      decide:(decision:'approved'|'rejected')=>{
        if(decision==='rejected'){setReviewId('');setError('');return}
        return act(review.task.id,()=>closeReviewed(review.task.id))
      }
    }:null,controls:(id:string)=>{
  const view=visible.find(item=>item.task.id===id)
  const showReadOnly = view?.content.codexReadOnly && visible.at(-1)?.task.id === id
  if (!view || (view.task.state==='completed'&&!view.content.truncated&&!view.content.error&&!showReadOnly)) return null
  return <section aria-label={localText("Local CLI task", "本机 CLI 任务")} className="space-y-2 text-xs">
    {showReadOnly && <p role="status" className="text-muted-foreground">{localText('Codex is in read-only mode. To edit files, set up the Windows sandbox under Connectors → Codex on the execution computer.','本次 Codex 只能读取文件。如需修改，请在执行电脑的「连接器 → Codex」中设置 Windows 沙箱。')}</p>}
    {reconnecting && !remoteError && ongoing(view) && <p role="status" className="text-xs text-muted-foreground">{localText("Reconnecting to the local task. Controls will return once its status is confirmed.", "正在重新连接本机任务，状态确认前暂不可操作。")}</p>}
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
