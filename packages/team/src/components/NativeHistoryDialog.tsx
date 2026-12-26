import {useEffect,useRef,useState} from 'react'
import {ArrowLeft, Check, ChevronRight, Copy, GitFork, MessageSquare, Search} from 'lucide-react'
import type {NativeHistoryEntry,NativeHistoryMessage,NativeHistoryResponse,NativeRuntimeSelection} from '@synbeat/types'
import {api, ApiError} from '../api'
import {codexWriterConflict,serviceError} from '../serviceErrors'
import {localText as t} from '../language'
import {Button} from './ui/button'
import {nativeChatGroups, type NativeChatScope} from './nativeFolderTarget'
import {Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription,DialogFooter} from './ui/dialog'

type Props={
  selection:NativeRuntimeSelection
  claude:boolean
  folder:string
  close:()=>void
  attach:(id:string,mode:'resume'|'fork',newChat:boolean,preview:NativeHistoryMessage[])=>Promise<void>
}

// Recheck only a busy chat, never submit the user's draft on release.
export function useCodexWriter(selection:NativeRuntimeSelection|undefined,running:boolean,latestTask?:string){
  const scope=selection?JSON.stringify(selection):''
  const [locked,setLocked]=useState<{scope:string;canFork:boolean}>()
  const [reconnectScope,setReconnectScope]=useState('')
  const [revision,refresh]=useState(0)
  const [checking,setChecking]=useState(false)
  useEffect(()=>{
    if(!selection||running){setLocked(undefined);setReconnectScope('');setChecking(false);return}
    const controller=new AbortController()
    const {signal}=controller
    let timer:ReturnType<typeof setTimeout>|undefined
    let pending=false
    let waiting=locked?.scope===scope
    const check=async()=>{
      if(pending||signal.aborted||document.hidden)return
      pending=true
      clearTimeout(timer)
      setChecking(true)
      try{
        const result=await api.codexWriter(selection,signal)
        if(signal.aborted)return
        setReconnectScope(result.needsReconnect?scope:'')
        if(result.writerLocked===true){waiting=true;setLocked({scope,canFork:result.canFork})}
        else if(result.writerLocked===false)setLocked(undefined)
        if(waiting&&result.writerLocked!==false)timer=setTimeout(check,window.synbeatDesktop?4000:6500)
      }catch{
        if(!signal.aborted&&waiting)timer=setTimeout(check,10000)
      }finally{pending=false;if(!signal.aborted)setChecking(false)}
    }
    void check()
    window.addEventListener('focus',check)
    document.addEventListener('visibilitychange',check)
    return ()=>{controller.abort();clearTimeout(timer);window.removeEventListener('focus',check);document.removeEventListener('visibilitychange',check)}
  },[scope,running,latestTask,revision])
  // A second client can acquire the writer between the last check and Send.
  // Show the same recoverable state instead of a persistent error banner.
  const recheck=()=>refresh(v=>v+1)
  const handleConflict=(reason:unknown)=>{
    if(!scope||!(reason instanceof ApiError)||reason.status!==409||reason.message!==serviceError(codexWriterConflict))return false
    setLocked({scope,canFork:false})
    recheck()
    return true
  }
  return {locked:!!scope&&locked?.scope===scope&&!running,needsReconnect:!!scope&&scope===reconnectScope&&!running,canFork:locked?.canFork,checking,recheck,handleConflict}
}

