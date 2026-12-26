import { useEffect, useRef, useState } from 'react'
import { NATIVE_DRAFT_SESSION_ID, nativeToolNames, type NativeToolKind, type NativeRuntimeConnection, type AgentDeviceWorkspaceGrant } from '@synbeat/types'
import { api, ApiError, remoteChat, type Agent } from '../api'
import { localText as t } from '../language'
import { ClaudeSetup, NativeRuntimeSetup } from './NativeRuntimeSetup'
import { Checkbox } from './ui/checkbox'
import { Button } from './ui/button'
import { ArrowLeft, ChevronRight, Monitor, Plug, RefreshCw, Search } from 'lucide-react'
import openAIIcon from '../assets/openai.svg'
import claudeIcon from '../assets/claude-color.svg'
import { DetailHeader, DetailPage, InsetGroup, Section } from './ui/detail-primitives'
import { EnvironmentAccess, useFolderRoster } from './EnvironmentAccess'
import { folderComputers, useSharedFolders, selectFolder, connectedWorkspaces } from './sharedFolders'
import { EnvironmentPicker } from './ExecutionEnvironment'
import { NativeFolderLists, NativeProjectLists, SharedFolderLists, type ProjectList } from './nativeProjectLists'
import { currentProjectFiles, restoreRemoteFolder } from './nativeFolderTarget'

export const toolName = (kind?: string | null) => kind&&Object.hasOwn(nativeToolNames,kind)?nativeToolNames[kind as NativeToolKind]:t('Local tool','本机工具')
export const runtimeName = (agent: Agent) => agent.nativeRuntimeConnectionId ? toolName(agent.nativeHarness) : agent.harnessKind
export function useConnections(withAccess=false) {
  const [access,setAccess]=useState<Awaited<ReturnType<typeof api.nativeAccess>>>()
  const [loaded,setLoaded]=useState(false)
  useEffect(()=>{
    if(!window.synbeatDesktop)return
    const refresh=()=>reload(n=>n+1)
    const unsubscribe=window.synbeatDesktop.onExecutionStageChanged?.(refresh)
    window.addEventListener('focus',refresh)
    return ()=>{unsubscribe?.();window.removeEventListener('focus',refresh)}
  },[])
  const [items,setItems] = useState<NativeRuntimeConnection[]>([])
  const [revision,reload] = useState(0)
  const [error,setError] = useState('')
  useEffect(()=>{
    const controller = new AbortController()
    setError('')
    void (async()=>{
      const access=withAccess&&window.synbeatDesktop?await api.nativeAccess(controller.signal):undefined
      if(controller.signal.aborted)return
      const rows: NativeRuntimeConnection[] = []
      let after: string | undefined
      do {
        const page = await api.nativeRuntimeConnections(controller.signal,after)
        if (controller.signal.aborted) return
        rows.push(...page.items)
        if (after && page.next_cursor && after >= page.next_cursor) throw Error()
        after = page.next_cursor || undefined
      } while (after)
      setItems(rows);setAccess(access);setLoaded(true)
    })().catch(()=>{if(!controller.signal.aborted)setError(t('Cannot load connected tools.','无法读取已连接的工具。'))})
    return ()=>controller.abort()
  },[revision,withAccess])
  return { items, access, loaded, error, refresh:()=>{setLoaded(false);reload(n=>n+1)} }
}

const tools = [
  { kind:'codex', name:'Codex', vendor:'OpenAI', icon:openAIIcon, background:'bg-foreground/5', imageClass:'dark:invert' },
  { kind:'claude-code', name:'Claude Code', vendor:'Anthropic', icon:claudeIcon, background:'bg-orange-500/10', imageClass:'' },
] as const

type Tool = typeof tools[number]
function ToolIcon({tool}:{tool:Tool}) {
  return <span className={'grid size-10 shrink-0 place-items-center rounded-xl '+tool.background}>
    <img className={'size-6 '+tool.imageClass} src={tool.icon} alt="" />
  </span>
}

