import { useEffect, useRef, useState } from 'react'
import type { NativeRuntimeConnection, AgentDeviceWorkspaceGrant } from '@synbeat/types'
import { api, type Agent } from '../api'
import { localText as t } from '../language'
import { ClaudeSetup, NativeRuntimeSetup } from './NativeRuntimeSetup'
import { Checkbox } from './ui/checkbox'
import { Button } from './ui/button'
import { ArrowLeft, ChevronRight, Asterisk, Monitor, Plug, RefreshCw, Search, SquareTerminal } from 'lucide-react'
import { DetailHeader, DetailPage, InsetGroup, Section } from './ui/detail-primitives'
import { EnvironmentAccess, useFolderRoster } from './EnvironmentAccess'
import { folderComputers, useSharedFolders, selectFolder, connectedWorkspaces } from './sharedFolders'
import { EnvironmentPicker } from './ExecutionEnvironment'

export const toolName = (kind?: string | null) => kind === 'claude-code' ? 'Claude Code' : kind === 'codex' ? 'Codex' : t('Local tool','本机工具')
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
  { kind:'codex', name:'Codex', vendor:'OpenAI', Icon:SquareTerminal, color:'bg-sky-500/10 text-sky-700 dark:text-sky-300' },
  { kind:'claude-code', name:'Claude Code', vendor:'Anthropic', Icon:Asterisk, color:'bg-orange-500/10 text-orange-700 dark:text-orange-300' },
] as const