// Only keep the visible chat in memory. Reload through the desktop's scoped reader on return.
export function useNativeTranscript(selection:NativeRuntimeSelection|undefined,running=false){
  type View={key:string;messages:NativeHistoryMessage[];status:'ready'|'consent'|'reconnect'|'failed'|'loading';error?:string;pending?:boolean}
  const [view,setView]=useState<View>()
  const [request,requestRead]=useState(0)
  const keyFor=(s:NativeRuntimeSelection)=>JSON.stringify([s.agentId,s.sessionId,s.connectionId,s.bindingRevision,s.workspaceGrantId])
  const key=selection?keyFor(selection):''
  const initial=useRef<View|undefined>(undefined)
  const manual=useRef<{key:string;action:'show'|'reconnect'}|undefined>(undefined)
  const suspended=useRef(false)
  const loaded=useRef('')
  useEffect(()=>{
    if(!key||running)return
    // Only refresh when the user comes back. Keep the current transcript in
    // place while reading, and never interrupt a manual consent prompt.
    let timer:ReturnType<typeof setTimeout>|undefined
    const refresh=()=>{
      if(document.hidden||suspended.current)return
      clearTimeout(timer)
      timer=setTimeout(()=>{if(!suspended.current)requestRead(n=>n+1)},250)
    }
    window.addEventListener('focus',refresh)
    document.addEventListener('visibilitychange',refresh)
    return ()=>{clearTimeout(timer);window.removeEventListener('focus',refresh);document.removeEventListener('visibilitychange',refresh)}
  },[key,running])
  useEffect(()=>{
    if(!selection){loaded.current='';manual.current=undefined;setView(undefined);return}
    // A completed local turn already has rich task rows. Read CLI history on
    // entry, explicit retry or return from another app, never on each reply.
    const readKey=key+'#'+request
    if(running&&!manual.current||loaded.current===readKey)return
    loaded.current=''
    const controller=new AbortController()
    const seed=initial.current
    initial.current=undefined
    if(seed?.key===key){loaded.current=readKey;setView(seed);return}
    const action=window.synbeatDesktop&&manual.current?.key===key?manual.current.action:'current'
    manual.current=undefined
    suspended.current=true
    setView(previous=>previous?.key===key&&previous.status==='reconnect'?{...previous,pending:true,error:undefined}
      :previous?.key===key&&previous.status==='ready'?previous:{key,messages:[],status:'loading'})
    void api.nativeHistory(selection,action,undefined,controller.signal).then(result=>{
      if(!controller.signal.aborted)setView({key,messages:result.messages??[],status:result.needsReconnect?'reconnect':result.needsConsent||result.cancelled?'consent':'ready'})
    }).catch(reason=>{
      if(controller.signal.aborted)return
      // A failed background refresh should not blank the last verified view.
      // Always discard it on access, identity or folder changes.
      const temporary=reason instanceof ApiError&&[0,408,502,503,504].includes(reason.status)
      setView(previous=>({key,messages:temporary&&previous?.key===key?previous.messages:[],status:action==='reconnect'?'reconnect':'failed',
        error:historyError(reason,t('Could not load local history.','本机历史读取失败。'))}))
    })
      .finally(()=>{if(!controller.signal.aborted){loaded.current=readKey;suspended.current=false}})
    return ()=>{controller.abort();suspended.current=false}
  },[key,request,running])
  return {view:view?.key===key?view:undefined,
    attach:(s:NativeRuntimeSelection,messages:NativeHistoryMessage[])=>{
      initial.current={key:keyFor(s),messages,status:'ready'}
      setView(initial.current)
    },
    show:()=>{manual.current={key,action:view?.key===key&&view.status==='reconnect'?'reconnect':'show'};requestRead(n=>n+1)}}
}

type MenuProps<T>={cached?:NativeChatScope[];agent:string;connection:string;tool:string;folder?:{id:string;workspace_id:string;device_id:string;workspace_name:string}
  rememberedGrant:(id:string)=>string|null;sessions:T[];busy:boolean;restoring:boolean;browse?:()=>void;remote?:{session:string;revision:number;read:()=>Promise<import('@synbeat/types').NativeRemoteFolders>};render:(session:T,previous?:boolean)=>React.ReactNode}

