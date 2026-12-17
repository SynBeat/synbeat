import { useMessages } from '../messages.i18n'
import { useEffect, useState } from 'react'
import { Check, ChevronDown, Folder, FolderOpen, LoaderCircle, Plus } from 'lucide-react'
import { api, type ConversationWorkspaceView } from '../api'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog'
import { Input } from './ui/input'

export function RoomWorkspaceSwitcher({ id, workspaceId, fallback, busy, onChanged }: { id: string; workspaceId?: string; fallback: string; busy?: boolean; onChanged(): void }) {
  const tr = useMessages()
  const [view, setView] = useState<ConversationWorkspaceView | null>(null), [open, setOpen] = useState(false), [creating, setCreating] = useState(false), [name, setName] = useState(''), [saving, setSaving] = useState(false), [error, setError] = useState('')
  useEffect(() => { let live = true; setOpen(false); void api.conversationWorkspaces('room', id).then(value => { if (live) setView(value) }).catch(() => undefined); return () => { live = false } }, [id, workspaceId])
  const change = async (input: { workspace_id?: string; name?: string }) => {
    setSaving(true); setError('')
    try { setView(await api.changeRoomWorkspace(id, input)); setOpen(false); setCreating(false); setName(''); onChanged() }
    catch (reason) { setError(reason instanceof Error ? reason.message : tr('uiCouldNotSwitchWorkspacesTryAgain')) }
    finally { setSaving(false) }
  }
  const current = view?.items.find(item => item.id === view.current_id)
  return <>
    <button type="button" data-testid="workspace-switcher" disabled={busy || view?.can_manage === false} title={busy ? tr('uiSwitchWorkspacesAfterExecutionEnds') : view?.can_manage === false ? tr('uiWorkspacesAreManagedByGroupOwnersAnd') : tr('uiSwitchWorkspace')} className="group flex min-w-0 max-w-full items-center gap-2 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-secondary/70 disabled:cursor-default disabled:hover:bg-transparent" onClick={() => { setOpen(true); setError('') }}>
      <FolderOpen className="size-4 shrink-0 text-muted-foreground" /><span className="truncate text-[13px] font-medium">{current?.name || fallback}</span>{view?.can_manage !== false && <ChevronDown className="size-3 shrink-0 text-muted-foreground" />}
    </button>
    <Dialog open={open} onOpenChange={value => { if (!saving) { setOpen(value); if (!value) { setCreating(false); setError('') } } }}><DialogContent className="gap-4 sm:max-w-[420px]">
      <DialogHeader><DialogTitle>{tr('uiWorkspace')}</DialogTitle><DialogDescription>{tr('uiContinueInTheNewWorkspaceExistingFiles')}</DialogDescription></DialogHeader>
      <div className="max-h-[300px] space-y-1 overflow-y-auto">{view?.items.map(item => <button type="button" key={item.id} data-testid="workspace-option" disabled={saving} className="flex w-full items-center gap-3 rounded-lg p-2.5 text-left transition-colors hover:bg-secondary disabled:opacity-50" onClick={() => { if (item.id === view.current_id) setOpen(false); else void change({ workspace_id: item.id }) }}><span className="grid size-8 shrink-0 place-items-center rounded-lg bg-secondary"><Folder className="size-4 text-muted-foreground" /></span><span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{item.name}</span>{item.location && <span className="block truncate text-xs text-muted-foreground">{item.location}</span>}</span>{item.id === view.current_id && <Check className="size-4 shrink-0 text-primary" />}</button>)}</div>
      <div className="space-y-2 border-t border-border pt-3">{creating ? <form className="flex gap-2" onSubmit={event => { event.preventDefault(); if (name.trim()) void change({ name: name.trim() }) }}><Input autoFocus aria-label={tr('uiWorkspaceName')} placeholder={tr('uiWorkspaceName')} maxLength={120} value={name} disabled={saving} onChange={event => setName(event.target.value)} /><Button type="submit" size="sm" disabled={saving || !name.trim()}>{saving ? <LoaderCircle className="size-4 animate-spin" /> : tr('uiCreateAndSwitch')}</Button></form> : <button type="button" className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-sm text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground" disabled={saving} onClick={() => setCreating(true)}><Plus className="size-4" />{tr('uiNewWorkspace')}</button>}
      </div>
      {saving && <p role="status" className="text-xs text-muted-foreground">{tr('uiSwitching')}</p>}{error && <p role="alert" className="text-xs leading-relaxed text-destructive">{error}</p>}
    </DialogContent></Dialog>
  </>
}
