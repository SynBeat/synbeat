import { useMessages } from '../messages.i18n'
import { createContext, useContext, useState, useEffect, useRef, type ReactNode, type RefObject } from 'react'
import { BriefcaseBusiness, LoaderCircle, Maximize2, Minimize2, Pin, PinOff, RefreshCw, X } from 'lucide-react'
import { Button } from './ui/button'
import { cn } from '@/lib/utils'

const RefreshContext = createContext(0)
export const useWorkbenchRefresh = () => useContext(RefreshContext)

export type WorkbenchStatus = { label: string; description: string; tone: 'busy' | 'attention' | 'idle' }
export type WorkbenchPage = 'progress' | 'running' | 'schedules' | 'followups'

export function WorkbenchTrigger({ open, status, buttonRef, onClick }: { open: boolean; status: WorkbenchStatus; buttonRef: RefObject<HTMLButtonElement | null>; onClick: () => void }) {
  const tr = useMessages()
  return <button ref={buttonRef} type="button" aria-label={tr('uiWorkbench')} aria-expanded={open} aria-controls={open ? 'conversation-workbench' : undefined} title={`${tr('uiWorkbenchWorkbenchTrigger')}${status.description}`} onClick={onClick}
    className={cn('workbench-trigger flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&_svg]:size-3.5', open ? 'border-foreground/10 bg-foreground/[0.07] text-foreground' : 'border-transparent text-muted-foreground hover:bg-secondary hover:text-foreground')}>
    <BriefcaseBusiness />
    <span data-testid="workbench-status" className={cn('flex items-center gap-1 text-[10px]', status.tone === 'attention' && 'text-amber-700 dark:text-amber-400', status.tone === 'busy' && 'text-teal-700 dark:text-teal-300')}>
      {status.tone === 'busy' ? <LoaderCircle className="!size-3 animate-spin" /> : status.tone === 'attention' ? <span className="size-1.5 rounded-full bg-amber-500" /> : null}
      <span className="max-[600px]:sr-only">{status.label}</span>
    </span>
  </button>
}

/** Keeps one content tree when pinning or enlarging; chat and execution state stay mounted. */
export function WorkbenchPanel({ onRefresh, pinned, onPinnedChange, expanded, onExpandedChange, onClose, triggerRef, subject, children, page, onPageChange, runningCount, focusOnOpen = true }: {
  onRefresh: () => void
  pinned: boolean; onPinnedChange: (value: boolean) => void
  expanded: boolean; onExpandedChange: (value: boolean) => void
  onClose: () => void; triggerRef: RefObject<HTMLButtonElement | null>
  subject: string; children: ReactNode
  page: WorkbenchPage; onPageChange: (page: WorkbenchPage) => void; runningCount?: number; focusOnOpen?: boolean
}) {
  const tr = useMessages()
  const [revision, setRevision] = useState(0)
  const panelRef = useRef<HTMLElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => { if (focusOnOpen) panelRef.current?.focus({ preventScroll: true }) }, [])
  useEffect(() => {
    const pointer = (event: PointerEvent) => {
      const target = event.target
      if (pinned && window.matchMedia('(min-width: 761px)').matches || !(target instanceof Element) || panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      // Nested dialogs and menus render in portals, outside the card's DOM tree.
      if (target.closest('[role="dialog"], [role="alertdialog"], [data-radix-popper-content-wrapper]')) return
      closeRef.current()
    }
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [data-radix-popper-content-wrapper]')) return
      event.preventDefault()
      closeRef.current()
      triggerRef.current?.focus({ preventScroll: true })
    }
    document.addEventListener('pointerdown', pointer)
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('pointerdown', pointer); document.removeEventListener('keydown', key) }
  }, [pinned, triggerRef])
  const close = () => { onClose(); triggerRef.current?.focus({ preventScroll: true }) }
  return <section ref={panelRef} id="conversation-workbench" role="region" tabIndex={-1} aria-label={`${subject}${tr('uiWorkbenchWorkbenchPanel')}`} data-testid="workbench-panel" data-expanded={expanded} data-pinned={pinned}
    className={cn('glass-surface workbench-panel flex min-h-0 flex-col overflow-hidden rounded-[var(--radius-floating)] border border-border bg-card text-card-foreground shadow-float outline-none', expanded && 'workbench-panel-expanded')}>
    <header className="flex min-h-[58px] shrink-0 items-center justify-between gap-2 border-b border-border px-4">
      <div className="min-w-0"><h2 className="text-sm font-semibold">{tr('uiWorkbench')}</h2><p className="truncate text-[10px] text-muted-foreground">{subject} · {pinned ? tr('uiPinned') : tr('uiRunProgressAndTasks')}</p></div>
      <div className="flex shrink-0 items-center gap-0.5">
        <Button variant="ghost" size="icon-sm" aria-label={tr('uiRefreshWorkbench')} title={tr('uiRefreshWorkbench')} onClick={() => { setRevision(value => value + 1); onRefresh() }}><RefreshCw /></Button>
        <Button variant="ghost" size="icon-sm" className="max-[760px]:hidden" aria-label={pinned ? tr('uiUnpinWorkbench') : tr('uiPinWorkbench')} aria-pressed={pinned} title={pinned ? tr('uiUnpinWorkbench') : tr('uiKeepOpenWhenYouClickTheChat')} onClick={() => onPinnedChange(!pinned)}>{pinned ? <PinOff /> : <Pin />}</Button>
        <Button variant="ghost" size="icon-sm" aria-label={expanded ? tr('uiShrinkWorkbench') : tr('uiExpandWorkbench')} title={expanded ? tr('uiShrinkWorkbench') : tr('uiExpandWorkbench')} onClick={() => onExpandedChange(!expanded)}>{expanded ? <Minimize2 /> : <Maximize2 />}</Button>
        <Button variant="ghost" size="icon-sm" aria-label={tr('uiCloseWorkbench')} onClick={close}><X /></Button>
      </div>
    </header>
    <nav className="workbench-tabs flex min-h-10 shrink-0 items-center gap-1 overflow-x-auto border-b border-border/50 px-3 py-1" aria-label={tr('uiWorkbenchPages')}>{([['running', tr('uiRunningWorkbenchPanel')], ['progress', tr('uiWorkbenchWork')], ['schedules', tr('uiWorkbenchScheduled')], ['followups', tr('uiFollowUpsWorkbenchPanel')]] as const).filter(([id]) => id !== 'running' || runningCount !== undefined).map(([id, label]) => <button type="button" key={id} aria-pressed={page === id} aria-controls={`workbench-${id}-content`} className={cn('flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs transition-colors', page === id ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground')} onClick={() => onPageChange(id)}>{label}{id === 'running' && Boolean(runningCount) && <span aria-hidden="true" className="text-[10px] tabular-nums">{runningCount}</span>}</button>)}</nav>
    <RefreshContext.Provider value={revision}>{children}</RefreshContext.Provider>
  </section>
}