// Never fall back to an unfiltered list while reading the local index.
export function NativeFolderHistory<T extends {id:string;native_connection_id?:string;has_managed_history?:boolean;title?:string|null}>({agent,connection,tool,folder,rememberedGrant,sessions,busy,restoring,browse,remote,render,cached}:MenuProps<T>){
  const [history,setHistory]=useState<NativeChatScope[]|undefined>(remote?cached:undefined)
  const [failed,setFailed]=useState(false)
  const [retry,refresh]=useState(0)
  useEffect(()=>{
    const controller=new AbortController()
    setFailed(false)
    const load=remote?remote.read().then(r=>r.history):api.nativeFolderHistory(agent,controller.signal).then(r=>r.items)
    void load.then(rows=>{
      if(!controller.signal.aborted)setHistory(rows)
    }).catch(()=>{if(!controller.signal.aborted)setFailed(true)})
    return ()=>controller.abort()
  },[agent,folder?.workspace_id,folder?.device_id,connection,remote?.session,remote?.revision,retry])
  const groups=history&&nativeChatGroups(sessions,history,connection,folder,rememberedGrant)
  return <div data-testid="native-folder-history" className="max-h-[65dvh] overflow-y-auto text-xs">
    {failed?<button className="p-2 text-primary" onClick={()=>refresh(v=>v+1)}>{t('Could not read chats. Retry','读取失败，重试')}</button>
      :!groups?<div className="p-2 text-muted-foreground">{t('Loading…','正在加载…')}</div>
      :<>
        {folder?<section data-testid="native-project-sessions">
          <div className="flex items-center gap-2 px-2 pb-1 pt-2 font-medium text-muted-foreground">
            <span className="shrink-0">{tool}{t(' chats',' 会话')}</span><span className="ml-auto truncate">{folder.workspace_name}</span>
          </div>
          <div className="max-h-[32dvh] overflow-y-auto">{groups.native.map(s=>render(s))}</div>
          {!browse&&!groups.native.length&&<p className="p-2 text-muted-foreground">{t('No SynBeat chats in this folder yet.','此目录下还没有 SynBeat 会话。')}</p>}
          {browse&&<button type="button" data-testid="open-native-history" disabled={busy||restoring} onClick={browse}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-primary hover:bg-secondary disabled:opacity-50">
            <MessageSquare className="size-4"/>{t('Browse more '+tool+' chats','查看更多 '+tool+' 会话')}<ChevronRight className="ml-auto size-3.5"/>
          </button>}
        </section>:!groups.managed.length&&<p className="px-2 py-2 leading-relaxed text-muted-foreground">{restoring?t('Restoring folder…','正在恢复目录…'):t('Choose a folder in Execution environment to see its chats.','在执行环境中选择目录后，即可查看该目录的会话。')}</p>}
        {groups.managed.length>0&&<section data-testid="synbeat-sessions" className={folder?'mt-1 border-t border-border':''}>
          <div className="px-2 pb-1 pt-2 font-medium text-muted-foreground">{t('SynBeat built-in chats','SynBeat 内置会话')}</div>
          {groups.managed.map(s=>render(s,true))}
        </section>}
      </>}
  </div>
}

function historyError(reason:unknown, fallback:string){
  if(reason instanceof ApiError){
    if(reason.status===408||reason.status===0)return t('Connection timed out. Check the chat list before trying again.','连接超时，请先查看会话列表，确认是否已接入。')
    if(reason.status===404)return t('The chat or local session could not be found. Refresh the list.','找不到对应的聊天或本机会话，请刷新列表。')
    if(reason.status===403&&reason.message==='Choose a conversation from this folder first.')return t('Choose a chat from the current folder again.','请从当前目录重新选择会话。')
    if(reason.status===403)return reason.message||fallback
    if([409,422,503].includes(reason.status))return reason.message
  }
  return fallback
}