export function Connectors({focusAgent}:{focusAgent?:string}) {
  const [local,setLocal]=useState(Boolean(focusAgent))
  useEffect(()=>{if(focusAgent){setComputerId('');setLocal(true);setMobileDetail(true);setQuery('');setFold(old=>({...old,local:false}))}},[focusAgent])
  const localTitle=t('Local execution environments','本地执行环境')
  const folders=useFolderRoster()
  const [computerId,setComputerId]=useState('')
  const computers=folderComputers(folders.roster,folders.local?.local_node_id??folders.local?.node_id)
  const pendingComputer=(pc:typeof computers[number])=>pc.here&&!folders.local?.node_id
  const computerState=(pc:typeof computers[number])=>!pendingComputer(pc)?connectionState(pc.online)
    :folders.stage==='failed'||folders.stage==='unavailable'?t('Unavailable','暂不可用'):t('Connecting…','连接中…')
  const thisComputer=t('This computer','本机')
  const connectionState=(online:boolean)=>online?t('Online','在线'):t('Offline','离线')
  function reloadDevices(){folders.setError('');folders.refresh(n=>n+1);refresh()}
  const {items,error,refresh,access,loaded} = useConnections(true)
  const [query,setQuery] = useState('')
  const [choice,setChoice] = useState<Tool['kind']>('codex')
  const [mobileDetail,setMobileDetail] = useState(Boolean(focusAgent))
  const [failedId,setFailedId] = useState('')
  const [busy,setBusy] = useState(false)
  const connected = (tool:Tool) => items.filter(row=>row.harnessKind===tool.kind && !row.revokedAt)
  const needle = query.trim().toLowerCase()
  const visible = tools.filter(tool=>[tool.name,tool.vendor,...connected(tool).map(row=>row.host.name)]
    .some(text=>text.toLowerCase().includes(needle)))
  const allDevices=[localTitle,t('Authorized folders','已授权目录')].some(name=>name.toLowerCase().includes(needle))
  const matches=computers.filter(pc=>allDevices||[pc.name,pc.platform,pc.here?thisComputer:''].some(name=>name.toLowerCase().includes(needle)))
  const computer=matches.find(pc=>pc.id===computerId)??matches[0]
  const showLocal=allDevices||matches.length>0
  const [fold,setFold]=useState({tools:false,local:false})
  function heading(group:'tools'|'local',label:string){
    return <button type="button" aria-expanded={!fold[group]} onClick={()=>setFold(old=>({...old,[group]:!old[group]}))}
      className="flex min-h-9 w-full items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground hover:bg-[var(--row-hover)]">
      <ChevronRight className={'size-3.5 transition-transform '+(fold[group]?'':'rotate-90')}/>{label}
    </button>
  }
  const showingLocal=showLocal&&(local||!visible.length)
  const selected = showingLocal?undefined:visible.find(tool=>tool.kind===choice) || visible[0]
  const devices = selected ? connected(selected) : []
  const here=access?.nodeId?devices.find(row=>row.host.nodeId===access.nodeId):undefined
  const authorized=Boolean(here&&access?.approvals.some(a=>a.id===here.id&&a.kind===here.harnessKind))
  const checking=!loaded||access?.starting||!!error
  const title = t('Connectors','连接器')
  const search = t('Search tools or computers','搜索工具或设备')
  async function revoke(row:NativeRuntimeConnection) {
    if(!window.confirm(toolName(row.harnessKind)+' · '+row.host.name+'\n'+t('Disconnect this tool for all agents using it? They will stop working until you select another runtime.','断开后，所有使用此连接的智能体将暂停工作，直到重新选择运行方式。确认断开？')))return
    setBusy(true)
    try { await api.revokeNativeRuntimeConnection(row.id); if(window.synbeatDesktop&&row.id===here?.id)await api.forgetNativeProjects(row.id).catch(()=>{}); setFailedId(''); refresh() }
    catch {setFailedId(row.id)}
    finally {setBusy(false)}
  }
  return <div data-mobile-detail={Boolean((selected||showingLocal) && mobileDetail)} className="market-center flex min-h-0 min-w-0 flex-1 overflow-hidden bg-detail-canvas">
    <aside className="app-nav-pane flex min-h-0 w-[320px] shrink-0 flex-col border-r border-border bg-card max-[900px]:w-[285px]">
      <header className="flex h-12 shrink-0 items-center gap-2.5 border-b border-border px-4">
        <span className="grid size-8 place-items-center rounded-lg bg-secondary text-foreground/80"><Plug className="size-4" /></span>
        <h1 className="m-0 text-base font-semibold leading-tight">{title}</h1>
      </header>
      <div className="flex items-center gap-2 px-3.5 pt-2.5">
        <label className="conversation-search flex h-9 min-w-0 flex-1 items-center gap-2 rounded-[10px] border border-border bg-secondary px-2.5 text-muted-foreground transition-[border-color,box-shadow] focus-within:border-ring/40 focus-within:bg-card focus-within:ring-[3px] focus-within:ring-primary/10">
          <Search className="size-4 shrink-0" />
          <input type="search" aria-label={search} placeholder={search} value={query} onChange={e=>{setQuery(e.target.value);setFold({tools:false,local:false})}} className="min-w-0 flex-1 border-0 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground" />
        </label>
      </div>
      <nav aria-label={title} className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-2.5 pt-2">
        {!!visible.length&&heading('tools',t('Agent tools','智能体工具'))}
        {!fold.tools&&visible.map(tool=>{
          const rows=connected(tool)
          const online=rows.some(row=>row.host.online)
          const current=tool===selected
          return <button data-tool={tool.kind} key={tool.kind} type="button" aria-current={current?'true':undefined}
            className={'flex min-h-14 w-full items-center gap-3 rounded-[10px] px-2.5 py-2 text-left transition-colors '+(current?'bg-[var(--row-active)]':'hover:bg-[var(--row-hover)]')}
            onClick={()=>{setLocal(false);setChoice(tool.kind);setMobileDetail(true)}}>
            <ToolIcon tool={tool}/>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">{tool.name}</span>
              <span className="block truncate text-xs text-muted-foreground">{tool.vendor}</span>
            </span>
            {rows.length>0 && <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
              <span className={'size-1.5 rounded-full '+(online?'bg-emerald-500':'bg-muted-foreground/50')}/>
              {online?t('Online','在线'):t('Offline','离线')}
            </span>}
          </button>
        })}
        {showLocal&&<>
          {heading('local',localTitle)}
          {!fold.local&&matches.map(pc=>{
            const current=showingLocal&&computer?.id===pc.id
            return <button data-folders={pc.id} key={pc.id} type="button" aria-current={current?'true':undefined}
              onClick={()=>{setComputerId(pc.id);setLocal(true);setMobileDetail(true)}}
              className={'flex min-h-14 w-full items-center gap-3 rounded-[10px] px-2.5 py-2 text-left transition-colors '+(current?'bg-[var(--row-active)]':'hover:bg-[var(--row-hover)]')}>
              <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-secondary"><Monitor className="size-5"/></span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium" title={pc.name}>{pc.name}</span>
                <span className="block truncate text-xs text-muted-foreground">{[pc.platform,pc.here&&pc.name!==thisComputer&&thisComputer].filter(Boolean).join(' · ')}</span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                <span aria-hidden="true" className={'size-2 rounded-full '+(!pendingComputer(pc)&&pc.online?'bg-emerald-500':'bg-muted-foreground/50')}/>{computerState(pc)}
              </span>
            </button>
          })}
          {!fold.local&&!matches.length&&<div className="px-3 py-2 text-xs text-muted-foreground" role="status">
            {folders.error||(folders.stage==='failed'||folders.stage==='unavailable'?t('Local execution unavailable','本机执行服务不可用'):!folders.roster?t('Loading devices…','正在加载设备…'):t('No computers connected','暂无已连接电脑'))}
            <Button variant="ghost" size="sm" onClick={reloadDevices}>{t('Refresh','刷新')}</Button>
          </div>}
        </>}
        {!visible.length&&!showLocal&&<p role="status" className="px-3 py-8 text-center text-xs text-muted-foreground">{t('No matching connectors','没有匹配的连接器')}</p>}
      </nav>
    </aside>
    <section className="market-detail-pane flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-detail-canvas">
      {showingLocal?<><DetailHeader measure="market" title={computer?.name||localTitle} leading={<Monitor className="size-5"/>}
        subtitle={computer?[computer.platform,computer.here&&computer.name!==thisComputer&&thisComputer,computerState(computer)].filter(Boolean).join(' · '):undefined}
        actions={<Button variant="outline" size="sm" onClick={reloadDevices}><RefreshCw className="size-3.5"/>{t('Refresh devices','刷新设备')}</Button>}
        backAction={<button type="button" className="market-detail-back hidden min-h-11 items-center gap-2 text-xs max-[760px]:flex" onClick={()=>setMobileDetail(false)}><ArrowLeft className="size-4"/>{title}</button>}/>
        <div className="min-h-0 flex-1 overflow-y-auto"><DetailPage measure="market"><EnvironmentAccess key={computer?.id} folders={folders} deviceId={computer?.id}/></DetailPage></div>
      </>:selected ? <>
        <DetailHeader measure="market" leading={<ToolIcon tool={selected}/>} title={selected.name}
          subtitle={selected.vendor+' · '+t('Local coding tool','本机编程工具')}
          backAction={<button type="button" className="market-detail-back hidden min-h-11 w-full items-center gap-2 text-xs font-medium text-muted-foreground hover:text-foreground max-[760px]:flex" onClick={()=>setMobileDetail(false)}><ArrowLeft className="size-4"/>{title}</button>}
          actions={<Button variant="outline" size="sm" onClick={reloadDevices}><RefreshCw className="size-3.5"/>{t('Refresh devices','刷新设备')}</Button>} />
        <div key={selected.kind} className="min-h-0 flex-1 overflow-y-auto">
          <DetailPage measure="market">
            <Section title={!window.synbeatDesktop?t('Use from this device','在当前设备使用'):authorized?t('This computer','本机连接'):t('Connect this computer','连接这台电脑')}>
              <InsetGroup>
                {window.synbeatDesktop ? selected.kind==='codex' ? <NativeRuntimeSetup authorized={authorized} checkingAccess={checking} onRegistered={refresh}/> : <ClaudeSetup authorized={authorized} checkingAccess={checking} onRegistered={refresh}/> :
                  <p className="m-0 p-4 text-sm">{devices.length?t('Keep SynBeat open on the connected computer. In your private chat, choose an authorized folder or a project from this tool under Execution environment. Usage is billed to the tool’s account on that computer.','保持电脑上的 SynBeat 在线，在本人私聊的执行环境中选择已授权目录或此工具的项目。任务使用电脑上该工具的账号额度。'):t('Open Connectors in the Windows or macOS app to connect this tool.','请在 Windows 或 macOS 客户端的连接器中添加此工具。')}</p>}
              </InsetGroup>
            </Section>
            {authorized&&here&&window.synbeatDesktop&&<Section title={t('Remote access','远程使用')}>
              <InsetGroup><label className="flex cursor-pointer items-center gap-4 p-4">
                <span className="min-w-0 flex-1 space-y-1">
                  <span className="block text-sm font-medium">{t('Allow my other devices to use '+selected.name,'允许我的其他设备使用 '+selected.name)}</span>
                  <span className="block text-xs leading-relaxed text-muted-foreground">{t('On your phone or browser, choose projects, browse and download project files, preview and resume chats in the selected folder, send tasks, manage chat permissions and approve actions. Runs on this computer using the tool’s account.','本人可在手机或网页的私聊中选择项目，浏览和下载项目文件，预览和接续当前目录的历史会话，发送任务、设置对话权限和审批操作。任务在这台电脑上执行，使用此工具的账号额度。')}</span>
                  {failedId==='remote'&&<span role="alert" className="text-xs text-destructive">{t('Could not save remote access.','未能保存远程使用设置。')}</span>}
                </span>
                <Checkbox disabled={busy} checked={access?.approvals.find(a=>a.id===here.id)?.remote!==false}
                  onCheckedChange={value=>{
                    setBusy(true);setFailedId('')
                    void api.setNativeRemoteAccess(here.id,value===true).then(refresh).catch(()=>setFailedId('remote')).finally(()=>setBusy(false))
                  }}/>
              </label></InsetGroup>
            </Section>}
            <Section title={t('Connected computers','已连接设备')}>
              <InsetGroup>
                {error && <p role="alert" className="m-0 p-4 text-sm text-destructive">{error}</p>}
                {!error && !devices.length && <p className="m-0 p-4 text-sm text-muted-foreground">{t('No computers connected yet.','暂无已连接设备。')}</p>}
                {devices.map(row=><div key={row.id} className="flex flex-wrap items-center gap-3 p-4 text-sm">
                  <Monitor className="size-4 shrink-0 text-muted-foreground"/>
                  <div className="min-w-0 flex-1"><div className="break-all font-medium">{row.host.name}</div>
                    <div className="text-xs text-muted-foreground">{row.host.online?t('Online','在线'):t('Offline','离线')}</div></div>
                  <Button variant="outline" size="sm" disabled={busy||Boolean(error)} onClick={()=>void revoke(row)}>{t('Disconnect','断开连接')}</Button>
                  {failedId===row.id&&<p role="alert" className="w-full text-sm text-destructive">{t('Could not disconnect. Refresh and try again.','断开失败，请刷新后重试。')}</p>}
                </div>)}
              </InsetGroup>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{t('Choose this tool as the runtime when creating or editing an agent. Choose an authorized folder under Local execution environments.','连接后，在新建或编辑智能体时选择该运行方式。在本地执行环境中管理本人智能体共用的目录。')}</p>
            </Section>
          </DetailPage>
        </div>
      </> : <div className="m-auto text-sm text-muted-foreground">{t('Select a connector to see its details','选择连接器查看详情')}</div>}
    </section>
  </div>
}

