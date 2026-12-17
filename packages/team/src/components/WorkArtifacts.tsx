import { currentLanguage } from '../language'
import { useMessages } from '../messages.i18n'
import { useEffect, useRef, useState } from 'react'
import { Download, FileText, LoaderCircle } from 'lucide-react'
import { api, downloadArtifactFile, type Artifact } from '../api'
import { Button } from './ui/button'
import { ChatMarkdown } from './chat/ChatMarkdown'
import { fileTransferProgress } from './MessageAttachments'

export function WorkArtifacts({ items, roomId, onChanged }: { items: Artifact[]; roomId: string; onChanged: () => void }) {
  const tr = useMessages()
  const [preview, setPreview] = useState<{ id: string; text: string } | null>(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [progress, setProgress] = useState('')
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  const open = async (item: Artifact, download = false) => {
    if (!item.blob_ref || busy || pending.current) return
    if (!download && preview?.id === item.id) { setPreview(null); return }
    const controller = new AbortController(); pending.current = controller
    setBusy(item.id); setError(''); setNotice(''); setProgress(tr('mobileBusy'))
    try {
      const blob = await downloadArtifactFile(item.blob_ref, { signal: controller.signal, maxBytes: download ? undefined : 2 * 1024 * 1024, onProgress: (loaded, total) => setProgress(fileTransferProgress(loaded, total)) })
      if (controller.signal.aborted) return
      if (download) {
        const url = URL.createObjectURL(blob), anchor = document.createElement('a')
        anchor.href = url; anchor.download = item.name; anchor.click()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
        setNotice(tr('workspaceCheckYourBrowserSDownloadsListFor'))
      } else {
        const text = await blob.text()
        if (!controller.signal.aborted) setPreview({ id: item.id, text })
      }
    } catch (reason) { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : tr('workspaceCouldNotLoadDeliverables')) }
    finally { if (pending.current === controller) { pending.current = null; setBusy(''); setProgress('') } }
  }
  const save = async (item: Artifact) => {
    if (busy) return
    setBusy(item.id); setError(''); setNotice('')
    try { const saved = await api.saveRoomArtifact(roomId, item.id); setNotice(tr('workspaceSavedToGroupFiles', { path: saved.path })); onChanged() }
    catch (reason) { setError(reason instanceof Error ? reason.message : tr('uiCouldNotSave')) }
    finally { setBusy('') }
  }
  return <section aria-label={tr('uiTaskResults')} className="space-y-3 py-4">
    <h3 className="text-xs font-semibold">{tr('workspaceDeliverables')} {items.length}</h3>
    {progress && <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground"><LoaderCircle className="size-3.5 animate-spin" /><span>{tr('workspaceLoadingDeliverables')} {progress}</span><Button variant="ghost" size="sm" onClick={() => { pending.current?.abort(); pending.current = null; setBusy(''); setProgress('') }}>{tr('uiCancel')}</Button></div>}
    {items.length ? [...items].sort((a, b) => Number(a.name.startsWith('工作成果-')) - Number(b.name.startsWith('工作成果-'))).map(item => <article key={item.id} className="min-w-0 rounded-xl border border-border p-3"><div className="flex min-w-0 items-center gap-2"><FileText className="size-4 shrink-0 text-primary" /><strong className="min-w-0 break-all text-xs">{item.name}</strong>{busy === item.id && <LoaderCircle className="size-3.5 shrink-0 animate-spin text-primary" />}</div><p className="mt-1 text-[11px] text-muted-foreground">{item.created_by || tr('systemAuthor')} · {new Date(item.created_at).toLocaleString(currentLanguage())}</p><div className="mt-2 flex flex-wrap gap-1">{item.blob_ref && /\.(md|txt|json|csv|log|ya?ml|py|js|ts|html|css|sh)$/i.test(item.name) && <Button variant="ghost" size="sm" disabled={Boolean(busy)} onClick={() => void open(item)}>{preview?.id === item.id ? tr('workspaceCollapsePreview') : tr('uiPreviewResults')}</Button>}{item.blob_ref && <Button variant="ghost" size="sm" disabled={Boolean(busy)} onClick={() => void open(item, true)}><Download />{tr('workspaceDownload')}</Button>}{item.metadata?.room_files?.[roomId] ? <span className="self-center px-2 text-[11px] text-muted-foreground">{tr('workspaceSavedToGroupFiles2')}</span> : <Button variant="ghost" size="sm" disabled={Boolean(busy)} onClick={() => void save(item)}>{tr('workspaceSyncToGroupFiles')}</Button>}</div>{preview?.id === item.id && <div className="mt-3 min-w-0 rounded-lg bg-secondary/40 p-3">{/\.md$/i.test(item.name) ? <ChatMarkdown>{preview.text}</ChatMarkdown> : <pre className="whitespace-pre-wrap break-words text-xs">{preview.text}</pre>}</div>}</article>) : <p className="py-5 text-xs text-muted-foreground">{tr('workspaceNoDeliverablesYet')}</p>}
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    {notice && <p role="status" className="text-xs text-muted-foreground">{notice}</p>}
  </section>
}
