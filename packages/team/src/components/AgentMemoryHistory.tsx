import { useMessages } from '../messages.i18n'
import {useEffect,useState} from 'react'
import {api} from '../api'
import {Button} from './ui/button'

type Version=Awaited<ReturnType<typeof api.agentMemoryVersions>>['items'][number]
export function AgentMemoryHistory({agentId,currentVersion,disabled,onRestore}:{agentId:string;currentVersion:number;disabled:boolean;onRestore:(version:number)=>void}) {
  const tr = useMessages()
  const [open,setOpen]=useState(false),[items,setItems]=useState<Version[]>([]),[before,setBefore]=useState<number>(),[next,setNext]=useState<number|null>(null)
  const [selected,setSelected]=useState<Version|null>(null),[loading,setLoading]=useState(false),[error,setError]=useState(''),[retry,setRetry]=useState(0)
  useEffect(()=>{
    if(!open)return
    const controller=new AbortController();setLoading(true);setError('')
    void api.agentMemoryVersions(agentId,before,controller.signal).then(page=>{
      if(controller.signal.aborted)return
      setItems(previous=>before?[...previous.filter(row=>!page.items.some(item=>item.version===row.version)),...page.items]:page.items)
      setNext(page.next_before)
    }).catch(reason=>{if(!controller.signal.aborted)setError(reason instanceof Error?reason.message:tr('uiCouldNotLoadHistory'))})
      .finally(()=>{if(!controller.signal.aborted)setLoading(false)})
    return()=>controller.abort()
  },[agentId,before,open,retry])
  return <details className="min-h-0 shrink-0 rounded border border-border p-2 text-xs" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer py-1">{tr('uiVersionHistoryHeading', {version: currentVersion})}</summary>
    {open&&<div className="max-h-[40dvh] space-y-2 overflow-y-auto pt-2">
      <p className="text-muted-foreground">{tr('uiPreviewAVersionBeforeRestoringItHistory')}</p>
      {items.map(row=><button type="button" key={row.version} aria-pressed={selected?.version===row.version} className={`block w-full rounded px-2 py-1.5 text-left ${selected?.version===row.version?'bg-primary/10':'hover:bg-secondary'}`} onClick={()=>setSelected(row)}>
        {tr('uiVersionAt', {version: row.version})} {new Date(row.created_at).toLocaleString()} {row.version===currentVersion?tr('uiCurrent'):''}
      </button>)}
      {loading&&<p role="status">{tr('uiLoadingHistory')}</p>}
      {error&&<p role="alert" className="text-destructive">{error}<button className="ml-2 underline" onClick={()=>setRetry(value=>value+1)}>{tr('uiRetry')}</button></p>}
      {!loading&&!error&&!items.length&&<p>{tr('uiNoEarlierVersions')}</p>}
      {!loading&&!error&&next!==null&&<Button size="sm" variant="ghost" onClick={()=>setBefore(next)}>{tr('uiOlderVersions')}</Button>}
      {selected&&<div className="space-y-2 border-t border-border pt-2"><strong>{tr('uiVersion')} {selected.version} {tr('uiPreview')}</strong><pre className="whitespace-pre-wrap break-words font-sans">{selected.content||tr('uiEmptyMemory')}</pre><Button size="sm" disabled={disabled||selected.version===currentVersion} onClick={()=>onRestore(selected.version)}>{tr('uiRestoreThisVersion')}</Button></div>}
    </div>}
  </details>
}
