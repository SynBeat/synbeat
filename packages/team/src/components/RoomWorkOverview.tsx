import { useMessages } from '../messages.i18n'
import { useState } from 'react'
import { ArrowRight, BriefcaseBusiness, Check, Plus, Search } from 'lucide-react'
import type { workbenchItems } from '../roomWorkbench'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { cn } from '../lib/utils'

type Items = ReturnType<typeof workbenchItems>
export function RoomWorkOverview({ items, selectedId, compact = false, quietEmpty = false, onSelect, onCreate }: { items: Items; selectedId?: string; compact?: boolean; quietEmpty?: boolean; onSelect: (id: string) => void; onCreate: () => void }) {
  const tr = useMessages()
  const [query, setQuery] = useState('')
  const attention = items.filter(item => item.needsAction)
  const matches = items.filter(item => !query.trim() || `${item.work.title} ${item.label} ${item.work.active_assignee || ''}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
  const renderItem = (item: Items[number]) => <button type="button" data-testid="workbench-work-item" data-work-id={item.work.id} key={item.work.id} aria-pressed={selectedId === item.work.id} onClick={() => onSelect(item.work.id)} className={cn('group flex w-full min-w-0 flex-col gap-2 rounded-xl border p-3 text-left transition-colors hover:bg-secondary/60', selectedId === item.work.id ? 'border-primary/30 bg-primary/5' : item.needsAction ? 'border-amber-500/25 bg-amber-500/5' : 'border-border bg-card')}>
    <div className="flex w-full min-w-0 items-start justify-between gap-2"><strong className="break-words text-xs font-semibold">{item.work.title}</strong>{!compact && <ArrowRight className="size-3.5 shrink-0 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5" />}</div>
    <span className={cn('w-fit rounded-full px-2 py-0.5 text-[11px]', item.needsAction ? 'bg-amber-500/10 text-amber-700 dark:text-amber-300' : item.state === 'running' ? 'bg-teal-500/10 text-teal-700 dark:text-teal-300' : 'bg-secondary text-muted-foreground')}>{item.finished && <Check className="mr-1 inline size-3" />}{item.label}</span>
    {!compact && <><span className="line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">{item.description || item.activity?.task.station_name || item.work.description || tr('uiViewTaskDetailsAndNextSteps')}</span><span className="text-[11px] text-muted-foreground">{item.work.active_assignee ? `${tr('uiAssignedTo')}${item.work.active_assignee}` : `${tr('uiCreatedByRoomWorkOverview')}${item.work.creator}`}{item.jobs.filter(job => ['running', 'queued', 'retry_wait'].includes(job.status)).length ? ` · ${item.jobs.filter(job => ['running', 'queued', 'retry_wait'].includes(job.status)).length}${tr('uiRunning')}` : ''}</span></>}
  </button>
  return <section aria-label={tr('uiGroupTasks')} className="space-y-4">
    <div className="flex items-center justify-between gap-2"><h3 className="text-xs font-semibold">{tr('uiGroupTasks')} <span className="ml-1 font-normal text-muted-foreground">{items.length}</span></h3><Button size="sm" variant="ghost" onClick={onCreate} className="h-7 gap-1 px-2 text-[11px]"><Plus className="size-3.5" />{tr('uiNew')}</Button></div>
    {items.length > 6 && <label className="relative block"><Search className="absolute top-2.5 left-2.5 size-3.5 text-muted-foreground" /><Input aria-label={tr('uiSearchGroupTasks')} placeholder={tr('uiSearchTasks')} value={query} onChange={event => setQuery(event.target.value)} className="h-9 pl-8 text-xs" /></label>}
    {!items.length ? quietEmpty ? <p className="text-[11px] leading-relaxed text-muted-foreground">{tr('uiTheCurrentRunStartedInChatAnd')}</p> : <div className="flex flex-col items-center gap-3 py-10 text-center"><BriefcaseBusiness className="size-7 text-primary/70" /><strong className="text-sm">{tr('uiTurnADiscussionIntoATask')}</strong><p className="max-w-56 text-xs text-muted-foreground">{tr('uiCreateOrLinkATaskToWork')}</p><Button size="sm" onClick={onCreate}>{tr('uiCreateOrLinkTask')}</Button></div> : <>
      {!compact && !query && <section data-testid="workbench-attention"><h4 className="mb-2 text-xs font-medium">{tr('uiNeedsYourAttention')} {attention.length}</h4><div className="space-y-2">{attention.length ? attention.map(renderItem) : <p className="py-2 text-[11px] text-muted-foreground">{tr('uiNothingNeedsYourAttentionRightNow')}</p>}</div></section>}
      <div className="space-y-2">{matches.filter(item => !item.finished && (compact || query || !item.needsAction)).map(renderItem)}</div>
      {matches.some(item => item.finished) && <details><summary className="cursor-pointer py-1 text-[11px] text-muted-foreground">{tr('uiClosed')} {matches.filter(item => item.finished).length}</summary><div className="mt-2 space-y-2">{matches.filter(item => item.finished).map(renderItem)}</div></details>}
      {query && !matches.length && <p className="py-5 text-xs text-muted-foreground">{tr('uiNoMatchingTasks')}</p>}
    </>}
  </section>
}