type NativeFolder=AgentDeviceWorkspaceGrant & {location?:string;fileGrantId?:string;fileWorkspaceId?:string}
type DirectorySelection={grant:NativeFolder;mode?:'resume'|'fork';fileProject?:never}
  |{fileProject:NonNullable<import('@synbeat/types').NativeRemoteFolders['currentFileProject']>;grant?:never;mode?:never}
async function readNativeFolders(agent:Agent,session:string,signal:AbortSignal):Promise<import('@synbeat/types').NativeRemoteFolders>{
  if(!window.synbeatDesktop)return api.remoteFolders(agent,session,signal)
  const [binding,device,first]=await Promise.all([
    api.agentRuntimeBinding(agent.id,signal),connectedWorkspaces(agent.id,signal,true),api.agentDeviceWorkspaces(agent.id,signal),
  ])
  if(!binding.connection||binding.connection.revokedAt||binding.connection.id!==agent.nativeRuntimeConnectionId||binding.connection.host.nodeId!==device.node_id||!device.connected)
    throw Error(t('Open this chat on the connected computer and check its connection.','请在绑定的电脑上打开私聊，并检查连接器状态。'))
  const items:NativeFolder[]=[]
  const locations=new Map(device.items.map(w=>[w.id,w.location]))
  let page=first
  while(true){
    signal.throwIfAborted()
    for(const g of page.items)if(g.agent_id===agent.id)
      items.push({...g,location:g.device_id===device.node_id?locations.get(g.workspace_id):undefined})
    const cursor=page.next_cursor
    if(!cursor)break
    page=await api.agentDeviceWorkspaces(agent.id,signal,cursor)
    if(page.next_cursor&&cursor>=page.next_cursor)throw Error(t('Refresh and retry.','请刷新后重试。'))
  }
  // The desktop reads its own history separately, only when a chat is chosen.
  return {nodeId:device.node_id!,items,history:[]}
}

