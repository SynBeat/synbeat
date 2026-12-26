import { localText, currentLanguage } from '../../language'
import { PanelVisibility } from './visibility'
import { FileText, FolderOpen, Info, Plus, X, LoaderCircle, Bot, ChevronRight, ChevronDown } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useSidePanel, type Builtin } from './context'
import { ConversationFiles } from '../ConversationFiles'
import { ChatMarkdown } from '../chat/ChatMarkdown'
import { cn } from '../../lib/utils'

export function SidePanelWorkspace({renderBuiltin}:{renderBuiltin:(kind:Builtin)=>ReactNode}){
 const panel=useSidePanel()!
 const [treeOpen,setTreeOpen]=useState(true)
 const tabList = useRef<HTMLDivElement>(null)
 useEffect(() => {
   const list = tabList.current
   const active = list?.querySelector('[aria-selected="true"]')?.parentElement
   if (!list || !active) return
   const bounds = list.getBoundingClientRect()
   const tab = active.getBoundingClientRect()
   if (tab.left < bounds.left) list.scrollLeft += tab.left - bounds.left
   else if (tab.right > bounds.right) list.scrollLeft += tab.right - bounds.right
 }, [panel.active])
 const activeFile=panel.tabs.find(tab=>tab.id===panel.active&&tab.kind==='file') as Extract<import('./context').PanelTab,{kind:'file'}>|undefined
 useEffect(()=>{if(window.matchMedia('(max-width: 760px)').matches)setTreeOpen(false)},[activeFile?.id])
 // A project preview can keep the original tree mounted alongside it. Preserve
 // expanded directories and avoid a second trip to the execution device.
 const projectTree=treeOpen && activeFile?.props.project && panel.tabs.find(tab=>tab.kind==='files')
 const treeClass='w-[190px] shrink-0 overflow-y-auto border-l border-border p-2 max-[760px]:absolute max-[760px]:inset-y-0 max-[760px]:right-0 max-[760px]:z-10 max-[760px]:w-[240px] max-[760px]:max-w-full max-[760px]:bg-card max-[760px]:shadow-lg'
 const start=<section className="p-4" data-testid="panel-new-tab">
   <h3 className="mb-3 text-sm font-semibold">{localText("Current chat", "当前会话")}</h3>
   <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
     {([['files',localText("Files", "文件"),localText("Browse, preview, or reference files in chat", "浏览文件、预览或引用到对话"),FolderOpen],['details',localText("Details", "详情"),localText("View chat details and settings", "查看会话资料与设置"),Info]] as const).map(([kind,title,description,Icon])=>
       <button key={kind} className="flex w-full items-center gap-3 px-3 py-3 text-left hover:bg-secondary/60" onClick={()=>panel.builtin(kind)}>
         <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-secondary"><Icon className="size-4" /></span>
         <span className="min-w-0 flex-1"><span className="block text-sm font-medium">{title}</span><span className="block text-xs leading-relaxed text-muted-foreground">{description}</span></span>
         <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
       </button>)}
   </div>
 </section>
 return <div className="flex min-h-0 flex-1 flex-col" data-testid="panel-workspace">
  <div className="flex min-h-11 shrink-0 items-center gap-1 border-b border-border bg-secondary/25 px-2">
   <div ref={tabList} role="tablist" aria-label={localText("Side panel tabs", "右侧标签页")} className="flex min-w-0 flex-1 gap-1 overflow-x-auto">{panel.tabs.map(tab=><div key={tab.id} className={cn('flex max-w-[160px] shrink-0 items-center rounded-lg border border-transparent',panel.active===tab.id?'border-border bg-card shadow-sm':'text-muted-foreground hover:bg-secondary')}>
    <button role="tab" aria-selected={panel.active===tab.id} tabIndex={panel.active===tab.id?0:-1}
      onKeyDown={event=>{
        const keys = ['ArrowLeft','ArrowRight','Home','End']
        if (!keys.includes(event.key)) return
        event.preventDefault()
        const index = panel.tabs.indexOf(tab)
        const count = panel.tabs.length
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? count-1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + count) % count
        panel.select(panel.tabs[next].id)
        tabList.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
      }} title={tab.title} className="flex min-w-0 items-center gap-1.5 py-2 pl-2.5 pr-1 text-xs" onClick={()=>panel.select(tab.id)}>{tab.kind==='task'&&tab.block.state==='running'?<LoaderCircle className="size-3.5 shrink-0 animate-spin"/>:tab.kind==='task'?<Bot className="size-3.5 shrink-0"/>:tab.kind==='file'?<FileText className="size-3.5 shrink-0"/>:null}<span className="truncate">{tab.title}</span></button>
    <button aria-label={(currentLanguage() === 'en' ? `Close tab ${tab.title}` : `关闭标签 ${tab.title}`)} title={tab.kind === 'task' ? localText("Close view and keep task running", "关闭查看，不停止任务") : localText("Close tab", "关闭标签")} className="mr-0.5 grid size-7 shrink-0 place-items-center rounded-md hover:bg-muted" onClick={()=>panel.close(tab.id)}><X className="size-3"/></button>
   </div>)}</div>
   {activeFile && <button type="button" aria-label={treeOpen?localText("Collapse file tree", "收起文件树"):localText("Expand file tree", "展开文件树")} title={treeOpen?localText("Collapse file tree", "收起文件树"):localText("Expand file tree", "展开文件树")} aria-expanded={treeOpen} className={cn('grid size-9 shrink-0 place-items-center rounded-lg hover:bg-secondary',treeOpen && 'bg-secondary')} onClick={()=>setTreeOpen(value=>!value)}><FolderOpen className="size-4"/></button>}
   <button className="grid size-9 shrink-0 place-items-center rounded-lg hover:bg-secondary" aria-label={localText("New tab", "新标签页")} onClick={()=>panel.builtin('new')}><Plus className="size-4"/></button>
   {panel.tabs.length>3&&<details className="relative"><summary aria-label={localText("All tabs", "所有标签页")} className="cursor-pointer list-none rounded p-1.5"><ChevronDown className="size-4"/></summary><div className="absolute right-0 top-8 z-20 w-52 rounded-lg border border-border bg-card p-1 shadow-lg">{panel.tabs.map(tab=><button key={tab.id} className="block w-full truncate rounded p-2 text-left text-xs hover:bg-secondary" onClick={e=>{panel.select(tab.id);e.currentTarget.closest('details')?.removeAttribute('open')}}>{tab.title}</button>)}</div></details>}
  </div>
  <div className="relative flex min-h-0 flex-1">
  <div className={cn('flex min-w-0 flex-1',!projectTree && 'flex-col')}>
  {!panel.tabs.length&&start}
  {panel.tabs.map(tab=><div key={tab.id} role={tab===projectTree?'complementary':'tabpanel'} aria-label={tab===projectTree?localText('File directory','文件目录'):tab.title}
    className={tab===projectTree?cn(treeClass,'order-last flex min-h-0 flex-col p-0'):cn('min-h-0 flex-1 overflow-y-auto',panel.active===tab.id?'flex flex-col':'hidden')}>
   <PanelVisibility visible={panel.active===tab.id||tab===projectTree}>{tab.kind==='new'?start:tab.kind==='file'?<div className="p-3.5"><FileTab tab={tab}/></div>:tab.kind==='task'?<TaskDetails tab={tab}/>:renderBuiltin(tab.kind)}</PanelVisibility>
  </div>)}
  </div>
  {activeFile && treeOpen && !projectTree && <aside aria-label={localText("File directory", "文件目录")} className={treeClass}><ConversationFiles key={JSON.stringify([activeFile.props.workspaceId,activeFile.props.sessionId||''])} {...activeFile.props} title={activeFile.props.locationLabel || localText("Files", "文件")} treeOnly /></aside>}
  </div>
 </div>
}
function TaskDetails({tab}:{tab:Extract<import('./context').PanelTab,{kind:'task'}>}){
 let task=tab.block.input;try{const input=JSON.parse(task);task=input.task||task}catch{}
 return <div className="space-y-4 p-4"><div><h3 className="text-sm font-semibold">{tab.title}</h3><p className="mt-1 text-xs text-muted-foreground">{tab.block.state==='running'?localText("Running", "正在执行"):tab.block.state==='success'?localText("Completed", "已完成"):localText("Stopped or failed", "已停止或失败")} {localText("· Temporary subtask", "· 临时子任务")}</p></div><details><summary className="cursor-pointer text-xs text-muted-foreground">{localText("Task description", "任务说明")}</summary><p className="mt-2 whitespace-pre-wrap text-xs leading-6">{task}</p></details><div className="border-t border-border pt-3"><ChatMarkdown>{tab.block.result||localText("Waiting for subagent output…", "等待子智能体输出…")}</ChatMarkdown></div></div>
}

function FileTab({tab}:{tab:Extract<import('./context').PanelTab,{kind:'file'}>}) {
 const panel=useSidePanel()!
 const dirty=useCallback((value:boolean)=>panel.dirty(tab.id,value),[panel.dirty,tab.id])
 return <ConversationFiles {...tab.props} initialFile={tab.entry} onDirtyChange={dirty}/>
}
