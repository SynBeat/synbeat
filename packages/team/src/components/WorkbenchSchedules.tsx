import { currentLanguage } from '../language'
import { useMessages } from '../messages.i18n'
import { useWorkbenchRefresh } from './WorkbenchPanel'
import { RunUsage } from './RunUsage'
import { useCallback, useEffect, useRef, useState } from 'react'
import { CalendarClock, ChevronDown, LoaderCircle, Pause, Pencil, Play, Plus, Trash2 } from 'lucide-react'
import { api, type Agent, type Room, type Schedule, type ScheduleRun } from '../api'
import { cn } from '../lib/utils'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog'
import { ScheduleDialog } from './ScheduleDialog'
import { ChatMarkdown } from './chat/ChatMarkdown'

const dateLabel = (value: string | null, timezone?: string) => value ? new Date(value).toLocaleString(currentLanguage(), { timeZone: timezone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'
function localizedLabels(tr: ReturnType<typeof useMessages>) {
  const statusLabels: Record<ScheduleRun['status'], string> = { queued: tr('scheduleQueued'), running: tr('scheduleRunning'), completed: tr('scheduleDone'), failed: tr('scheduleFailed'), cancelled: tr('scheduleStopped'), interrupted: tr('scheduleInterrupted'), skipped: tr('scheduleSkipped') }
  const scheduleError=(error:string)=>({authorization_changed:tr('scheduleAuth'),schedule_expired:tr('scheduleEnded'),
    execution_unavailable:tr('scheduleUnavailable'),schedule_disabled:tr('scheduleDisabled'),
    schedule_result_missing:tr('scheduleMissing'),runtime_failed:tr('scheduleRuntime'),
    prepare_failed:tr('schedulePrepare'),mcp_network_required:tr('scheduleMcp'),authorization_revoked:tr('scheduleRevoked')} as Record<string,string>)[error]||error
  const frequency = (cron: string) => ({ '0 * * * *': tr('everyHour'), '0 9 * * *': tr('everyDay'), '0 9 * * 1': tr('everyMonday'), '0 9 1 * *': tr('everyMonth') }[cron] || tr('customCron', { cron }))
  return { statusLabels, scheduleError, frequency }
}

export function WorkbenchSchedules({ room, agent, agents, visible, sessionId, onJumpToRun, canJumpToRun }: {
  room?: Room; agent?: Agent; agents: Agent[]; visible: boolean; sessionId?: string
  onJumpToRun?: (runId: string, agentId: string) => void
  canJumpToRun?: (runId: string, agentId: string) => boolean
}) {
  const tr = useMessages()
  const { statusLabels, scheduleError, frequency } = localizedLabels(tr)
  const revision = useWorkbenchRefresh()
  const [items, setItems] = useState<Schedule[]>([])
  const loadVersion = useRef(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<Schedule | 'new' | null>(null)
  const [deleting, setDeleting] = useState<Schedule | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const load = useCallback(async () => {
    const version = ++loadVersion.current
    const data = await api.schedules(room ? { room_id: room.id } : { agent_id: agent!.id })
    if (version === loadVersion.current) { setItems(data.items); setError(''); setLoading(false) }
  }, [room?.id, agent?.id])
  useEffect(() => {
    if (!visible) return
    let disposed = false, fetching = false
    const refresh = async () => {
      if (fetching) return
      fetching = true
      const version = ++loadVersion.current
      try { const data = await api.schedules(room ? { room_id: room.id } : { agent_id: agent!.id }); if (!disposed && version === loadVersion.current) { setItems(data.items); setError('') } }
      catch (reason) { if (!disposed && version === loadVersion.current) setError(reason instanceof Error ? reason.message : String(reason)) }
      finally { fetching = false; if (!disposed && version === loadVersion.current) setLoading(false) }
    }
    void refresh()
    const timer = setInterval(() => void refresh(), 10_000)
    return () => { disposed = true; loadVersion.current++; clearInterval(timer) }
  }, [visible, room?.id, agent?.id, revision])
  const act = async (action: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true); setError('')
    try { await action(); await load() } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { setBusy(false) }
  }
  const choices = room ? agents : agent ? [agent] : []
  const editingAgent = editing && editing !== 'new' ? choices.find(item => item.id === editing.agent_id) : choices[0]
  const now = Date.now()
  const ended = items.filter(item => item.cancelled_at || (item.expires_at && Date.parse(item.expires_at) <= now))
  const endedIds = new Set(ended.map(item => item.id))
  const renderItem = (item: Schedule) => <section key={item.id} className="py-3 first:pt-0">
      <button type="button" className="flex w-full items-start gap-2 text-left" onClick={() => setSelected(current => current === item.id ? null : item.id)} aria-expanded={selected === item.id} aria-label={`${tr('uiViewSchedule')}${item.name}`}>
        <span className={cn('mt-1.5 size-1.5 shrink-0 rounded-full', item.enabled ? 'bg-teal-600 dark:bg-teal-400' : 'bg-muted-foreground/40')} /><span className="min-w-0 flex-1"><strong className="block break-words text-xs font-medium">{item.name}</strong><span className="mt-1 block text-[11px] text-muted-foreground">{frequency(item.cron_expression)} · {item.cancelled_at ? tr('uiCanceled') : item.expires_at && Date.parse(item.expires_at)<=Date.now() ? tr('uiExpired') : item.enabled ? tr('uiEnabled') : tr('uiPaused')}</span><span className="mt-1 block text-[10px] text-muted-foreground">{choices.find(agent => agent.id === item.agent_id)?.name || tr('uiOriginalAgent')} · {item.enabled ? `${tr('uiNext')}${dateLabel(item.next_run_at, item.timezone)}` : tr('uiFutureRunsPaused')}<span className="ml-1 opacity-70">{item.timezone}</span></span>{item.latest_run && <span className={cn('mt-1 block text-[10px]', ['running', 'queued'].includes(item.latest_run.status) ? 'text-teal-700 dark:text-teal-300' : ['failed', 'interrupted'].includes(item.latest_run.status) ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground')}>{tr('uiLatest')}{statusLabels[item.latest_run.status]} · {dateLabel(item.latest_run.queued_at)}</span>}</span><ChevronDown className={cn('mt-1 size-3.5 shrink-0 text-muted-foreground transition-transform', selected === item.id && 'rotate-180')} />
      </button>
      {selected === item.id && <div className="mt-3 pl-3.5">
        {item.created_by_agent && <p className="mb-2 text-[11px] text-muted-foreground">{tr('uiScheduledByAgent', {agent: item.created_by_agent})}{item.description ? `：${item.description}` : ''}</p>}
        {item.source_text && <p className="mb-2 whitespace-pre-wrap break-words text-[11px] text-muted-foreground">{tr('uiSource')}{item.source_text}</p>}
        <p className="mb-2 text-[11px] text-muted-foreground">{item.notification_mode==='changes'?tr('uiNotifyOnChangesOrWhenActionIs'):tr('uiReportAfterEveryRun')}{item.expires_at ? `${tr('uiUntil')}${dateLabel(item.expires_at,item.timezone)}` : ''}</p>
        {item.prompt && <p className="mb-2 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-muted-foreground">{item.prompt}</p>}
        {item.can_manage !== false ? <div className="mb-3 flex flex-wrap gap-1"><Button size="sm" variant="ghost" disabled={busy || Boolean(item.cancelled_at)} onClick={() => void act(() => api.toggleSchedule(item.id, item.version))}>{item.enabled ? <Pause /> : <Play />}{item.enabled ? tr('uiPause') : tr('uiOnAgentCenter')}</Button><Button size="sm" variant="ghost" disabled={busy || Boolean(item.cancelled_at) || !choices.some(agent => agent.id === item.agent_id)} onClick={() => setEditing(item)}><Pencil />{tr('uiEdit')}</Button><Button size="icon-sm" variant="ghost" className="ml-auto text-muted-foreground hover:text-destructive" aria-label={`${tr('uiDelete')}${item.name}`} disabled={busy} onClick={() => { setError(''); setDeleting(item) }}><Trash2 /></Button></div> : <p className="mb-3 text-[10px] text-muted-foreground">{tr('uiManagedByTheCreatorYouCanView')}</p>}
        <ScheduleHistory canJumpToRun={canJumpToRun} key={item.id} schedule={item} visible={visible} onJumpToRun={onJumpToRun} />
      </div>}
    </section>
  return <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3" data-testid="workbench-schedules">
    <div className="mb-3 flex items-start justify-between gap-2"><div><h3 className="text-xs font-medium">{tr('uiRunAutomaticallyOnASchedule')}</h3><p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{room ? tr('uiTasksAndRunHistoryForThisGroup') : tr('uiPersonalSchedulesForThisAgent')}{tr('uiResultsAreSentToTheCorrespondingConversation')}</p></div><Button size="sm" variant="ghost" aria-label={tr('uiNewScheduledTask')} className="h-7 shrink-0 gap-1 px-2 text-[11px]" disabled={!choices.length || busy} onClick={() => setEditing('new')}><Plus className="size-3.5" />{tr('uiNew')}</Button></div>
    {error && <p role="alert" className="mb-3 text-xs leading-relaxed text-destructive">{error}</p>}
    {loading ? <div className="flex min-h-40 items-center justify-center gap-2 text-xs text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />{tr('uiLoadingScheduledTasks')}</div> : !items.length && !error ? <div className="flex min-h-44 flex-col items-center justify-center gap-2 text-center text-muted-foreground"><CalendarClock className="size-6 opacity-60" /><p className="text-xs">{tr('uiNoScheduledTasksYet')}</p><p className="max-w-60 text-[11px] leading-relaxed">{tr('uiScheduleReportsChecksOrRecurringCleanupTo')}</p></div> : <div className="divide-y divide-border/60">{items.filter(item => !endedIds.has(item.id)).map(renderItem)}{ended.length > 0 && <details><summary className="cursor-pointer py-1 text-[11px] text-muted-foreground">{tr('uiClosed')} {ended.length}</summary>{ended.map(renderItem)}</details>}</div>}
    {editing && editingAgent && <ScheduleDialog agent={editingAgent} agents={room ? choices : undefined} rooms={room ? [room] : []} lockedRoom={room || null} sessionId={sessionId} editing={editing} onClose={() => setEditing(null)} onSaved={load} />}
    <Dialog open={Boolean(deleting)} onOpenChange={open => { if (!open && !busy) setDeleting(null) }}><DialogContent className="sm:max-w-[380px]"><DialogHeader><DialogTitle>{deleting?.storage_backend === 'postgres' ? tr('uiCancelScheduledTask') : tr('uiDeleteScheduledTaskWorkbenchSchedules')}</DialogTitle><DialogDescription>{deleting?.storage_backend === 'postgres' ? tr('uiFutureRunsAndTasksThatHaveNot') : tr('uiScheduleDeleteWarning', {name: deleting?.name ?? ''})}</DialogDescription></DialogHeader>{error && <p role="alert" className="text-xs text-destructive">{error}</p>}<DialogFooter><Button variant="secondary" disabled={busy} onClick={() => setDeleting(null)}>{tr('uiCancel')}</Button><Button variant="destructive" disabled={busy} onClick={() => void act(async () => { await api.removeSchedule(deleting!.id); setDeleting(null) })}>{deleting?.storage_backend === 'postgres' ? tr('uiConfirmCancellation') : tr('uiDeleteWorkbenchSchedules')}</Button></DialogFooter></DialogContent></Dialog>
  </div>
}

function ScheduleHistory({ schedule, visible, onJumpToRun, canJumpToRun }: { schedule: Schedule; visible: boolean; onJumpToRun?: (runId: string, agentId: string) => void; canJumpToRun?: (runId: string, agentId: string) => boolean }) {
  const tr = useMessages()
  const { statusLabels, scheduleError, frequency } = localizedLabels(tr)
  const [openRuns, setOpenRuns] = useState<Set<string>>(new Set())
  const [runs, setRuns] = useState<ScheduleRun[]>([]), [loading, setLoading] = useState(true), [error, setError] = useState('')
  useEffect(() => {
    if (!visible) return
    let disposed = false, fetching = false
    const load = async () => {
      if (fetching) return
      fetching = true
      try { const data = await api.scheduleRuns(schedule.id); if (!disposed) { setRuns(data.items); setError('') } }
      catch (reason) { if (!disposed) setError(reason instanceof Error ? reason.message : String(reason)) }
      finally { fetching = false; if (!disposed) setLoading(false) }
    }
    void load(); const timer = setInterval(() => void load(), 5_000)
    return () => { disposed = true; clearInterval(timer) }
  }, [schedule.id, visible])
  return <div><h4 className="mb-2 text-[11px] font-medium">{tr('uiRecentRuns')}</h4>{error && <p role="alert" className="text-[11px] text-destructive">{error}</p>}{loading ? <p className="text-[11px] text-muted-foreground">{tr('uiLoadingHistoryScheduleHistory')}</p> : !runs.length && !error ? <p className="text-[11px] text-muted-foreground">{tr('uiNoRunsYet')}{schedule.last_run_at ? tr('uiLegacyTriggerRecordsDoNotConfirmSuccessful') : tr('uiRunsWillAppearHereAfterTheScheduled')}</p> : runs.map(run => <details onToggle={event => { const open = event.currentTarget.open; setOpenRuns(current => { const next = new Set(current); if (open) next.add(run.id); else next.delete(run.id); return next }) }} key={run.id} className="border-t border-border/50 py-2" open={['running', 'queued'].includes(run.status) ? true : undefined}><summary className="flex cursor-pointer list-none items-center gap-2 text-[11px]"><span className={cn('flex items-center gap-1', ['failed', 'interrupted'].includes(run.status) ? 'text-amber-700 dark:text-amber-400' : ['running', 'queued'].includes(run.status) ? 'text-teal-700 dark:text-teal-300' : 'text-muted-foreground')}>{['running', 'queued'].includes(run.status) && <LoaderCircle className="size-3 animate-spin" />}{statusLabels[run.status]}</span><span className="ml-auto text-[10px] text-muted-foreground">{dateLabel(run.queued_at)}</span><ChevronDown className="size-3 text-muted-foreground" /></summary><div className="pt-2 text-[11px] leading-relaxed"><RunUsage runId={run.runtime_run_id} running={run.status === 'running'} enabled={visible && openRuns.has(run.id)} />{run.error && <p className="mb-2 whitespace-pre-wrap break-words text-amber-700 dark:text-amber-400">{scheduleError(run.error)}</p>}{run.result_text ? <div className="max-h-72 overflow-y-auto rounded-lg bg-secondary/50 p-2.5"><ChatMarkdown>{run.result_text}</ChatMarkdown></div> : <p className="text-muted-foreground">{run.status === 'running' || run.status === 'queued' ? tr('uiResultsWillAppearWhenTheRunEnds') : run.status === 'completed' ? tr('uiNoTextReplyCheckTheConversationFiles') : tr('uiNoTextResultWasRecorded')}</p>}{onJumpToRun && run.runtime_run_id && schedule.agent_id && run.status === 'completed' && (canJumpToRun?.(run.runtime_run_id, schedule.agent_id) ?? true) && <button type="button" className="mt-2 text-muted-foreground hover:text-foreground hover:underline" onClick={() => onJumpToRun(run.runtime_run_id!, schedule.agent_id!)}>{tr('uiGoToReply')}</button>}</div></details>)}</div>
}