export function useNativeDirectory(agent:Agent|undefined,session:string|undefined,typing:boolean,viewer:string,bound:boolean,remoteReady:boolean) {
  const connection=agent?.nativeRuntimeConnectionId
  const id=agent?.id
  const sessionKey=(sid?:string)=>JSON.stringify([id,sid,connection,agent?.nativeRuntimeRevision])
  const owner=JSON.stringify([viewer,id,connection,agent?.nativeRuntimeRevision,agent?.nativeHarness])
  const selectionKey=(sid?:string)=>JSON.stringify([owner,sid])
  const key=selectionKey(session)
  // Keep the last confirmed selection, never a token, transcript or approval.
  // Recheck every visit. File access and execution each enforce their own grant.
  const [recent,setRecent]=useState(()=>new Map<string,DirectorySelection>())
  const [projectLists]=useState(()=>new NativeProjectLists())
  const [folderLists]=useState(()=>new NativeFolderLists())
  const [sharedLists]=useState(()=>new SharedFolderLists())
  useEffect(()=>()=>{folderLists.forget(key);sharedLists.forget(key)},[folderLists,sharedLists,key])
  const [projectEpoch,resetProjects]=useState(0)
  useEffect(()=>()=>projectLists.clear(),[viewer,projectLists])
  useEffect(()=>()=>projectLists.cancel(owner),[key,projectLists])
  const selected=recent.get(key)
  const grant=selected?.grant
  const rememberSelection=(target:string,value?:DirectorySelection)=>setRecent(previous=>{
    const next=new Map(previous)
    next.delete(target)
    if(value)next.set(target,value)
    if(next.size>32)next.delete(next.keys().next().value!)
    return next
  })
  const readFolders=()=>{
    if(!agent||!session)return Promise.reject(new Error(t('Select a chat first.','请先选择会话。')))
    return folderLists.load(key,signal=>readNativeFolders(agent,session,signal))
  }
  const snapshot=folderLists.peek(key)
  const [conflict,setConflict]=useState('')
  const [opened,setOpened]=useState('')
  const open=opened===key
  const setOpen=(show:boolean)=>setOpened(show?key:'')
  const warm=useRef<((publish:boolean)=>void)|undefined>(undefined)
  useEffect(()=>{
    if(!id||!session||session===NATIVE_DRAFT_SESSION_ID||!connection||!grant||agent?.nativeRuntimeRevision==null)return
    const controller=new AbortController()
    const revision=agent.nativeRuntimeRevision
    let last=-Infinity,publishing=false
    warm.current=(publish)=>{
      if(publish&&(publishing||performance.now()-last<10000))return
      if(publish){last=performance.now();publishing=true}
      void api.warmNativeRuntime(id,session,connection,revision,grant.id,controller.signal,publish)
        .catch(()=>{}).finally(()=>{if(publish)publishing=false})
    }
    // A project restore already checks the CLI. Publish only when typing starts.
    if(typing||window.synbeatDesktop&&!grant.workspace_id.startsWith('native-project:'))warm.current(typing)
    return ()=>{warm.current=undefined;controller.abort()}
  },[key,grant?.id])
  // Focus gives the remote computer a head start before typing or pasting.
  // Both paths share the same request. No draft text is sent.
  const prepareOnFocus=()=>warm.current?.(true)
  useEffect(()=>{if(typing)warm.current?.(true)},[typing])
  const storageKey='synbeat.native.folder:'+sessionKey(session)
  const choosing=useRef(0)
  const reselect=()=>{
    choosing.current++
    setChecking('')
    setConflict(key)
    sessionStorage.removeItem(storageKey)
    sessionStorage.removeItem(storageKey+':project')
    rememberSelection(key)
    folderLists.forget(key)
    projectLists.forget(owner)
    setOpen(true)
  }
  const [refresh,reload]=useState(0)
  const [checking,setChecking]=useState('')
  const checkingHere=checking===key
  const remoteBound=!window.synbeatDesktop&&bound
  const [deferred,setDeferred]=useState<{key:string;choice:number}>()
  useEffect(()=>{
    if(!deferred||!remoteReady)return
    setDeferred(undefined)
    if(deferred.key===key&&deferred.choice===choosing.current)reload(value=>value+1)
  },[key,remoteReady,deferred])
  useEffect(()=>{
    setOpen(false)
    const off=window.synbeatDesktop?.onExecutionStageChanged?.(()=>{
      projectLists.clear();resetProjects(n=>n+1)
      setRecent(new Map());folderLists.clear();sharedLists.forget(key)
      reload(value=>value+1)
    })
    return ()=>{off?.()}
  },[key])
  useEffect(()=>{
    // A desktop restore already verifies the project and CLI account. Refocusing
    // while it runs must not abort it and start the same work over.
    if(window.synbeatDesktop&&checkingHere)return
    const recheck=()=>{
      if(window.synbeatDesktop){sharedLists.forget(key);folderLists.invalidate(key)}
      reload(value=>value+1)
    }
    window.addEventListener('focus',recheck)
    return ()=>window.removeEventListener('focus',recheck)
  },[key,checkingHere])
  useEffect(()=>{
    setDeferred(undefined)
    if(!connection||!session||!id||!agent)return
    const controller=new AbortController()
    const signal=controller.signal,choice=choosing.current
    const current=()=>!signal.aborted&&choice===choosing.current
    const restore=async():Promise<DirectorySelection|undefined>=>{
      const saved=sessionStorage.getItem(storageKey)
      if(!window.synbeatDesktop){
        const remote=await readFolders()
        const restored=restoreRemoteFolder(remote,session,connection,saved,remoteBound)
        if(current())setConflict(!restored&&(remote.currentFolderUnavailable||remoteBound)?key:'')
        const fileProject=currentProjectFiles(remote,id,connection)
        return restored??(fileProject?{fileProject}:undefined)
      }
      const record=session===NATIVE_DRAFT_SESSION_ID?undefined:await api.nativeFolderHistory(id,signal,session)
      const last=record?.items.find(v=>v.sessionId===session)
      if(!current())return
      // A saved preference may never override a recorded workspace or device.
      if(last&&last.connectionId!==connection)return
      const fileProject=record?.currentFileProject
      if(last&&fileProject&&fileProject.agent_id===id&&fileProject.device_id===last.nodeId&&
        fileProject.workspace_id.startsWith('native-project:'+connection+':'))return {fileProject}
      const project=last?.workspaceRef??sessionStorage.getItem(storageKey+':project')
      if(project?.startsWith('native-project:')){
        if(!project.startsWith('native-project:'+connection+':')||agent?.nativeRuntimeRevision==null)return
        const restored=await api.nativeProjects(id,connection,agent.nativeRuntimeRevision,'restore',project.split(':').at(-1),signal)
        if(last&&(last.nodeId!==restored.device_id||last.workspaceRef!==restored.workspace_id))return
        return {grant:restored,mode:last?.historyMode}
      }
      if(!saved&&!last)return
      // The picker may already have finished while we read the chat's folder reference.
      const cached=folderLists.peek(key)
      const device=cached?.fresh?cached.list:await readFolders()
      if(!current())return
      const match=device.items.find(g=>g.agent_id===id&&g.device_id===device.nodeId&&g.online&&g.usable!==false&&
        (last?g.workspace_id===last.workspaceRef&&g.device_id===last.nodeId:g.id===saved))
      if(match)return {grant:match,mode:last?.historyMode}
    }
    setChecking(key)
    let retry:ReturnType<typeof setTimeout>|undefined
    const check=async(attempt=0)=>{
      try{
        const found=await restore()
        if(current())rememberSelection(key,found)
      }catch(error){
        if(!current())return
        const denied=error instanceof ApiError&&[401,403,404,409,410,422].includes(error.status)
        if(denied){
          projectLists.forget(owner)
          setRecent(new Map());folderLists.forget(key)
        }else if(attempt<2){
          // A temporary check failure is not a revocation. Selection is display state only.
          // Every file request and task must still pass its own authorization.
          retry=setTimeout(()=>{if(current())void check(attempt+1)},attempt?3000:750)
          return
        }
        // A disconnected computer can return 409 before the first chat page.
        // Only a failed restore started before that page gets one new check.
        // Never reuse an old grant or replay a choice made in the meantime.
        if(!window.synbeatDesktop&&!remoteReady&&(!denied||error.status===409))setDeferred({key,choice})
      }
      if(current())setChecking('')
    }
    void check()
    return ()=>{controller.abort();clearTimeout(retry)}
  },[key,refresh,remoteBound])
  return {key,prepareOnFocus,open,setOpen,grant,fileProject:selected?.fileProject,readFolders,reselect,folderConflict:conflict===key,folderLists,sharedLists,projectLists,projectScope:owner,projectEpoch,history:snapshot?.list.history,rememberedGrant:(sid:string)=>sessionStorage.getItem('synbeat.native.folder:'+sessionKey(sid)),restoring:checking===key&&!grant,historyMode:selected?.mode,choose:(grant:NativeFolder,sid:string,mode?:'resume'|'fork')=>{
    choosing.current++
    setConflict('')
    setChecking('')
    const targetKey=sessionKey(sid)
    sessionStorage.setItem('synbeat.native.folder:'+targetKey,grant.id)
    const projectKey='synbeat.native.folder:'+targetKey+':project'
    if(grant.workspace_id.startsWith('native-project:'))sessionStorage.setItem(projectKey,grant.workspace_id)
    else sessionStorage.removeItem(projectKey)
    rememberSelection(selectionKey(sid),{grant,mode})
    setOpen(false)
  }}
}

