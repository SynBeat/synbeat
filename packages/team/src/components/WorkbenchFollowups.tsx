import { currentLanguage } from '../language'
import { useMessages } from '../messages.i18n'
import { useWorkbenchRefresh } from './WorkbenchPanel'
import { useEffect, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { cn } from '../lib/utils'
import { api, type Agent, type FollowupItem, type FollowupList } from '../api'
import { Button } from './ui/button'
import { stopRoomTask } from '../roomTaskActions'

const active = new Set(['pending', 'queued', 'checking', 'attention'])
function localizedLabels(tr: ReturnType<typeof useMessages>) {
  const labels: Record<string, string> = { pending: tr('followPending'), queued: tr('followQueued'), checking: tr('followChecking'), attention: tr('followNeedsYou'), completed: tr('followDone'), cancelled: tr('followCancelled'), failed: tr('followFailed'), interrupted: tr('followInterrupted'), expired: tr('followExpired') }
  const explanation=(value:string)=>({work_completed:tr('followWorkDone'),work_cancelled:tr('followWorkCancelled'),execution_unavailable:tr('followWaiting'),followup_daily_limit:tr('followLimit'),followups_disabled:tr('followDisabled'),schedule_expired:tr('followPast'),authorization_changed:tr('followAuth'),authorization_revoked:tr('followRevoked'),followup_result_missing:tr('followMissing'),runtime_failed:tr('followRuntime'),schedule_disabled:tr('followStopped')} as Record<string,string>)[value]||value
  return { labels, explanation }
}

function localTime(value: string) { const date = new Date(value); return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16) }
export function WorkbenchFollowups({ roomId, agentId, sessionId, agents, visible, onSource }: { roomId?: string; agentId?: string; sessionId?: string; agents: Agent[]; visible: boolean; onSource: (id: string) => void }) {
  const tr = useMessages()
  const { labels, explanation } = localizedLabels(tr)
  const workbenchRefresh = useWorkbenchRefresh()
  const [data, setData] = useState<FollowupList | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0), [editing, setEditing] = useState<string | null>(null), [time, setTime] = useState('')
  const [editingVersion,setEditingVersion]=useState<number|undefined>()
  const [selected,setSelected]=useState<string|null>(null)
  useEffect(()=>{setSelected(null);setEditing(null)},[roomId,agentId,sessionId])
  useEffect(() => {
    if (!visible) return
    if (!roomId && (!agentId || !sessionId)) { setData({ items: [] }); return }
    let disposed = false, fetching = false
    const load = async () => {
      if (fetching || document.hidden) return
      fetching = true
      try { const next = await (roomId ? api.followups(roomId) : api.privateFollowups(agentId!, sessionId!)); if (!disposed) { setData(next); setError('') } }
      catch (reason) { if (!disposed) setError(reason instanceof Error ? reason.message : String(reason)) }
      finally { fetching = false }
    }
    void load(); const timer = setInterval(() => void load(), 5000)
    return () => { disposed = true; clearInterval(timer) }
  }, [roomId, agentId, sessionId, visible, revision, workbenchRefresh])
  const act = async (action: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true); setError('')
    try { await action(); setEditing(null); setRevision(value => value + 1) }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { setBusy(false) }
  }
  const update = (id: string, body: { action?: 'cancel'; due_at?: string }) => {
    const version=body.due_at!==undefined&&editing===id?editingVersion:data?.items.find(item=>item.id===id)?.version,payload={...body,...(version!==undefined?{version}:{})}
    return roomId ? api.updateFollowup(roomId, id, payload) : api.updatePrivateFollowup(agentId!, sessionId!, id, payload)
  }
  const stop=(item:FollowupItem)=>{
    if(item.status==='checking'&&item.job_id){
      if(roomId)return stopRoomTask(roomId,item.job_id,item.storage_backend==='postgres')
      if(item.storage_backend==='postgres'&&agentId&&sessionId)return api.controlPrivateTask(agentId,sessionId,item.job_id,{type:'cancel',request_id:crypto.randomUUID()})
    }
    return update(item.id,{action:'cancel'})
  }
  const row = (item: FollowupItem) => {
    let waiting = ''
    try { const reason = JSON.parse(item.waiting_reason || '{}').waiting_reason; waiting = ({ device_offline: tr('uiWaitingForDeviceToComeOnline'), device_busy: tr('uiWaitingForDeviceToBecomeAvailable') } as Record<string, string>)[reason] || '' } catch { /* optional progress */ }
    const expanded=selected===item.id
    const needsAttention=['attention','failed','interrupted'].includes(item.status)
    const scheduled=['pending','queued','checking'].includes(item.status)
    return <section key={item.id} className="py-3 first:pt-0">
      <button type="button" className="flex min-h-11 w-full items-start gap-2 text-left" aria-expanded={expanded} aria-controls={`followup-details-${item.id}`} aria-label={`${tr('uiViewFollowUp')}${item.title}`} onClick={()=>{setSelected(expanded?null:item.id);setEditing(null)}}>
        <span aria-hidden="true" className={cn('mt-1.5 size-1.5 shrink-0 rounded-full',needsAttention?'bg-amber-600 dark:bg-amber-400':scheduled?'bg-teal-600 dark:bg-teal-400':'bg-muted-foreground/40')} />
        <span className="min-w-0 flex-1">
          <strong className="block break-words text-xs font-medium">{item.title}</strong>
          <span className={cn('mt-1 block text-[11px]',needsAttention?'text-amber-700 dark:text-amber-400':'text-muted-foreground')}>{waiting || labels[item.status] || item.status} · {agents.find(agent => agent.id === item.agent_id)?.name || tr('uiOriginalAgent')}</span>
          <span className="mt-1 block text-[10px] text-muted-foreground">{new Date(item.due_at).toLocaleString(currentLanguage(),{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})} {tr('uiCheck')}</span>
        </span>
        <ChevronDown aria-hidden="true" className={cn('mt-1 size-3.5 shrink-0 text-muted-foreground transition-transform',expanded&&'rotate-180')} />
      </button>
      {expanded && <div id={`followup-details-${item.id}`} className="mt-3 pl-3.5">
      <p className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-muted-foreground">{item.instructions}</p>
      {item.work && <p className="mt-1 text-[11px] text-muted-foreground">{tr('uiLinkedTask')}{item.work.title}</p>}
      {item.result && <p className="mt-2 whitespace-pre-wrap break-words text-xs text-muted-foreground">{explanation(item.result)}</p>}
      <div className="mt-2 flex flex-wrap gap-1">
        {item.source_message_id && <Button variant="ghost" size="sm" onClick={() => onSource(item.source_message_id!)}>{tr('uiViewSource')}</Button>}
        {item.can_manage && item.status === 'pending' && <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setEditing(item.id); setEditingVersion(item.version); setTime(localTime(item.due_at)) }}>{tr('uiReschedule')}</Button>}
        {item.can_manage && active.has(item.status) && <Button variant="ghost" size="sm" disabled={busy} onClick={() => void act(() => stop(item))}>{item.status === 'checking' ? tr('uiStopCheck') : tr('uiCancelFollowUp')}</Button>}
      </div>
      {item.status === 'checking' && <p className="mt-1 text-[11px] text-muted-foreground">{tr('uiStoppingWillNotUndoCompletedActions')}</p>}
      {editing === item.id && <form className="mt-2 flex flex-wrap gap-2" onSubmit={event => { event.preventDefault(); if (time) void act(() => update(item.id, { due_at: new Date(time).toISOString() })) }}>
        <label className="text-xs">{tr('uiCheckTimeLocal')}<input className="mt-1 block rounded border bg-background p-2 text-xs" type="datetime-local" required value={time} max={localTime(item.expires_at)} onChange={event => setTime(event.target.value)} /></label>
        <Button type="submit" size="sm" disabled={busy}>{tr('uiSave')}</Button><Button type="button" variant="ghost" size="sm" onClick={() => setEditing(null)}>{tr('uiBack')}</Button>
      </form>}
      </div>}
    </section>
  }
  return <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3" data-testid="workbench-followups">
    <h3 className="text-xs font-medium">{tr('uiFollowUpsOnAssignedTasks')}</h3>
    <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{tr('uiTheAgentChecksProgressAtTheAgreed')}</p>
    {data?.enabled === false && <p className="mt-2 text-[11px] text-amber-700 dark:text-amber-400">{tr('uiFollowUpsAreOffForThisAgent')}</p>}
    {error && <p role="alert" className="my-2 text-xs text-destructive">{error}</p>}
    {!data && !error && <p className="py-8 text-center text-xs text-muted-foreground">{tr('uiLoadingFollowUps')}</p>}
    {data && !data.items.some(item => active.has(item.status)) && <p className="py-8 text-center text-xs text-muted-foreground">{tr('uiNoPendingFollowUpsWhenAssigningWork')}</p>}
    <div className="mt-3 divide-y divide-border/60">{data?.items.filter(item => active.has(item.status)).map(row)}</div>
    {data?.items.some(item => !active.has(item.status)) && <details className="mt-4"><summary className="min-h-11 cursor-pointer py-3 text-xs text-muted-foreground">{tr('uiClosed')} {data.items.filter(item => !active.has(item.status)).length}</summary><div className="divide-y divide-border/60">{data.items.filter(item => !active.has(item.status)).map(row)}</div></details>}
  </div>
}