/** Request a scoped ID only on an explicit handoff. Do not scan unrelated chats. */
export function NativeHandoff({selection,claude,busy,pendingFork}:{selection:NativeRuntimeSelection;claude:boolean;busy:boolean;pendingFork:boolean}){
  const [status,setStatus]=useState<'idle'|'copying'|'copied'|'failed'>('idle')
  const [manual,setManual]=useState('')
  const [recovery,setRecovery]=useState('')
  const [failure,setFailure]=useState('')
  const [legacy,setLegacy]=useState(false)
  const pending=useRef<AbortController|undefined>(undefined)
  useEffect(()=>{
    setStatus('idle');setManual('');setLegacy(false)
    return ()=>pending.current?.abort()
  },[busy])
  const copy=async()=>{
    if(busy||pendingFork||status==='copying')return
    const controller=new AbortController()
    pending.current=controller
    setStatus('copying');setManual('');setLegacy(false)
    try{
      const {handoff}=await api.nativeHistory(selection,'handoff',undefined,controller.signal)
      if(controller.signal.aborted)return
      if(!handoff||handoff.harness!==(claude?'claude-code':'codex')||!/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(handoff.id))throw Error()
      const command=(claude?'claude --resume ':'codex resume ')+handoff.id
      setRecovery(claude?'':'codex resume --sandbox read-only '+handoff.id)
      setLegacy(!!handoff.legacy)
      try{await navigator.clipboard.writeText(command);if(!controller.signal.aborted)setStatus('copied')}
      catch{if(!controller.signal.aborted){setManual(command);setStatus('idle')}}
    }catch(reason){
      if(controller.signal.aborted)return
      setFailure(historyError(reason,t('Cannot resume yet. Check the tool, folder and task status.','暂时无法接续，请检查工具连接、目录和任务状态。')))
      setStatus('failed')
    }
  }
  if(pendingFork)return <p className="text-center text-xs text-muted-foreground">{t('Send a message to create this branch.','发送第一条消息后将创建独立分支。')}</p>
  if(busy)return null
  return <div className="mx-auto my-1 text-center text-xs text-muted-foreground" data-testid="native-handoff">
    <button type="button" onClick={()=>void copy()} disabled={status==='copying'}
      className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 hover:bg-secondary disabled:opacity-60">
      {status==='copied'?<Check className="size-3.5"/>:<Copy className="size-3.5"/>}
      {status==='copied'?t('Command copied','接续命令已复制'):status==='copying'?t('Preparing command…','正在准备接续命令…'):t('Copy resume command','复制接续命令')}
    </button>
    {status==='failed'&&<p role="alert">{failure}</p>}
    {manual&&<p>{t('Copy manually','请手动复制')} <code className="select-all break-all">{manual}</code></p>}
    {(status==='copied'||manual)&&recovery&&<details className="my-1">
      <summary className="cursor-pointer">{t('Codex cannot load an older permission profile?','Codex 无法加载旧版权限配置？')}</summary>
      <p>{t('Open this chat once in read-only mode from the same folder.','请在相同目录用只读模式打开此会话一次。')}</p>
      <code className="select-all break-all">{recovery}</code>
    </details>}
    {(status==='copied'||manual)&&<p role="status">{legacy?t('This older chat was saved outside the project. Resuming by ID requires Claude Code 2.1.223 or later.','此旧会话保存在项目外，跨项目接续需要 Claude Code 2.1.223 或更高版本。'):t('Run it in the same folder. Use one client at a time.','请在相同目录运行，避免两端同时发送。')}</p>}
  </div>
}