export function NativeDirectoryDialog({agent,session,control,onPermissions,owned,switchFolder,locked,onCancel}:{onCancel?:()=>void;locked:boolean;switchFolder:(grant:NativeFolder,roster?:import('@synbeat/types').NativeRemoteFolders)=>Promise<void>;owned:boolean;agent:Agent; session:string;control:ReturnType<typeof useNativeDirectory>;onPermissions:()=>void}) {
  const cachedFolders=control.folderLists.peek(control.key)
  const [items,setItems]=useState<NativeFolder[]>(()=>cachedFolders?.list.items??[])
  const [choice,setChoice]=useState(()=>cachedFolders?.list.items.find(g=>g.device_id===control.grant?.device_id&&g.workspace_id===control.grant?.workspace_id)?.id??
    (control.grant?.workspace_id.startsWith('native-project:')?'project:'+control.grant.workspace_id.split(':').at(-1):control.grant?.id??''))
  const choiceChanged=useRef(false)
  const [deviceId,setDeviceId]=useState(()=>cachedFolders?.list.nodeId??'')
  const [listRevision,reloadList]=useState(0)
  const shared=useSharedFolders(window.synbeatDesktop&&owned?agent.id:undefined,control.sharedLists,control.key,listRevision)
  const available=[...items,...shared.filter(g=>!items.some(i=>i.device_id===g.device_id&&i.workspace_id===g.workspace_id&&i.usable!==false))]
  const {projectLists,projectScope}=control
  const [catalog,setCatalog]=useState<ProjectList|undefined>(()=>owned?projectLists.peek(projectScope)?.list:undefined)
  const [catalogError,setCatalogError]=useState('')
  const [projectLoading,setProjectLoading]=useState(false)
  useEffect(()=>{
    const connection=agent.nativeRuntimeConnectionId,revision=agent.nativeRuntimeRevision
    if(!owned||!connection||revision==null)return
    const cached=projectLists.peek(projectScope)
    if(!listRevision&&cached?.fresh){setCatalog(cached.list);return}
    let current=true
    setProjectLoading(true);setCatalogError('')
    void projectLists.load(projectScope,signal=>window.synbeatDesktop
      ? api.nativeProjects(agent.id,connection,revision,'list',undefined,signal)
      : remoteChat<import('@synbeat/types').NativeRemoteProjects>(agent,session,{kind:'projects'},signal))
      .then(list=>{if(current)setCatalog(list)}).catch(error=>{
        if(!current)return
        if(error instanceof ApiError&&[401,403,404,409,410,422].includes(error.status))setCatalog(undefined)
        setCatalogError(error instanceof ApiError&&error.detail.includes(runtimeName(agent))
          ?error.detail:t('Project discovery is temporarily unavailable. You can still choose a saved folder.','暂时无法获取项目，仍可选择已保存的目录。'))
      })
      .finally(()=>{if(current)setProjectLoading(false)})
    return ()=>{current=false}
  },[owned,projectScope,projectLists,session,listRevision])
  // Do not offer a second grant for a folder already usable by this agent on
  // this device. Keep previously linked projects reachable under their own scope.
  // Saved remote projects remain selectable even if discovery is slow, disabled
  // by an older desktop, or no longer includes the project in its recent list.
  const remoteProjects=window.synbeatDesktop?[]:items.filter(g=>g.workspace_id.startsWith('native-project:'))
  const folders=available.filter(g=>!remoteProjects.includes(g))
  const projects=(catalog?.projects??[]).filter(p=>!remoteProjects.some(g=>g.workspace_id==='native-project:'+agent.nativeRuntimeConnectionId+':'+p.id)
    &&(p.previouslySelected||!p.location||!items.some(g=>g.device_id===deviceId&&g.online&&g.usable!==false&&g.location===p.location)))
  const grouped=projects.length+remoteProjects.length>0
  const names=new Map<string,number>()
  for(const name of [...remoteProjects.map(g=>g.workspace_name),...projects.map(p=>p.name)])names.set(name,(names.get(name)??0)+1)
  const projectLabel=(name:string,id:string,location?:string)=>(names.get(name)??0)>1?name+' · '+(location??id.slice(0,6)):name
  const project=projects.find(p=>'project:'+p.id===choice)
  const target=available.find(g=>g.id===choice)
  const [saving,setSaving]=useState(false)
  const [error,setError]=useState('')
  const [selectionError,setSelectionError]=useState('')
  const apply=async()=>{
    if((!target&&!project)||loading||saving||locked||error)return
    setSaving(true);setSelectionError('')
    try{
      if(taskCheck.current)await taskCheck.current
      if(project){
        const grant=window.synbeatDesktop
          ? await api.nativeProjects(agent.id,agent.nativeRuntimeConnectionId!,agent.nativeRuntimeRevision!,'select',project.id)
          : await remoteChat<AgentDeviceWorkspaceGrant>(agent,session,{kind:'projects',projectId:project.id})
        await switchFolder(grant)
        return
      }
      if(!target)return
      const grant=window.synbeatDesktop?await selectFolder(agent.id,target):target
      await switchFolder({...grant,location:target.location},window.synbeatDesktop?undefined:control.folderLists.peek(control.key)?.list)
    }
    catch(e){
      if(e instanceof ApiError&&[401,403,404,409,410,422].includes(e.status)){
        control.folderLists.forget(control.key);control.sharedLists.forget(control.key)
        projectLists.forget(projectScope);setCatalog(undefined)
        if(e.status===409)reloadList(n=>n+1)
      }
      setSelectionError((e as Error).message)
    }
    finally{setSaving(false)}
  }
  const [loading,setLoading]=useState(!cachedFolders?.fresh)
  const taskCheck=useRef<Promise<void>|undefined>(undefined)
  useEffect(()=>{
    if(!window.synbeatDesktop||session===NATIVE_DRAFT_SESSION_ID)return
    const controller=new AbortController()
    // Never treat cached display data as proof that a running task has ended.
    const check=api.localNativeTasks(agent.id,session,controller.signal).then(tasks=>{
      if(tasks.items.some(row=>['queued','running','cancelling','unknown'].includes(row.task.state)))
        throw Error(t('Finish or review the current task first.','请先结束当前任务或核对待确认的结果。'))
    })
    taskCheck.current=check
    void check.catch(e=>{if(!controller.signal.aborted)setError(e.message)})
    return ()=>controller.abort()
  },[control.key])
  useEffect(()=>{
    const controller=new AbortController(),signal=controller.signal
    void (async()=>{
      const cached=control.folderLists.peek(control.key)
      if(!listRevision&&cached?.fresh)return
      setLoading(true)
      const remote=await control.readFolders()
      if(signal.aborted)return
      setDeviceId(remote.nodeId)
      setItems(remote.items)
      setChoice(previous=>{
        const ref=previous.startsWith('project:')?'native-project:'+agent.nativeRuntimeConnectionId+':'+previous.slice(8):undefined
        const workspace=ref??(choiceChanged.current?undefined:control.grant?.workspace_id)
        return remote.items.find(row=>row.device_id===remote.nodeId&&row.workspace_id===workspace)?.id??previous
      })
    })().catch(e=>{
      if(signal.aborted)return
      projectLists.forget(projectScope)
      setItems([]);setCatalog(undefined);setError(e.message)
    }).finally(()=>{if(!signal.aborted)setLoading(false)})
    return ()=>controller.abort()
  },[control.key,listRevision])
  return <EnvironmentPicker
    description={runtimeName(agent)+' · '+t('Changing folders opens a separate chat. Return to a folder to resume its last chat.','切换目录会打开独立会话。切回用过的目录时，恢复该目录最近的会话。')}
    choice={choice} grants={folders} device={deviceId} onChange={value=>{choiceChanged.current=true;setChoice(value);setSelectionError('')}} busy={saving} blocked={locked||loading&&!grouped&&!folders.length||saving||!!error}
    options={grouped?<optgroup label={runtimeName(agent)+t(' projects',' 项目')}>
      {remoteProjects.map(g=><option key={g.id} value={g.id}>{projectLabel(g.workspace_name,g.workspace_id.split(':').at(-1)!)} · {t('Previously used','已使用')}</option>)}
      {projects.map(p=><option key={p.id} value={'project:'+p.id}>{projectLabel(p.name,p.id,p.location)}{p.directoryOnly?t(' · Folder only',' · 仅目录'):''}</option>)}
    </optgroup>:undefined}
    grantLabel={grouped&&folders.length?t('Authorized folders','已授权目录'):undefined}
    ready={!loading&&!error&&(!!project||!!target&&target.device_id===deviceId&&target.online&&target.usable!==false)}
    onUse={()=>void apply()} onClose={()=>{onCancel?.();control.setOpen(false)}} onPermissions={onPermissions} error={error||selectionError}>
    {locked&&<p role="status">{t('Finish or review the current task before switching folders.','请先结束或核对当前任务，再切换目录。')}</p>}
    {loading&&<p role="status">{items.length?t('Refreshing folders…','正在刷新目录…'):t('Checking permissions…','正在核对授权…')}</p>}
    {owned&&!error&&<div className="flex items-center justify-end gap-2 text-xs text-muted-foreground">
      {projectLoading&&!catalog&&<span role="status">{t('Looking for recent projects…','正在查找近期项目…')}</span>}
      {!catalogError&&<button type="button" data-testid="refresh-native-projects" disabled={projectLoading||saving} className="inline-flex items-center gap-1 hover:text-foreground disabled:opacity-60" onClick={()=>reloadList(n=>n+1)}>
        <RefreshCw aria-hidden className={projectLoading?'size-3 animate-spin':'size-3'}/>{t('Refresh projects','刷新项目')}
      </button>}
    </div>}
    {catalog?.runtimeOverlap&&<p role="status" className="text-xs text-muted-foreground">{t('Projects containing the running SynBeat app are hidden. Run SynBeat from outside the project.','包含当前 SynBeat 运行文件的项目已隐藏。请从项目外启动 SynBeat。')}</p>}
    {catalogError&&<p role="status" className="text-xs text-muted-foreground">{catalogError} <button type="button" className="text-primary" onClick={()=>reloadList(n=>n+1)}>{t('Retry','重试')}</button></p>}

    {project?.directoryOnly&&<p className="text-xs text-muted-foreground">{t('Claude Code has no saved transcripts here. You can start a new chat.','Claude Code 在此目录没有保存会话文件，仍可以新建聊天。')}</p>}
    {project&&<div className="space-y-1 text-xs text-muted-foreground">{project.location&&<p className="break-all">{project.location}</p>}<p>{t('Only this '+runtimeName(agent)+' connection can use the folder in your private chats.','仅此 '+runtimeName(agent)+' 连接可在你的私聊中使用该目录。')}</p></div>}
    {!projectLoading&&!projects.length&&!loading&&!error&&!available.length&&<p className="text-xs text-muted-foreground">{t('No authorized folders on the connected computer.','已连接的电脑暂无已授权目录。')}</p>}
    {target?.location&&<p className="break-all text-xs text-muted-foreground">{target.location}</p>}
  </EnvironmentPicker>
}