type Tool = typeof tools[number]
function ToolIcon({tool}:{tool:Tool}) {
  return <span className={'grid size-10 shrink-0 place-items-center rounded-xl '+tool.color}><tool.Icon className="size-5" /></span>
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
    try { await api.revokeNativeRuntimeConnection(row.id); if(window.synbeatDesktop&&row.id===here?.id)await api.nativeProjectAccess(row.id,selected!.kind,false).catch(()=>{}); setFailedId(''); refresh() }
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
            <Section title={authorized?t('This computer','本机连接'):t('Connect this computer','连接这台电脑')}>
              <InsetGroup>
                {window.synbeatDesktop ? selected.kind==='codex' ? <NativeRuntimeSetup authorized={authorized} checkingAccess={checking} onRegistered={refresh}/> : <ClaudeSetup authorized={authorized} checkingAccess={checking} onRegistered={refresh}/> :
                  <p className="m-0 p-4 text-sm">{t('Open Connectors in the Windows or macOS app to connect this tool.','请在 Windows 或 macOS 客户端的连接器中添加此工具。')}</p>}
              </InsetGroup>
            </Section>
            {authorized&&here&&window.synbeatDesktop&&<Section title={t('Local projects','本机项目')}>
              <InsetGroup>
                <div className="flex items-center gap-4 p-4">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="text-sm font-medium">{t('Discover '+selected.name+' projects and sessions','发现 '+selected.name+' 项目和会话')}</div>
                    <p className="m-0 text-xs leading-relaxed text-muted-foreground">{t('Select a project in your private chats to use it with this connection only. Other tools and devices get no access.','选择项目后，仅此连接可在你的私聊中使用该目录。不会共享给其他工具或设备。')}</p>
                    {failedId==='projects'&&<p role="alert" className="text-xs text-destructive">{t('Check the local account and try again.','请检查本机工具账号后重试。')}</p>}
                  </div>
                  <Checkbox aria-label={t('Discover local projects','发现本机项目')} disabled={busy} checked={Boolean(access?.approvals.find(a=>a.id===here.id)?.projects)}
                    onCheckedChange={value=>{
                      setBusy(true);setFailedId('')
                      void api.nativeProjectAccess(here.id,selected.kind,value===true).then(refresh).catch(()=>setFailedId('projects')).finally(()=>setBusy(false))
                    }}/>
                </div>
              </InsetGroup>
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

type NativeFolder=AgentDeviceWorkspaceGrant & {location?:string}
export function useNativeDirectory(agent:Agent|undefined,session?:string,typing=false) {
  const connection=agent?.nativeRuntimeConnectionId
  const id=agent?.id
  const sessionKey=(sid?:string)=>JSON.stringify([id,sid,connection,agent?.nativeRuntimeRevision])
  const key=sessionKey(session)
  const [selected,setSelected]=useState<{key:string;grant:NativeFolder}>()
  const [linked,setLinked]=useState<{key:string;mode:'resume'|'fork'}>()
  const grant=selected?.key===key?selected.grant:undefined
  const [opened,setOpened]=useState('')
  const open=opened===key
  const setOpen=(show:boolean)=>setOpened(show?key:'')
  const warm=useRef<((publish:boolean)=>void)|undefined>(undefined)
  useEffect(()=>{
    if(!id||!session||!connection||!grant||agent?.nativeRuntimeRevision==null)return
    const controller=new AbortController()
    const revision=agent.nativeRuntimeRevision
    let last=-Infinity
    warm.current=(publish)=>{
      if(publish&&performance.now()-last<10000)return
      if(publish)last=performance.now()
      void api.warmNativeRuntime(id,session,connection,revision,grant.id,controller.signal,publish).catch(()=>{})
    }
    warm.current(typing)
    return ()=>{warm.current=undefined;controller.abort()}
  },[key,grant?.id])
  // Only observe the transition from empty to nonempty. No draft is sent.
  useEffect(()=>{if(typing)warm.current?.(true)},[typing])
  const storageKey='synbeat.native.folder:'+key
  const choosing=useRef(0)
  const [refresh,reload]=useState(0)
  const [checking,setChecking]=useState('')
  useEffect(()=>{
    setOpen(false)
    setSelected(old=>old?.key===key?old:undefined)
    setLinked(old=>old?.key===key?old:undefined)
    if(!connection||!id||!session)return
    const recheck=()=>reload(value=>value+1)
    const off=window.synbeatDesktop?.onExecutionStageChanged?.(recheck)
    window.addEventListener('focus',recheck)
    return ()=>{off?.();window.removeEventListener('focus',recheck)}
  },[key])
  useEffect(()=>{
    if(!window.synbeatDesktop||!connection||!session||!id)return
    const controller=new AbortController()
    const signal=controller.signal,choice=choosing.current
    const current=()=>!signal.aborted&&choice===choosing.current
    const restore=async()=>{
      const saved=sessionStorage.getItem(storageKey)
      const history=await api.nativeFolderHistory(id,signal)
      if(!current())return
      const last=history.items.find(v=>v.sessionId===session)
      // A saved preference may never override a recorded workspace or device.
      if(last&&last.connectionId!==connection)return
      if(last?.historyMode)setLinked({key,mode:last.historyMode})
      const project=last?.workspaceRef??sessionStorage.getItem(storageKey+':project')
      if(project?.startsWith('native-project:')){
        if(!project.startsWith('native-project:'+connection+':')||agent?.nativeRuntimeRevision==null)return
        return api.nativeProjects(id,connection,agent.nativeRuntimeRevision,'restore',project.split(':').at(-1),signal)
      }
      if(!saved&&!last)return
      const device=await connectedWorkspaces(id,signal,true)
      if(!device.connected||!current())return
      let cursor:string|undefined
      do{
        const page=await api.agentDeviceWorkspaces(id,signal,cursor)
        const match=page.items.find(g=>g.agent_id===id&&g.device_id===device.node_id&&g.online&&g.usable!==false&&
          (last?g.workspace_id===last.workspaceRef&&g.device_id===last.nodeId:g.id===saved))
        if(match){
          const location=device.items.find(w=>w.id===match.workspace_id)?.location
          return {...match,location}
        }
        if(!page.next_cursor||page.next_cursor===cursor)return
        cursor=page.next_cursor
      }while(current())
    }
    setChecking(key)
    void restore().then(found=>{
      if(current())setSelected(found?{key,grant:found}:undefined)
    }).catch(()=>{if(current())setSelected(undefined)})
      .finally(()=>{if(!signal.aborted)setChecking('')})
    return ()=>controller.abort()
  },[key,refresh])
  return {key,open,setOpen,grant,rememberedGrant:(sid:string)=>sessionStorage.getItem('synbeat.native.folder:'+sessionKey(sid)),restoring:checking===key&&!grant,historyMode:linked?.key===key?linked.mode:undefined,choose:(grant:NativeFolder,sid:string,mode?:'resume'|'fork')=>{
    choosing.current++
    setChecking('')
    const targetKey=sessionKey(sid)
    sessionStorage.setItem('synbeat.native.folder:'+targetKey,grant.id)
    const projectKey='synbeat.native.folder:'+targetKey+':project'
    if(grant.workspace_id.startsWith('native-project:'))sessionStorage.setItem(projectKey,grant.workspace_id)
    else sessionStorage.removeItem(projectKey)
    setSelected({key:targetKey,grant})
    if(mode)setLinked({key:targetKey,mode})
    setOpen(false)
  }}
}

export function NativeDirectoryDialog({agent,session,control,onPermissions,owned,switchFolder,locked,onCancel}:{onCancel?:()=>void;locked:boolean;switchFolder:(grant:NativeFolder)=>Promise<void>;owned:boolean;agent:Agent; session:string;control:ReturnType<typeof useNativeDirectory>;onPermissions:()=>void}) {
  const [items,setItems]=useState<NativeFolder[]>([])
  const [choice,setChoice]=useState(control.grant?.workspace_id.startsWith('native-project:')?'project:'+control.grant.workspace_id.split(':').at(-1):control.grant?.id??'')
  const [deviceId,setDeviceId]=useState('')
  const shared=useSharedFolders(owned?agent.id:undefined)
  const available=[...items,...shared.filter(g=>!items.some(i=>i.device_id===g.device_id&&i.workspace_id===g.workspace_id&&i.usable!==false))]
  const [catalog,setCatalog]=useState<import('@synbeat/types').NativeProjectList>()
  const [catalogFailed,setCatalogFailed]=useState(false)
  const [projectLoading,setProjectLoading]=useState(false)
  useEffect(()=>{
    if(!owned||!agent.nativeRuntimeConnectionId||agent.nativeRuntimeRevision==null)return
    const controller=new AbortController()
    setProjectLoading(true)
    void api.nativeProjects(agent.id,agent.nativeRuntimeConnectionId,agent.nativeRuntimeRevision,'list',undefined,controller.signal)
      .then(list=>{if(!controller.signal.aborted)setCatalog(list)}).catch(()=>{if(!controller.signal.aborted)setCatalogFailed(true)})
      .finally(()=>{if(!controller.signal.aborted)setProjectLoading(false)})
    return ()=>controller.abort()
  },[owned,agent.id,agent.nativeRuntimeConnectionId,agent.nativeRuntimeRevision])
  // Do not offer a second grant for a folder already usable by this agent on
  // this device. Keep previously linked projects reachable under their own scope.
  const projects=(catalog?.projects??[]).filter(p=>p.previouslySelected||!items.some(g=>
    g.device_id===deviceId&&g.online&&g.usable!==false&&g.location===p.location))
  const project=projects.find(p=>'project:'+p.id===choice)
  const target=available.find(g=>g.id===choice)
  const [saving,setSaving]=useState(false)
  const [error,setError]=useState('')
  const [selectionError,setSelectionError]=useState('')
  const apply=async()=>{
    if((!target&&!project)||saving||locked)return
    setSaving(true);setSelectionError('')
    try{
      if(project){
        const grant=await api.nativeProjects(agent.id,agent.nativeRuntimeConnectionId!,agent.nativeRuntimeRevision!,'select',project.id)
        await switchFolder(grant)
        return
      }
      if(!target)return
      const grant=await selectFolder(agent.id,target)
      await switchFolder({...grant,location:target.location})
    }
    catch(e){setSelectionError((e as Error).message)}
    finally{setSaving(false)}
  }
  const [loading,setLoading]=useState(true)
  useEffect(()=>{
    const controller=new AbortController(),signal=controller.signal
    void (async()=>{
      const [binding,device,tasks]=await Promise.all([api.agentRuntimeBinding(agent.id,signal),connectedWorkspaces(agent.id,signal,true),api.localNativeTasks(agent.id,session,signal)])
      if(!binding.connection||binding.connection.revokedAt||binding.connection.id!==agent.nativeRuntimeConnectionId||binding.connection.host.nodeId!==device.node_id||!device.connected)
        throw Error(t('Open this chat on the connected computer and check its connection.','请在绑定的电脑上打开私聊，并检查连接器状态。'))
      if(tasks.items.some(row=>['queued','running','cancelling','unknown'].includes(row.task.state)))throw Error(t('Finish or review the current task first.','请先结束当前任务或核对待确认的结果。'))
      setDeviceId(device.node_id||'')
      const rows:AgentDeviceWorkspaceGrant[]=[]
      let after:string|undefined
      do {
        const page=await api.agentDeviceWorkspaces(agent.id,signal,after)
        rows.push(...page.items.filter(g=>g.agent_id===agent.id))
        if(after&&page.next_cursor&&after>=page.next_cursor)throw Error(t('Refresh and retry.','请刷新后重试。'))
        after=page.next_cursor||undefined
      }while(after&&!signal.aborted)
      if(!signal.aborted)setItems(rows.map(g=>({...g,location:g.device_id===device.node_id?device.items.find(w=>w.id===g.workspace_id)?.location:undefined})))
    })().catch(e=>{if(!signal.aborted)setError(e.message)}).finally(()=>{if(!signal.aborted)setLoading(false)})
    return ()=>controller.abort()
  },[agent.id,agent.nativeRuntimeConnectionId,session])
  return <EnvironmentPicker
    description={runtimeName(agent)+' · '+t('Changing folders opens a separate chat. Return to a folder to resume its last chat.','切换目录会打开独立会话。切回用过的目录时，恢复该目录最近的会话。')}
    choice={choice} grants={available} device={deviceId} onChange={value=>{setChoice(value);setSelectionError('')}} busy={saving} blocked={locked||loading||saving||!!error}
    options={projects.length?<optgroup label={runtimeName(agent)+t(' projects',' 项目')}>{projects.map(p=><option key={p.id} value={'project:'+p.id}>{p.name}{projects.some(other=>other.id!==p.id&&other.name===p.name)?' · '+p.location:''}{p.directoryOnly?t(' · Folder only',' · 仅目录'):''}</option>)}</optgroup>:undefined}
    grantLabel={projects.length?t('Authorized folders','已授权目录'):undefined}
    ready={!error&&(!!project||!!target&&target.device_id===deviceId&&target.online&&target.usable!==false)}
    onUse={()=>void apply()} onClose={()=>{onCancel?.();control.setOpen(false)}} onPermissions={onPermissions} error={error||selectionError}>
    {locked&&<p role="status">{t('Finish or review the current task before switching folders.','请先结束或核对当前任务，再切换目录。')}</p>}
    {loading&&<p role="status">{t('Checking permissions…','正在核对授权…')}</p>}
    {projectLoading&&<p role="status" className="text-xs text-muted-foreground">{t('Looking for recent projects…','正在查找近期项目…')}</p>}
    {catalog?.runtimeOverlap&&<p role="status" className="text-xs text-muted-foreground">{t('Projects containing the running SynBeat app are hidden. Run SynBeat from outside the project.','包含当前 SynBeat 运行文件的项目已隐藏。请从项目外启动 SynBeat。')}</p>}
    {catalogFailed&&<p className="text-xs text-muted-foreground">{t('Could not read local projects. Check the tool in Connectors.','无法读取本机项目，请在连接器检查该工具。')}</p>}
    {project?.directoryOnly&&<p className="text-xs text-muted-foreground">{t('Claude Code has no saved transcripts here. You can start a new chat.','Claude Code 在此目录没有保存会话文件，仍可以新建聊天。')}</p>}
    {project&&<div className="space-y-1 text-xs text-muted-foreground"><p className="break-all">{project.location}</p><p>{t('Only this '+runtimeName(agent)+' connection can use the folder in your private chats.','仅此 '+runtimeName(agent)+' 连接可在你的私聊中使用该目录。')}</p></div>}
    {!projectLoading&&!projects.length&&!loading&&!error&&!available.length&&<p className="text-xs text-muted-foreground">{t('No authorized folders on this computer.','此电脑暂无已授权目录。')}</p>}
    {target?.location&&<p className="break-all text-xs text-muted-foreground">{target.location}</p>}
  </EnvironmentPicker>
}