/** Never render imported text as executable markdown, remote images or instructions. */
export function NativeHistoryDialog({selection,claude,folder,close,attach}:Props){
  const tool=claude?'Claude Code':'Codex'
  const [catalog,setCatalog]=useState<{scope:string;data:NativeHistoryResponse}>()
  const [chosen,choose]=useState<NativeHistoryEntry>()
  const [preview,setPreview]=useState<NativeHistoryResponse>()
  const messages=preview?.messages
  const busy=preview?.items[0]?.busy
  const [query,search]=useState('')
  const [saving,setSaving]=useState(false)
  const [error,setError]=useState('')
  const [revision,retry]=useState(0)
  const blocked=saving||!!error||!messages||busy!==false
  const forkable=!claude&&preview?.items[0]?.writerLocked===true
  const forkBlocked=saving||!!error||!messages||busy!==false&&!forkable
  const {agentId,sessionId,connectionId,workspaceGrantId,bindingRevision}=selection
  const scope=JSON.stringify([agentId,sessionId,connectionId,workspaceGrantId,bindingRevision])
  const data=catalog?.scope===scope?catalog.data:undefined
  useEffect(()=>{
    const controller=new AbortController(),signal=controller.signal
    setError('')
    if(chosen)setPreview(current=>current?.items[0]?.id===chosen.id?current:undefined)
    else if(data)return // Back from a preview keeps the list and search in this dialog.
    void api.nativeHistory(selection,chosen?'preview':'list',chosen?.id,signal).then(value=>{
      if(signal.aborted)return
      if(value.cancelled){close();return}
      if(chosen)setPreview({...value,messages:value.messages??[]})
      else setCatalog({scope,data:value})
    }).catch(reason=>{if(!signal.aborted)setError(historyError(reason,t('Could not read sessions in this folder. Check the tool connection.','无法读取此目录的会话，请检查工具连接。')))})
    return ()=>controller.abort()
  },[scope,chosen,revision,data])
  useEffect(()=>{
    if(!forkable||!chosen||saving||error)return
    const timer=setTimeout(()=>{if(!document.hidden)retry(n=>n+1)},5000)
    const onVisible=()=>{if(!document.hidden)retry(n=>n+1)}
    document.addEventListener('visibilitychange',onVisible)
    return ()=>{clearTimeout(timer);document.removeEventListener('visibilitychange',onVisible)}
  },[chosen,forkable,saving,error,preview])
  const emptyMessage=data?.emptyReason==='no-transcripts'
    ?t('Claude Code has no saved transcripts in this folder. You can start a new chat here.','此目录没有 Claude Code 保存的会话文件，可以在这里新建聊天。')
    :data?.emptyReason==='already-listed'
      ?t('All local chats in this folder are already listed in SynBeat.','此目录的本机会话已在 SynBeat 会话列表中显示。')
      :t('No resumable sessions in this folder. Start a new chat to use it.','此目录没有可接续的本机会话，可以新建聊天继续工作。')
  const link=data?.link
  const current=link?.activeId??(link?.mode==='resume'?link.id:undefined)
  const items=data?.items.filter(item=>item.title.toLowerCase().includes(query.trim().toLowerCase()))
  const entry=(row:NativeHistoryEntry)=><button type="button" key={row.id} data-testid="native-history-row" onClick={()=>choose(row)}
    className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-secondary focus-visible:bg-secondary">
    <MessageSquare className="size-4 shrink-0 text-muted-foreground"/>
    <span className="min-w-0 flex-1 truncate" title={row.title}>{row.title}</span>
    <span className="shrink-0 text-xs text-muted-foreground">{row.id===current?t('Current','当前会话'):row.busy?t('In use','使用中'):
      new Date(row.updatedAt).toLocaleString(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})}</span>
  </button>
  async function attachSelected(mode:'resume'|'fork'){
    if(!chosen||(mode==='fork'?forkBlocked:blocked))return
    setSaving(true);setError('')
    try{await attach(chosen.id,mode,Boolean(link),messages??[]);close()}
    catch(reason){setError(historyError(reason,t('Could not open this session. Refresh the list and try again.','未能接入此会话，请刷新列表后重试。')));setSaving(false)}
  }
  return <Dialog open onOpenChange={open=>{if(!open&&!saving)close()}}>
    <DialogContent className="flex max-h-[85dvh] w-[min(94vw,620px)] max-w-[620px] flex-col gap-3 overflow-hidden" data-testid="native-history">
      <DialogHeader>
        <DialogTitle>{tool} · {t('Local sessions','本机会话')}</DialogTitle>
        <DialogDescription className="break-all">{folder}</DialogDescription>
      </DialogHeader>
      {!chosen&&link&&!current&&<p className="text-xs text-muted-foreground">{t('The new branch will be created with your first message.','发送第一条消息后将创建独立分支。')}</p>}
      {chosen?<button type="button" disabled={saving} className="flex min-w-0 items-center gap-2 text-sm" onClick={()=>{choose(undefined);setPreview(undefined)}}>
        <ArrowLeft className="size-4 shrink-0"/><span className="truncate">{preview?.items[0]?.title||chosen.title}</span>
      </button>:<label className="flex items-center gap-2 rounded-lg bg-secondary px-3 py-2"><Search className="size-4 text-muted-foreground"/>
        <input placeholder={t('Search recent sessions','搜索最近的会话')} className="min-w-0 flex-1 bg-transparent text-sm outline-none" value={query} onChange={e=>search(e.target.value)}/></label>}
      {error&&<div role="alert" className="flex items-center gap-2 text-sm text-destructive">{error}<Button size="sm" variant="ghost" onClick={()=>retry(n=>n+1)}>{t('Retry','重试')}</Button></div>}
      <div className="min-h-24 flex-1 overflow-y-auto text-sm">
        {!error&&!(chosen?messages:items)&&<p className="py-6 text-center text-muted-foreground">{t('Loading local history…','正在读取本机历史…')}</p>}
        {chosen?messages?.length===0?<p>{t('No text preview available.','没有可预览的文字。')}</p>:messages?.map((m,i)=>
          <div key={i} className="space-y-1 border-b border-border py-3"><strong className="text-xs text-muted-foreground">{m.role==='user'?t('You','你'):tool}</strong>
            <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{m.text}</p></div>)
          :items?.length===0?<p className="py-6 text-center text-muted-foreground">{query?t('No matching sessions.','没有匹配的会话。'):emptyMessage}</p>:items?.map(entry)}
      </div>
      {chosen?<><p className="text-xs leading-relaxed text-muted-foreground">
        {preview&&!error&&busy!==false&&<span role="status" className="block font-medium text-foreground">
          {busy==null?t('Could not check whether the session is in use. Check your CLI version and try again.','暂时无法确认会话是否仍在使用，请检查工具版本后重试。'):
            claude?t('Close this session in Claude Code first.','此会话仍在 Claude Code 中打开，请先关闭原会话。'):
            forkable?t('Another Codex client still has this chat open. Close it there or create an independent branch.','其他 Codex 客户端仍打开着此会话。关闭原会话后会自动重新检查，也可以创建独立分支。'):
            t('Codex is still working in this chat. Wait for the turn to finish.','Codex 仍在执行任务，请等本轮结束。')}
          <button type="button" className="ml-2 text-primary underline" onClick={()=>retry(n=>n+1)}>{t('Check again','重新检查')}</button>
        </span>}
        {t('Preview shows recent text only. Continuing writes to the original session. A branch keeps the original unchanged. Finish work in the other client first.','仅预览最近的文字。继续原会话会写回原记录，创建分支会保留原记录。请先结束另一端正在执行的任务。')}
      </p>
      <DialogFooter>
        <Button variant="outline" disabled={forkBlocked} onClick={()=>void attachSelected('fork')}><GitFork/>{t('Create branch','创建分支')}</Button>
        <Button disabled={chosen.id===current?saving:blocked} onClick={()=>chosen.id===current?close():void attachSelected('resume')}>{chosen.id===current?t('Back to chat','返回当前聊天'):t('Continue original','继续原会话')}</Button>
      </DialogFooter></>:<p className="text-xs text-muted-foreground">{t('Up to 100 recent sessions in this folder. History previews stay on this computer.','仅显示此目录最近的 100 条会话，历史预览只在本机显示。')}</p>}
    </DialogContent>
  </Dialog>
}
