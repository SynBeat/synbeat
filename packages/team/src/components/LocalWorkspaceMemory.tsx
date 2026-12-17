import { useMessages } from '../messages.i18n'
import { useEffect, useState } from 'react'
import { ChevronRight, FileText } from 'lucide-react'
import { api } from '../api'
import { MemoryEntries, memoryEntries } from './MemoryEntries'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog'
export function LocalWorkspaceMemory({ workspaceId, onChanged }: { workspaceId: string; onChanged(): void }) {
  const tr = useMessages()
  const [open, setOpen] = useState(false), [content, setContent] = useState(''), [saved, setSaved] = useState(''), [sha, setSha] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('')
  useEffect(() => { let live = true; setOpen(false); setContent(''); setError(''); void api.localWorkspaceMemory(workspaceId).then(value => { if (live) { setContent(value.content); setSaved(value.content); setSha(value.sha256) } }).catch(reason => { if (live) setError(reason instanceof Error ? reason.message : tr('workspaceCannotReadMemory')) }); return () => { live = false } }, [workspaceId])
  const save = async () => {
    setBusy(true); setError('')
    try { const value = await api.saveLocalWorkspaceMemory(workspaceId, content, sha); setSha(value.sha256); setSaved(content); onChanged(); setOpen(false) }
    catch (reason) { setError(reason instanceof Error ? reason.message : tr('uiCouldNotSave')) }
    finally { setBusy(false) }
  }
  return <>
    <button type="button" className="flex w-full items-center gap-2.5 border-t border-border py-3 text-left" onClick={() => { setOpen(true); setError(''); void api.localWorkspaceMemory(workspaceId).then(value => { setContent(value.content); setSaved(value.content); setSha(value.sha256) }).catch(reason => setError(reason instanceof Error ? reason.message : tr('workspaceCannotReadMemory'))) }}><FileText className="size-4 text-muted-foreground" /><span className="flex-1 text-xs font-medium">{tr('workspaceSpaceMemory')}</span><span className="text-[10px] text-muted-foreground">{memoryEntries(saved).length} {tr('workspaceEntries')}</span><ChevronRight className="size-3 text-muted-foreground" /></button>
    <Dialog open={open} onOpenChange={value => { if (!busy) setOpen(value) }}><DialogContent className="flex max-h-[85dvh] flex-col sm:max-w-[560px]"><DialogHeader><DialogTitle>{tr('workspaceSpaceMemory')}</DialogTitle><DialogDescription>{tr('workspaceGoalsAgreementsAndFactsForThisSpace')}</DialogDescription></DialogHeader><div className="min-h-0 overflow-y-auto"><MemoryEntries value={content} onChange={setContent} disabled={busy} /></div>{error && <p role="alert" className="text-xs text-destructive">{error}</p>}<DialogFooter><Button variant="secondary" onClick={() => setOpen(false)}>{tr('uiOffAgentCenter')}</Button><Button disabled={busy || !sha || saved === content} onClick={() => void save()}>{tr('uiSaveMemory')}</Button></DialogFooter></DialogContent></Dialog>
  </>
}
